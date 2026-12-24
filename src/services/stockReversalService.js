import mongoose from "mongoose";
import Branch from "../Schemas/branch.js";
import Item from "../Schemas/item.js";
import Purchase from "../Schemas/purchase.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import { AppError, round2 } from "../utils/transaction.js";
import { assertQtyForUnit, lineAmount, roundQty } from "../utils/quantity.js";
import { assertSameDetails, fingerprint, idKey, OWNER_VIEWER, saveOnce, textKey } from "../utils/requestKey.js";
import { currentQuantity, saveMovements } from "./inventoryCore.js";
import { incrementSupplierBalance } from "./supplierService.js";
import { closedToday } from "./dayLockService.js";
import { getLedger, postMany } from "./ledger/postingService.js";
import { stockInReversalDraft } from "./ledger/rules.js";

/**
 * Undo a wrong stock in, one lot at a time (plans/phase-12-contract.md), owner
 * only. Takes back only what is still in the lot, in the branch where it came
 * in. What was sold, moved or corrected keeps its cost. With a supplier the
 * shop owes less, below zero is an advance; no cash moves.
 *
 * Reverses the lot, the stock total, the supplier balance and the books. The
 * product's cost and selling price stay as the stock in left them.
 */

const NO = {
    NOT_A_STOCK_IN: [400, "Only goods added with Stock in can be taken back here"],
    ALREADY_REVERSED: [409, "Everything that was left of this stock in was already taken back"],
    NOTHING_LEFT: [409, "Nothing is left of this stock in, so nothing can be taken back"],
};
export const refuse = (code) => new AppError(NO[code][0], NO[code][1], { code });
const notFound = () => new AppError(404, "Stock in not found");

async function loadBatch({ organizationId, batchId, session = null }) {
    const batch = mongoose.isValidObjectId(batchId)
        ? await StockBatch.findOne({ _id: batchId, organizationId }).session(session).lean() : null;
    if (!batch) throw notFound();
    return batch;
}

/**
 * Was this lot made by a stock in? Only a stock in writes a "purchase" movement
 * for its lot; batch numbers prove nothing, people can type them. The movement
 * is written right after the lot, so the item index finds it at once.
 */
const isStockIn = async (batch, session = null) => Boolean(await StockMovement.findOne({
    organizationId: batch.organizationId, branchId: batch.branchId, itemId: batch.itemId,
    createdAt: { $gte: batch.createdAt }, type: "purchase", refId: batch._id,
}).sort({ createdAt: 1 }).select("_id").session(session).lean());

/**
 * How much of each lot can be taken back, and why not when it is nothing:
 * [{ left, why, stock }] in the order of `batches`. stock = the stock total as
 * read, { _id, quantity } or undefined. The lots are in one branch, each of
 * another product, or one stock total would be counted for two of them.
 */
export async function whatIsLeft(batches, session = null) {
    const [{ organizationId, branchId }] = batches;
    const stocks = new Map((await Stock.find({ organizationId, branchId, itemId: { $in: batches.map((b) => b.itemId) } })
        .select("itemId quantity").session(session).lean()).map((s) => [String(s.itemId), s]));
    const out = [];
    for (const batch of batches) {
        const stock = stocks.get(String(batch.itemId));
        // Old data can have more in its lots than in the stock total: never take the total below zero.
        let left = Math.max(0, roundQty(Math.min(batch.remainingQuantity, stock?.quantity ?? 0)));
        let why = null;
        // Only a stock in can be on a bill, so those need no look-up.
        if (!batch.purchaseId && !await isStockIn(batch, session)) [left, why] = [0, "NOT_A_STOCK_IN"];
        else if (!(left > 0)) why = batch.reversedQuantity > 0 ? "ALREADY_REVERSED" : "NOTHING_LEFT";
        out.push({ left, why, stock });
    }
    return out;
}

/**
 * Cost of taking `quantity` more out of a lot. Worked out as a difference of
 * totals, so a lot taken back in parts adds up to exactly what it came in for.
 */
export const valueOf = (batch, quantity) => {
    const before = batch.reversedQuantity ?? 0;
    return round2(lineAmount(roundQty(before + quantity), batch.costPrice) - lineAmount(before, batch.costPrice));
};

/**
 * What every lot of one undo has in common, read once in the transaction:
 * { branch, supplier (null without one), ledger, closed }. closed = today's
 * close of the branch, or null.
 */
export async function loadReversalShared(session, { organizationId, branchId, supplierId, at }) {
    return {
        branch: await Branch.findOne({ _id: branchId, organizationId }).select("name").session(session).lean(),
        supplier: supplierId
            ? await Supplier.findOne({ _id: supplierId, organizationId }).select("name").session(session).lean() : null,
        ledger: await getLedger(session, organizationId),
        closed: await closedToday({ organizationId, branchId, session, now: at }),
    };
}

