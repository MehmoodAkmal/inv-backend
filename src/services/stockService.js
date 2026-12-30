import Stock from "../Schemas/stock.js";
import StockMovement from "../Schemas/stockMovement.js";
import StockBatch from "../Schemas/stockBatch.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import Supplier from "../Schemas/supplier.js";
import { AppError, round2 } from "../utils/transaction.js";
import { addStockTotals, saveMovements } from "./inventoryCore.js";
import { assertQtyForUnit, roundQty, lineAmount } from "../utils/quantity.js";
import { recordPurchase } from "./supplierService.js";
import { changedRate, recordRates, samePrice } from "./rateService.js";
import { assertUsualNotBelowLowest } from "./priceRules.js";
import { todayLocal } from "../utils/period.js";
import { resolveMoneyAccount } from "./moneyAccountService.js";
import { postMany } from "./ledger/postingService.js";
import { stockInDraft } from "./ledger/rules.js";
import { assertFeature } from "../utils/features.js";
import { assertSameDetails, byKey, fingerprint, saveOnce } from "../utils/requestKey.js";

/**
 * Stock in of one product (POST /stock/add): creates a FIFO batch, adds to the branch's
 * stock total and writes the movement record, all in one transaction.
 * The total is updated with $inc, so two purchases saved at the same moment
 * both count.
 *
 * Optional supplierId (+ paidAmount, 0..quantity × cost): in the same
 * transaction the supplier's balance goes up by value − paidAmount, with a
 * "purchase" ledger entry (and a "payment" entry when paidAmount > 0). The
 * batch and the movement keep the supplierId. Any failure rolls back all of it.
 */
export async function addStock(input) {
    const { organizationId, idempotencyKey } = input;
    const hash = requestHash(input);
    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find: () => replayOf(organizationId, idempotencyKey, hash, input.viewer),
        before: () => assertStockInFeatures(input),
        run: (session) => addStockInSession({ ...input, requestHash: hash }, session),
    });
}

/** Body fields of a feature the client does not have. Run after the replay lookup. */
export function assertStockInFeatures({ disabledFeatures, supplierId, paidAmount, paidFromAccountId }) {
    if (supplierId) assertFeature(disabledFeatures, "suppliers", "supplierId");
    if (paidAmount !== undefined && paidAmount !== null) assertFeature(disabledFeatures, "suppliers", "paidAmount");
    if (paidFromAccountId) assertFeature(disabledFeatures, "moneyAccounts", "paidFromAccountId");
}

/** Fingerprint of what the caller asked for (the key itself and the user are not part of it). */
function requestHash(input) {
    return fingerprint({
        itemId: String(input.itemId), branchId: String(input.branchId),
        quantity: roundQty(input.quantity),
        costPrice: input.costPrice ?? null, sellingPrice: input.sellingPrice ?? null,
        batchNumber: (input.batchNumber || "").trim().toUpperCase(), note: input.note || "",
        supplierId: input.supplierId ? String(input.supplierId) : null,
        paidAmount: input.paidAmount ?? null,
        paidFromAccountId: input.paidFromAccountId ? String(input.paidFromAccountId) : null,
        opening: !!input.opening,
    });
}

/**
 * The saved result of an earlier request with this key, or null. Same key with
 * another body: 409 IDEMPOTENCY_KEY_REUSED. Shape is as the first answer, with
 * the current stock total and supplier balance.
 */
async function replayOf(organizationId, idempotencyKey, hash, viewer) {
    const batch = await StockBatch.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) });
    if (!batch) return null;
    const { _id, initialQuantity: amount, createdAt, createdBy, branchId, clientRequestHash } = batch;
    assertSameDetails({
        hash, viewer, label: "stock in", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
    });
    const [stock, movement, supplier] = await Promise.all([
        Stock.findOne({ organizationId, branchId: batch.branchId, itemId: batch.itemId }),
        StockMovement.findOne({ organizationId, batchId: batch._id, type: "purchase" }),
        batch.supplierId ? Supplier.findOne({ _id: batch.supplierId, organizationId }).lean() : null,
    ]);
    return {
        stock, batch, movement, replayed: true,
        ...(supplier ? { supplier: { id: supplier._id, name: supplier.name, currentBalance: supplier.currentBalance } } : {}),
    };
}

/** addStock for a caller that already runs a transaction (e.g. a product with its opening stock, services/itemService.js). */
export async function addStockInSession(input, session) {
    const { itemId, quantity, costPrice, sellingPrice, batchNumber, idempotencyKey, requestHash: hash, ...rest } = input;
    const { lines: [{ stock, batch, movement }], supplier } = await receiveLinesInSession({
        ...rest,
        lines: [{ itemId, quantity, costPrice, sellingPrice, batchNumber }],
        lotKey: idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: hash } : {},
    }, session);
    return { stock, batch, movement, ...(supplier ? { supplier } : {}) };
}

/** `paid` over the lines: line 1 up to its amount, the rest to line 2, and so on. In whole paisa. */
function splitPaid(amounts, paid) {
    let left = Math.round((Number(paid) || 0) * 100);
    return amounts.map((amount) => {
        const take = Math.min(left, Math.round(amount * 100));
        left -= take;
        return take / 100;
    });
}

