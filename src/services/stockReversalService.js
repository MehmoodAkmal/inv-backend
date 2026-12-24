import mongoose from "mongoose";
import Branch from "../Schemas/branch.js";
import Item from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import { AppError, round2 } from "../utils/transaction.js";
import { assertQtyForUnit, lineAmount, QTY_EPS, roundQty } from "../utils/quantity.js";
import { assertSameDetails, fingerprint, idKey, OWNER_VIEWER, saveOnce, textKey } from "../utils/requestKey.js";
import { currentQuantity, settleStockQuantity } from "./inventoryCore.js";
import { incrementSupplierBalance } from "./supplierService.js";
import { closedToday } from "./dayLockService.js";
import { getLedger, post } from "./ledger/postingService.js";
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
const refuse = (code) => new AppError(NO[code][0], NO[code][1], { code });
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

/** How much can be taken back, and why not when it is nothing: { left, why }. */
async function whatIsLeft(batch, session = null) {
    if (!await isStockIn(batch, session)) return { left: 0, why: "NOT_A_STOCK_IN" };
    // Old data can have more in its lots than in the stock total: never take the total below zero.
    const inStock = await currentQuantity(batch.organizationId, batch.branchId, batch.itemId, session);
    const left = Math.max(0, roundQty(Math.min(batch.remainingQuantity, inStock)));
    if (left > 0) return { left, why: null };
    return { left, why: batch.reversedQuantity > 0 ? "ALREADY_REVERSED" : "NOTHING_LEFT" };
}

/**
 * Cost of taking `quantity` more out of a lot. Worked out as a difference of
 * totals, so a lot taken back in parts adds up to exactly what it came in for.
 */
const valueOf = (batch, quantity) => {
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
 * The core: take back what is left of one lot, at most `quantity` when given,
 * inside the caller's transaction.
 *
 *   batch    the lot, read in this session
 *   at       the time of the whole undo: createdAt of every row written here,
 *            so the rows of one undo can be grouped
 *   shared   from loadReversalShared, for this lot's branch and supplier
 *   request  { key, hash } of an Idempotency-Key kept on the lot, or null
 *
 * Returns { reversal: { _id, quantity, value }, batch, supplierBalance, stockQuantity }.
 * Throws NOT_A_STOCK_IN, ALREADY_REVERSED or NOTHING_LEFT.
 */
export async function reverseStockInLot(session, { batch, quantity = null, reason, userId, at, shared, request = null }) {
    const { organizationId, branchId, itemId, supplierId, costPrice } = batch;
    if (idKey(shared.branch?._id) !== idKey(branchId) || idKey(shared.supplier?._id) !== idKey(supplierId)) {
        throw new Error("reverseStockInLot: shared belongs to another branch or supplier");
    }

    const { left, why } = await whatIsLeft(batch, session);
    if (why) throw refuse(why);
    const take = quantity === null ? left : Math.min(left, roundQty(quantity));
    const value = valueOf(batch, take);
    const reversalId = new mongoose.Types.ObjectId();

    const stock = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId, quantity: { $gte: take - QTY_EPS } },
        { $inc: { quantity: -take } },
        { returnDocument: "after", session },
    );
    if (!stock) throw refuse("NOTHING_LEFT");
    const stockQuantity = await settleStockQuantity(stock, session);

    // Compare-and-set on what was read. A sale that took from the lot meanwhile
    // also makes MongoDB run the whole transaction again.
    const remainingQuantity = roundQty(batch.remainingQuantity - take);
    const updated = await StockBatch.findOneAndUpdate(
        { _id: batch._id, organizationId, remainingQuantity: batch.remainingQuantity },
        {
            $set: {
                remainingQuantity,
                reversedQuantity: roundQty((batch.reversedQuantity ?? 0) + take),
                status: remainingQuantity > 0 ? "active" : "depleted",
            },
            $push: { reversals: {
                _id: reversalId, quantity: take, value, reason, createdBy: userId, createdAt: at,
                ...(request ? { clientRequestId: request.key, clientRequestHash: request.hash } : {}),
            } },
        },
        { returnDocument: "after", session },
    ).lean();
    if (!updated) throw new AppError(409, "This stock is changing right now. Please try again.");

    let supplierBalance = null;
    if (supplierId) {
        supplierBalance = await incrementSupplierBalance(supplierId, organizationId, -value, session);
        await SupplierLedger.create([{
            organizationId, supplierId, branchId,
            type: "purchase_reversal",
            amount: value,
            balanceAfter: supplierBalance,
            refType: "StockBatch",
            refId: batch._id,
            // Phase 13: copy the lot's purchaseId here.
            note: reason,
            createdBy: userId,
            createdAt: at,
            ...(shared.closed ? { afterDayClose: true } : {}),
        }], { session });
    }

    const [movement] = await StockMovement.create([{
        _id: reversalId,
        organizationId, branchId, itemId,
        type: "purchase_reversal",
        quantity: take,
        previousQuantity: roundQty(stockQuantity + take),
        newQuantity: stockQuantity,
        refId: batch._id,
        batchId: batch._id,
        costPrice, value,
        supplierId: supplierId ?? null,
        note: reason,
        createdBy: userId,
        createdAt: at,
    }], { session });

    await post(session, organizationId, () => stockInReversalDraft({ movement }), { ledger: shared.ledger });

    return { reversal: { _id: reversalId, quantity: take, value }, batch: updated, supplierBalance, stockQuantity };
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
    const [{ left, why }, item, supplier, paid] = await Promise.all([
        whatIsLeft(batch),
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