/**
 * The core: take back what is left of lots that came in together, inside the
 * caller's transaction. Lots with nothing left are skipped. Rows are written
 * together, so the number of commands does not depend on the number of lots.
 *
 *   takes    [{ batch, quantity? }], see whatIsLeft for which lots go together;
 *            batch as read in this session, at most `quantity` when given
 *   at       the time of the whole undo: createdAt of its supplier rows, so
 *            they can be grouped
 *   shared   from loadReversalShared, for the branch and supplier of these lots
 *   request  { key, hash } of an Idempotency-Key kept on the lots, or null
 *
 * Returns { lots: [{ why, reversal, stockQuantity }], value, supplierBalance }:
 * lots in the order of `takes`, reversal { _id, quantity, value } or null when
 * `why` says NOT_A_STOCK_IN, ALREADY_REVERSED or NOTHING_LEFT.
 * A lot that is on a bill: the caller raises Purchase.reversedValue.
 */
export async function reverseStockInLots(session, { takes, reason, userId, at, shared, request = null }) {
    const { organizationId, branchId, supplierId } = takes[0].batch;
    if (takes.some(({ batch }) => idKey(shared.branch?._id) !== idKey(batch.branchId) || idKey(shared.supplier?._id) !== idKey(batch.supplierId))) {
        throw new Error("reverseStockInLots: shared belongs to another branch or supplier");
    }

    const found = await whatIsLeft(takes.map((t) => t.batch), session);
    const lots = takes.map(({ batch, quantity = null }, i) => {
        const { left, why, stock } = found[i];
        if (why) return { why, reversal: null, stockQuantity: roundQty(stock?.quantity ?? 0) };
        const take = quantity === null ? left : Math.min(left, roundQty(quantity));
        return {
            batch, stock, why,
            reversal: { _id: new mongoose.Types.ObjectId(), quantity: take, value: valueOf(batch, take) },
            stockQuantity: roundQty(stock.quantity - take),
        };
    });
    const taken = lots.filter((l) => l.reversal);
    const value = round2(taken.reduce((sum, l) => sum + l.reversal.value, 0));
    const answer = (supplierBalance) => ({
        lots: lots.map(({ why, reversal, stockQuantity }) => ({ why, reversal, stockQuantity })), value, supplierBalance,
    });
    if (!taken.length) return answer(null);

    // Compare-and-set on what was read. A sale that took from the stock or the
    // lot meanwhile also makes MongoDB run the whole transaction again.
    const stocks = await Stock.bulkWrite(taken.map(({ stock, stockQuantity }) => ({ updateOne: {
        filter: { _id: stock._id, quantity: stock.quantity }, update: { $set: { quantity: stockQuantity } },
    } })), { session });
    const batches = await StockBatch.bulkWrite(taken.map(({ batch, reversal }) => {
        const remainingQuantity = roundQty(batch.remainingQuantity - reversal.quantity);
        return { updateOne: {
            filter: { _id: batch._id, organizationId, remainingQuantity: batch.remainingQuantity },
            update: {
                $set: {
                    remainingQuantity,
                    reversedQuantity: roundQty((batch.reversedQuantity ?? 0) + reversal.quantity),
                    status: remainingQuantity > 0 ? "active" : "depleted",
                },
                $push: { reversals: {
                    ...reversal, reason, createdBy: userId, createdAt: at,
                    ...(request ? { clientRequestId: request.key, clientRequestHash: request.hash } : {}),
                } },
            },
        } };
    }), { session });
    if (stocks.matchedCount !== taken.length || batches.matchedCount !== taken.length) {
        throw new AppError(409, "This stock is changing right now. Please try again.");
    }

    let supplierBalance = null;
    if (supplierId) {
        supplierBalance = await incrementSupplierBalance(supplierId, organizationId, -value, session);
        let balance = round2(supplierBalance + value);
        await SupplierLedger.insertMany(taken.map(({ batch, reversal }) => {
            balance = round2(balance - reversal.value);
            return {
                organizationId, supplierId, branchId,
                type: "purchase_reversal",
                amount: reversal.value,
                balanceAfter: balance,
                refType: "StockBatch",
                refId: batch._id,
                ...(batch.purchaseId ? { purchaseId: batch.purchaseId } : {}),
                note: reason,
                createdBy: userId,
                createdAt: at,
                ...(shared.closed ? { afterDayClose: true } : {}),
            };
        }), { session, ordered: true });
    }

    // 1 ms apart, as saveMovements does: history is read by createdAt, page by page.
    const movements = await saveMovements(taken.map(({ batch, reversal, stockQuantity }, i) => ({
        _id: reversal._id,
        organizationId, branchId, itemId: batch.itemId,
        type: "purchase_reversal",
        quantity: reversal.quantity,
        previousQuantity: roundQty(stockQuantity + reversal.quantity),
        newQuantity: stockQuantity,
        refId: batch._id,
        batchId: batch._id,
        costPrice: batch.costPrice, value: reversal.value,
        supplierId: supplierId ?? null,
        note: reason,
        createdBy: userId,
        createdAt: new Date(at.getTime() + i),
    })), session);

    await postMany(session, organizationId, movements.map((movement) => () => stockInReversalDraft({ movement })), { ledger: shared.ledger });

    return answer(supplierBalance);
}