/**
 * The one way goods are received: 1 to many lines { itemId, quantity,
 * costPrice?, sellingPrice?, batchNumber? }, each product once, into one branch,
 * inside the caller's transaction. Every line gets its own lot, movement,
 * supplier rows and journal entry, and updates the product's prices. Shared
 * things are read once and rows are written together, so the number of commands
 * does not depend on the number of lines.
 *
 *   paidAmount  paid to the supplier for all lines together, see splitPaid
 *   role        of the person: only the owner ("admin") may change the price of a
 *               daily product, and that price is then today's rate. For an open
 *               product a price is the new usual price; 0 changes nothing
 *   lotKey      the Idempotency-Key fields of a lot, for POST /stock/add
 *   lines       of a bill may be in packs: { packs, packSize, packCost } instead of
 *               quantity and costPrice. The amount is then packs x packCost and the
 *               cost per unit is kept in full. 400 PACK_CHANGED when the product's
 *               pack is not that size (any more)
 *   bill        { _id, number }: the lines are a purchase bill. Its _id goes on
 *               the lots and supplier rows, its number in their notes, and an
 *               error names its field ("lines.3.itemId").
 *
 * Returns { at, branch, supplier, paidFromAccountId, lines: [{ item, stock, batch, movement, amount, paid, pack? }] }.
 * `at` is the time of every row; supplier is { id, name, currentBalance,
 * afterDayClose? } (afterDayClose: the paid part was made after today's close)
 * or null. Throws an AppError for the first thing that is wrong.
 */
