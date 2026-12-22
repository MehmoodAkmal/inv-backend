import crypto from "node:crypto";
import Stock from "../Schemas/stock.js";
import StockMovement from "../Schemas/stockMovement.js";
import StockBatch from "../Schemas/stockBatch.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import Supplier from "../Schemas/supplier.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { settleStockQuantity } from "./inventoryCore.js";
import { assertQtyForUnit, roundQty, lineAmount } from "../utils/quantity.js";
import { recordPurchase } from "./supplierService.js";
import { resolveMoneyAccount, moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { stockInDraft } from "./ledger/rules.js";
import { assertFeature } from "../utils/features.js";

/**
 * Stock in (purchase received): creates a FIFO batch, adds to the branch's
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
    if (!idempotencyKey) {
        assertStockInFeatures(input);
        return { ...(await runInTransaction((session) => addStockInSession(input, session))), replayed: false };
    }

    const hash = requestHash(input);
    const first = await replayOf(organizationId, idempotencyKey, hash);
    if (first) return first;
    assertStockInFeatures(input);

    try {
        const result = await runInTransaction((session) => addStockInSession({ ...input, requestHash: hash }, session));
        return { ...result, replayed: false };
    } catch (err) {
        // Two identical requests at the same moment: the second loses on the
        // unique key index. Return the first one's result.
        if (err?.code === 11000 && err.keyPattern?.clientRequestId) {
            const existing = await replayOf(organizationId, idempotencyKey, hash);
            if (existing) return existing;
        }
        throw err;
    }
}

/** Body fields of a feature the client does not have. Run after the replay lookup. */
function assertStockInFeatures({ disabledFeatures, supplierId, paidAmount, paidFromAccountId }) {
    if (supplierId) assertFeature(disabledFeatures, "suppliers", "supplierId");
    if (paidAmount !== undefined && paidAmount !== null) assertFeature(disabledFeatures, "suppliers", "paidAmount");
    if (paidFromAccountId) assertFeature(disabledFeatures, "moneyAccounts", "paidFromAccountId");
}

/** Fingerprint of what the caller asked for (the key itself and the user are not part of it). */
function requestHash(input) {
    const pick = {
        itemId: String(input.itemId), branchId: String(input.branchId),
        quantity: roundQty(input.quantity),
        costPrice: input.costPrice ?? null, sellingPrice: input.sellingPrice ?? null,
        batchNumber: (input.batchNumber || "").trim().toUpperCase(), note: input.note || "",
        supplierId: input.supplierId ? String(input.supplierId) : null,
        paidAmount: input.paidAmount ?? null,
        paidFromAccountId: input.paidFromAccountId ? String(input.paidFromAccountId) : null,
        opening: !!input.opening,
    };
    return crypto.createHash("sha256").update(JSON.stringify(pick)).digest("hex");
}

/**
 * The saved result of an earlier request with this key, or null. Same key with
 * another body: 409 IDEMPOTENCY_KEY_REUSED. Shape is as the first answer, with
 * the current stock total and supplier balance.
 */
async function replayOf(organizationId, idempotencyKey, hash) {
    const batch = await StockBatch.findOne({ organizationId, clientRequestId: idempotencyKey });
    if (!batch) return null;
    if (batch.clientRequestHash && batch.clientRequestHash !== hash) {
        throw new AppError(409, "This Idempotency-Key was already used for a different stock in", { code: "IDEMPOTENCY_KEY_REUSED" });
    }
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

/**
 * The body of addStock for a caller that already runs a transaction
 * (e.g. creating a product with its opening stock, services/itemService.js).
 */
export async function addStockInSession(input, session) {
    const {
        organizationId, userId, itemId, branchId, costPrice, sellingPrice, batchNumber, note,
        supplierId = null, paidAmount, paidFromAccountId = null, idempotencyKey, requestHash: hash, opening = false,
    } = input;
    const quantity = roundQty(input.quantity);

    if (paidAmount !== undefined && paidAmount !== null && !supplierId) {
        throw new AppError(400, "paidAmount needs a supplierId");
    }

    if (batchNumber && /^GAPFILL-/i.test(batchNumber.trim())) {
        throw new AppError(400, "Batch numbers starting with GAPFILL- are reserved", { code: "BUSINESS_RULE", field: "batchNumber" });
    }

    const item = await Item.findOne({ _id: itemId, organizationId, isActive: true }).session(session);
    if (!item) throw new AppError(400, "Invalid item");
    assertQtyForUnit(item.unit, quantity, { itemName: item.name });

    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true }).session(session).lean();
    if (!branch) throw new AppError(400, "Invalid branch");

    const batchCost = costPrice !== undefined ? Number(costPrice) : item.costPrice;

    let supplier = null;
    if (supplierId) {
        supplier = await Supplier.findOne({ _id: supplierId, organizationId, isActive: true }).session(session).lean();
        if (!supplier) throw new AppError(400, "Supplier not found or inactive");
        const value = lineAmount(quantity, batchCost);
        if ((paidAmount ?? 0) > value) {
            throw new AppError(400, `paidAmount cannot be more than the stock value (${value})`, { code: "BUSINESS_RULE", field: "paidAmount" });
        }
    }
    // "Paid from" matters when part is paid to the supplier, or with no
    // supplier (the goods were bought with money from that account). With a
    // supplier and nothing paid it is ignored. Absent = the branch's drawer.
    const paidNow = supplier ? round2(paidAmount ?? 0) > 0 : true;
    const paidFrom = paidNow && paidFromAccountId
        ? (await resolveMoneyAccount({
            organizationId, branchId, accountId: paidFromAccountId, session, field: "paidFromAccountId",
        })).moneyAccountId
        : null;

    const batchCode = batchNumber && batchNumber.trim()
        ? batchNumber.trim().toUpperCase()
        : `BATCH-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`;

    const [batch] = await StockBatch.create([{
        organizationId, branchId, itemId,
        batchNumber: batchCode,
        costPrice: batchCost,
        initialQuantity: quantity,
        remainingQuantity: quantity,
        status: "active",
        note: note || null,
        supplierId: supplier?._id ?? null,
        ...(paidFrom ? { paidFromAccountId: paidFrom } : {}),
        createdBy: userId,
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: hash } : {}),
    }], { session });

    const stock = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId },
        { $inc: { quantity } },
        { returnDocument: "after", upsert: true, session, setDefaultsOnInsert: false }
    );
    const newQuantity = await settleStockQuantity(stock, session);
    stock.quantity = newQuantity;

    if (costPrice !== undefined || sellingPrice !== undefined) {
        if (costPrice !== undefined) item.costPrice = batchCost;
        if (sellingPrice !== undefined) item.sellingPrice = Number(sellingPrice);
        await item.save({ session });
    }

    let supplierBalance = null;
    let paidAfterDayClose = false;
    if (supplier) {
        ({ balance: supplierBalance, afterDayClose: paidAfterDayClose = false } = await recordPurchase({
            organizationId,
            supplierId: supplier._id,
            branchId,
            value: lineAmount(quantity, batchCost),
            paidAmount: paidAmount ?? 0,
            refType: "StockBatch",
            refId: batch._id,
            note: note || `Stock in: ${quantity} × ${item.name} @ ${batchCost}`,
            userId,
            session,
            moneyAccountId: paidFrom,
        }));
    }

    const [movement] = await StockMovement.create([{
        organizationId, branchId, itemId,
        type: "purchase",
        quantity,
        previousQuantity: roundQty(newQuantity - quantity),
        newQuantity: stock.quantity,
        refId: batch._id,
        batchId: batch._id,
        costPrice: batchCost,
        note: note || null,
        supplierId: supplier?._id ?? null,
        ...(opening ? { kind: "opening" } : {}),
        createdBy: userId,
    }], { session });

    // Ledger #5/#6 (also product-create opening stock). The paid part is
    // what the supplier ledger got (paidAmount, 0 when none).
    await post(session, organizationId, async () => stockInDraft({
        batch, supplier, userId,
        paid: supplier ? Math.min(round2(paidAmount ?? 0), lineAmount(quantity, batchCost)) : 0,
        money: {
            moneyAccountId: paidFrom,
            branchId: await moneyBranchOf({ organizationId, branchId, accountId: paidFrom, session }),
        },
    }));

    return {
        stock, batch, movement,
        // supplier.afterDayClose: the paid part was made after today's close.
        ...(supplier ? { supplier: {
            id: supplier._id, name: supplier.name, currentBalance: supplierBalance,
            ...(paidAfterDayClose ? { afterDayClose: true } : {}),
        } } : {}),
    };
}