/**
 * reverseStockInLots for one lot. A lot of a purchase bill also raises the
 * bill's reversedValue. Throws NOT_A_STOCK_IN, ALREADY_REVERSED or NOTHING_LEFT.
 * Returns { reversal: { _id, quantity, value }, batch, supplierBalance, stockQuantity }.
 */
export async function reverseStockInLot(session, { batch, quantity = null, ...rest }) {
    const { lots: [{ why, reversal, stockQuantity }], supplierBalance } = await reverseStockInLots(session, {
        ...rest, takes: [{ batch, quantity }],
    });
    if (why) throw refuse(why);
    const { organizationId, purchaseId } = batch;
    if (purchaseId) {
        await Purchase.updateOne({ _id: purchaseId, organizationId }, { $inc: { reversedValue: reversal.value } }, { session });
    }
    const updated = await StockBatch.findById(batch._id).session(session).lean();
    return { reversal, batch: updated, supplierBalance, stockQuantity };
}

async function supplierBalanceOf(batch, session = null) {
    if (!batch.supplierId) return null;
    const supplier = await Supplier.findOne({ _id: batch.supplierId, organizationId: batch.organizationId })
        .select("currentBalance").session(session).lean();
    return supplier ? round2(supplier.currentBalance) : null;
}

/** POST /stock/batches/:batchId/reverse. Returns the core's result plus replayed. */
export async function reverseStockIn({ organizationId, userId, batchId, reason, quantity = null, idempotencyKey }) {
    const hash = fingerprint({
        undoStockIn: idKey(batchId), reason: textKey(reason), quantity: quantity === null ? null : roundQty(quantity),
    });

    return saveOnce({
        key: idempotencyKey,
        // The key is looked up inside its own lot, so it needs no index.
        find: async (session) => {
            const batch = await loadBatch({ organizationId, batchId, session });
            const saved = batch.reversals?.find((r) => r.clientRequestId === idempotencyKey);
            if (!saved) return null;
            const { _id, quantity: amount, value, createdAt, createdBy, clientRequestHash } = saved;
            assertSameDetails({
                hash, viewer: OWNER_VIEWER, label: "stock correction",
                saved: { _id, amount, createdAt, createdBy, branchId: batch.branchId, hash: clientRequestHash },
            });
            return {
                reversal: { _id, quantity: amount, value },
                batch,
                supplierBalance: await supplierBalanceOf(batch, session),
                stockQuantity: await currentQuantity(organizationId, batch.branchId, batch.itemId, session),
                replayed: true,
            };
        },
        run: async (session) => {
            const at = new Date();
            const batch = await loadBatch({ organizationId, batchId, session });
            if (quantity !== null) {
                const item = await Item.findOne({ _id: batch.itemId, organizationId }).select("name unit").session(session).lean();
                assertQtyForUnit(item?.unit, quantity, { itemName: item?.name });
            }
            const shared = await loadReversalShared(session, {
                organizationId, branchId: batch.branchId, supplierId: batch.supplierId, at,
            });
            return reverseStockInLot(session, {
                batch, quantity, reason, userId, at, shared,
                request: idempotencyKey ? { key: idempotencyKey, hash } : null,
            });
        },
    });
}

/** GET /stock/batches/:batchId/reverse-check: what an undo would do now. Reads only. */
export async function reverseCheck({ organizationId, batchId }) {
    const batch = await loadBatch({ organizationId, batchId });
    const [[{ left, why }], item, supplier, paid] = await Promise.all([
        whatIsLeft([batch]),
        Item.findOne({ _id: batch.itemId, organizationId }).select("name unit").lean(),
        batch.supplierId ? Supplier.findOne({ _id: batch.supplierId, organizationId }).select("name currentBalance").lean() : null,
        batch.supplierId ? SupplierLedger.findOne({
            organizationId, supplierId: batch.supplierId, createdAt: { $gte: batch.createdAt },
            type: "payment", refType: "StockBatch", refId: batch._id,
        }).select("amount").lean() : null,
    ]);
    // Without a supplier the whole value came from the account that was chosen, if one was.
    const paidAtStockIn = batch.supplierId ? (paid?.amount ?? 0)
        : (batch.paidFromAccountId ? lineAmount(batch.initialQuantity, batch.costPrice) : 0);
    const takenBack = batch.reversedQuantity ?? 0;
    return {
        batchId: String(batch._id),
        itemName: item?.name ?? "",
        unit: item?.unit ?? null,
        received: batch.initialQuantity,
        left,
        // Everything that left the lot in another way: sold, moved to another branch or corrected.
        sold: roundQty(batch.initialQuantity - batch.remainingQuantity - takenBack),
        takenBack,
        costPrice: batch.costPrice,
        value: valueOf(batch, left),
        supplier: supplier ? { _id: String(supplier._id), name: supplier.name } : null,
        supplierBalance: supplier ? round2(supplier.currentBalance) : null,
        paidAtStockIn,
        canReverse: why === null,
        why,
    };
}