export async function receiveLinesInSession(input, session) {
    const {
        organizationId, userId, role, branchId, supplierId = null, paidAmount, paidFromAccountId = null, note, opening = false,
        lotKey = {}, bill = null,
    } = input;
    const lines = input.lines.map((l) => (l.packs ? { ...l } : { ...l, quantity: roundQty(l.quantity) }));
    const refuse = (message, field) => new AppError(400, message, bill ? { code: "BUSINESS_RULE", field } : undefined);

    if (paidAmount !== undefined && paidAmount !== null && !supplierId) {
        throw refuse("paidAmount needs a supplierId", "paidAmount");
    }
    for (const [i, { batchNumber }] of lines.entries()) {
        if (batchNumber && /^GAPFILL-/i.test(batchNumber.trim())) {
            throw new AppError(400, "Batch numbers starting with GAPFILL- are reserved", {
                code: "BUSINESS_RULE", field: bill ? `lines.${i}.batchNumber` : "batchNumber",
            });
        }
    }

    const items = new Map((await Item.find({ _id: { $in: lines.map((l) => l.itemId) }, organizationId, isActive: true })
        .select("name unit costPrice sellingPrice dailyRate openPrice minPrice pack").session(session).lean()).map((item) => [String(item._id), item]));
    for (const [i, line] of lines.entries()) {
        line.item = items.get(String(line.itemId).toLowerCase());
        if (!line.item) throw refuse(bill ? "This product was not found or is switched off" : "Invalid item", `lines.${i}.itemId`);
        line.itemId = line.item._id;
        if (line.packs) {
            const { packs, packSize, packCost } = line;
            if (line.item.pack?.size !== packSize) {
                throw new AppError(400, `The pack size of "${line.item.name}" was changed. Check this line and save again.`, {
                    code: "PACK_CHANGED", field: `lines.${i}.packSize`,
                });
            }
            line.pack = { packs, packName: line.item.pack.name, packSize, packCost };
            line.quantity = roundQty(packs * packSize);
            line.costPrice = packCost / packSize;
        }
        try {
            assertQtyForUnit(line.item.unit, line.quantity, { itemName: line.item.name });
        } catch (err) {
            throw bill ? refuse(err.message, `lines.${i}.quantity`) : err;
        }
        line.cost = line.costPrice !== undefined ? Number(line.costPrice) : line.item.costPrice;
        line.amount = line.pack ? round2(line.pack.packs * line.pack.packCost) : lineAmount(line.quantity, line.cost);
        const field = bill ? `lines.${i}.sellingPrice` : "sellingPrice";
        if (line.item.dailyRate === true) {
            line.rate = changedRate({ role, item: line.item, price: line.sellingPrice, field });
        } else if (line.item.openPrice === true) {
            const usualPrice = round2(line.sellingPrice);
            if (usualPrice > 0 && !samePrice(usualPrice, line.item.sellingPrice)) {
                assertUsualNotBelowLowest({ usualPrice, minPrice: line.item.minPrice, field });
                line.usualPrice = usualPrice;
            }
        }
    }

    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true }).session(session).lean();
    if (!branch) throw refuse("Invalid branch", "branchId");

    let supplier = null;
    if (supplierId) {
        supplier = await Supplier.findOne({ _id: supplierId, organizationId, isActive: true }).session(session).lean();
        if (!supplier) throw refuse("Supplier not found or inactive", "supplierId");
        const value = round2(lines.reduce((sum, l) => sum + l.amount, 0));
        if ((paidAmount ?? 0) > value) {
            throw new AppError(400, `paidAmount cannot be more than the stock value (${value})`, { code: "BUSINESS_RULE", field: "paidAmount" });
        }
    }
    const paidParts = splitPaid(lines.map((l) => l.amount), supplier ? paidAmount : 0);
    // "Paid from" matters when part is paid to the supplier, or with no
    // supplier (the goods were bought with money from that account). With a
    // supplier and nothing paid it is ignored. Absent = the branch's drawer.
    const paidNow = !supplier || paidParts.some((p) => p > 0);
    const money = await resolveMoneyAccount({
        organizationId, branchId, accountId: paidNow ? paidFromAccountId : null, session, field: "paidFromAccountId",
    });
    const paidFrom = money.moneyAccountId;

    const at = new Date();
    const ids = { organizationId, branchId };
    const by = { supplierId: supplier?._id ?? null, createdBy: userId };
    const rowNote = (bill?.number ? [`Bill ${bill.number}`, note].filter(Boolean).join(": ") : note) || null;
    const autoCode = `BATCH-${at.getTime().toString(36).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`;

    const batches = await StockBatch.insertMany(lines.map((l, i) => ({
        ...ids, itemId: l.itemId,
        batchNumber: l.batchNumber?.trim().toUpperCase()
            || (lines.length > 1 ? `${autoCode}-${String(i + 1).padStart(2, "0")}` : autoCode),
        costPrice: l.cost,
        value: l.amount,
        initialQuantity: l.quantity,
        remainingQuantity: l.quantity,
        status: "active",
        note: rowNote,
        ...by,
        ...(paidFrom && (!supplier || paidParts[i] > 0) ? { paidFromAccountId: paidFrom } : {}),
        ...(bill ? { purchaseId: bill._id } : {}),
        ...lotKey,
        createdAt: at,
    })), { session, ordered: true });

    const stocks = await addStockTotals({ ...ids, lines, session });

    const newRates = lines.filter((l) => l.rate !== undefined);
    const day = newRates.length ? todayLocal() : null;
    const newPrices = lines.flatMap(({ item, cost, costPrice, sellingPrice, rate, usualPrice }) => {
        const newSelling = item.dailyRate === true ? rate : item.openPrice === true ? usualPrice : sellingPrice;
        const set = {
            ...(costPrice !== undefined && cost !== item.costPrice ? { costPrice: cost } : {}),
            ...(newSelling !== undefined && Number(newSelling) !== item.sellingPrice ? { sellingPrice: Number(newSelling) } : {}),
            ...(rate !== undefined ? { rateDay: day } : {}),
        };
        return Object.keys(set).length ? { updateOne: { filter: { _id: item._id, organizationId }, update: { $set: set } } } : [];
    });
    if (newPrices.length) await Item.bulkWrite(newPrices, { session });
    await recordRates(session, { organizationId, userId, day, lines: newRates });

    let owed = null;
    if (supplier) {
        owed = await recordPurchase({
            ...ids, supplierId: supplier._id, userId, session, moneyAccountId: paidFrom, purchaseId: bill?._id, at,
            refType: "StockBatch",
            lines: lines.map((l, i) => {
                const what = l.pack
                    ? `${l.pack.packs} ${l.pack.packName} × ${l.item.name} @ ${l.pack.packCost}`
                    : `${l.quantity} × ${l.item.name} @ ${round2(l.cost)}`;
                return {
                    value: l.amount, paid: paidParts[i], refId: batches[i]._id,
                    note: bill?.number ? `Bill ${bill.number}: ${what}` : note || `Stock in: ${what}`,
                };
            }),
        });
    }

    const movementRows = lines.map((l, i) => ({
        ...ids, itemId: l.itemId,
        type: "purchase",
        quantity: l.quantity,
        previousQuantity: roundQty(stocks[i].quantity - l.quantity),
        newQuantity: stocks[i].quantity,
        refId: batches[i]._id,
        batchId: batches[i]._id,
        costPrice: l.cost, value: l.amount,
        note: rowNote,
        ...by,
        ...(opening ? { kind: "opening" } : {}),
    }));
    // One line is saved with create(), as before: test/suppliers.test.js breaks it there to check the roll back.
    const movements = lines.length === 1
        ? await StockMovement.create(movementRows, { session })
        : await saveMovements(movementRows, session);

    // Ledger #5/#6 (also product-create opening stock), one entry per lot. The
    // paid part is what the supplier ledger got.
    await postMany(session, organizationId, batches.map((batch, i) => () => stockInDraft({
        batch, supplier, userId, paid: paidParts[i], money,
    })));

    return {
        at, branch, paidFromAccountId: paidFrom,
        supplier: supplier && {
            id: supplier._id, name: supplier.name, currentBalance: owed.balance,
            ...(owed.afterDayClose ? { afterDayClose: true } : {}),
        },
        lines: lines.map(({ item, amount, pack }, i) => ({
            item, amount, ...(pack ? { pack } : {}), paid: paidParts[i], stock: stocks[i], batch: batches[i], movement: movements[i],
        })),
    };
}
