import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import Branch from "../Schemas/branch.js";
import { AppError } from "../utils/transaction.js";

/**
 * Low-level stock building blocks shared by sales, transfers, adjustments,
 * stock counts and returns. Every function must be called inside
 * runInTransaction and receives the transaction's `session`.
 *
 * - Stock is only ever decreased with a conditional atomic update
 *   (quantity >= qty, then $inc), so two requests can never oversell.
 * - Batches are consumed oldest first (FIFO).
 * - Stock is only ever increased with $inc (upsert for a new item/branch).
 *
 * Callers write the StockMovement themselves: they know the type, reference
 * and note.
 */

/** Unique-enough batch code, e.g. "TRF-LX3K9A-01". */
export function makeBatchCode(prefix, index = 0) {
    const stamp = Date.now().toString(36).toUpperCase();
    const rand = Math.floor(Math.random() * 900 + 100);
    return `${prefix}-${stamp}${rand}-${String(index + 1).padStart(2, "0")}`;
}

/** Load an active branch of the organization or throw 400. */
export async function requireActiveBranch(organizationId, branchId, session, label = "Branch") {
    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true })
        .session(session).lean();
    if (!branch) throw new AppError(400, `${label} not found or inactive`);
    return branch;
}

/**
 * Take `qty` units of `item` out of a branch: atomic conditional decrement of
 * the stock total, then FIFO allocation over the branch's batches.
 *
 * Returns { previousQuantity, newQuantity, allocations, totalCost }.
 * allocations: [{ batchId, batchNumber, quantity, costPrice }] oldest first.
 * Throws AppError 400 when there is not enough stock.
 */
export async function removeStockFIFO({ organizationId, branchId, item, qty, userId, session }) {
    const stockDoc = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId: item._id, quantity: { $gte: qty } },
        { $inc: { quantity: -qty } },
        { returnDocument: "after", session }
    );
    if (!stockDoc) {
        const current = await Stock.findOne({ organizationId, branchId, itemId: item._id })
            .session(session).lean();
        throw new AppError(
            400,
            `Insufficient stock for "${item.name}" (available: ${current?.quantity ?? 0})`
        );
    }

    const batches = await StockBatch.find({
        organizationId, branchId, itemId: item._id,
        status: "active", remainingQuantity: { $gt: 0 },
    }).sort({ createdAt: 1, _id: 1 }).session(session);

    // Legacy stock that was added before batches existed: cover the gap
    // with an opening batch at the item's cost price.
    const batchQty = batches.reduce((s, b) => s + b.remainingQuantity, 0);
    if (batchQty < qty) {
        const missingQty = qty - batchQty;
        const [openingBatch] = await StockBatch.create([{
            organizationId, branchId, itemId: item._id,
            batchNumber: `OPENING-${Date.now().toString(36).toUpperCase()}`,
            costPrice: item.costPrice,
            initialQuantity: missingQty,
            remainingQuantity: missingQty,
            status: "active",
            note: "Auto-created opening batch for legacy unbatched stock",
            createdBy: userId,
        }], { session });
        batches.push(openingBatch);
    }

    let needed = qty;
    let totalCost = 0;
    const allocations = [];
    for (const b of batches) {
        if (needed <= 0) break;
        const take = Math.min(b.remainingQuantity, needed);
        b.remainingQuantity -= take;
        if (b.remainingQuantity <= 0) {
            b.remainingQuantity = 0;
            b.status = "depleted";
        }
        await b.save({ session });
        allocations.push({ batchId: b._id, batchNumber: b.batchNumber, quantity: take, costPrice: b.costPrice });
        totalCost += take * b.costPrice;
        needed -= take;
    }

    return {
        previousQuantity: stockDoc.quantity + qty,
        newQuantity: stockDoc.quantity,
        allocations,
        totalCost,
    };
}

/**
 * Put stock into a branch as new batches, one per lot, keeping each lot's
 * cost price. Lots with the same cost are merged into one batch.
 *
 * lots: [{ quantity, costPrice }] in the order they should be consumed later.
 * Returns { previousQuantity, newQuantity, batches, totalCost, quantity }.
 */
export async function addStockLots({ organizationId, branchId, itemId, lots, batchPrefix, note, userId, session }) {
    const merged = [];
    for (const lot of lots) {
        if (!(lot.quantity > 0)) continue;
        const last = merged[merged.length - 1];
        if (last && last.costPrice === lot.costPrice) last.quantity += lot.quantity;
        else merged.push({ quantity: lot.quantity, costPrice: lot.costPrice });
    }
    const quantity = merged.reduce((s, l) => s + l.quantity, 0);
    if (quantity <= 0) throw new AppError(400, "Nothing to add");

    const batches = await StockBatch.create(merged.map((lot, i) => ({
        organizationId, branchId, itemId,
        batchNumber: makeBatchCode(batchPrefix, i),
        costPrice: lot.costPrice,
        initialQuantity: lot.quantity,
        remainingQuantity: lot.quantity,
        status: "active",
        note: note || null,
        createdBy: userId,
    })), { session, ordered: true });

    const stock = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId },
        { $inc: { quantity } },
        { returnDocument: "after", upsert: true, session, setDefaultsOnInsert: false }
    );

    return {
        previousQuantity: stock.quantity - quantity,
        newQuantity: stock.quantity,
        batches,
        quantity,
        totalCost: merged.reduce((s, l) => s + l.quantity * l.costPrice, 0),
    };
}

/** Current stock quantity of one item in one branch (0 when no record). */
export async function currentQuantity(organizationId, branchId, itemId, session) {
    const doc = await Stock.findOne({ organizationId, branchId, itemId }).session(session).lean();
    return doc?.quantity ?? 0;
}
