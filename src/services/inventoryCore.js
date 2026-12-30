import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import Branch from "../Schemas/branch.js";
import StockMovement from "../Schemas/stockMovement.js";
import { AppError, round2 } from "../utils/transaction.js";
import { lineAmount, roundQty, QTY_EPS } from "../utils/quantity.js";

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
 * Callers make the StockMovement rows themselves: they know the type, reference
 * and note. A document with several lines saves them with saveMovements.
 */

/** Unique-enough batch code, e.g. "TRF-LX3K9A-01". */
export function makeBatchCode(prefix, index = 0) {
    const stamp = Date.now().toString(36).toUpperCase();
    const rand = Math.floor(Math.random() * 900 + 100);
    return `${prefix}-${stamp}${rand}-${String(index + 1).padStart(2, "0")}`;
}

/**
 * Save the movement rows of one document (sale, return, transfer) with a
 * single insert. Every row is validated first, as with create().
 *
 * History is read newest first by createdAt. One insert would give all rows
 * the same millisecond, and a product sold on two lines would list its lines
 * the wrong way round, so each row is 1 ms after the one before it. Rows that
 * already have a time (offline sales) keep it. Returns the saved rows.
 */
export async function saveMovements(rows, session) {
    if (!rows.length) return [];
    const now = Date.now();
    return StockMovement.insertMany(
        rows.map((row, i) => (row.createdAt ? row
            : { ...row, createdAt: new Date(now + i), updatedAt: new Date(now + i) })),
        { session, ordered: true }
    );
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
 * allocations: [{ batchId, batchNumber, quantity, costPrice, value }] oldest
 * first; value is the cost taken from that lot, see allocateFIFO.
 * Throws AppError 400 when there is not enough stock.
 */
export async function removeStockFIFO({ organizationId, branchId, item, qty: rawQty, userId, session }) {
    const qty = roundQty(rawQty);
    // Stock is always a multiple of 0.001 (plus float noise), so the half-step
    // tolerance only absorbs noise, never a missing unit.
    const stockDoc = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId: item._id, quantity: { $gte: qty - QTY_EPS } },
        { $inc: { quantity: -qty } },
        { returnDocument: "after", session }
    );
    if (!stockDoc) {
        const current = await Stock.findOne({ organizationId, branchId, itemId: item._id })
            .session(session).lean();
        throw new AppError(
            400,
            `Insufficient stock for "${item.name}" (available: ${roundQty(current?.quantity ?? 0)})`
        );
    }
    const newQuantity = await settleStockQuantity(stockDoc, session);

    const { allocations, totalCost } = await allocateFIFO({ organizationId, branchId, item, qty, userId, session });

    return {
        previousQuantity: roundQty(newQuantity + qty),
        newQuantity,
        allocations,
        totalCost,
    };
}

/**
 * After an $inc: when the stored quantity carries float noise (0.30000000000000004),
 * write it back rounded to 3 decimals. Compare-and-set on the value just read;
 * only decimal items ever need it. Returns the rounded quantity.
 */
export async function settleStockQuantity(stockDoc, session) {
    const rounded = roundQty(stockDoc.quantity);
    if (rounded !== stockDoc.quantity) {
        await Stock.updateOne({ _id: stockDoc._id, quantity: stockDoc.quantity }, { $set: { quantity: rounded } }, { session });
    }
    return rounded;
}

/**
 * Add to the stock totals of a branch, each item once, whatever the number of
 * items in 2 commands (3 when a total carries float noise, see
 * settleStockQuantity). lines: [{ itemId, quantity }].
 * Returns the stock documents after it, in the order of the lines.
 */
export async function addStockTotals({ organizationId, branchId, lines, session }) {
    await Stock.bulkWrite(lines.map(({ itemId, quantity }) => ({ updateOne: {
        filter: { organizationId, branchId, itemId },
        update: { $inc: { quantity } },
        upsert: true, setDefaultsOnInsert: false,
    } })), { session });
    const stocks = await Stock.find({ organizationId, branchId, itemId: { $in: lines.map((l) => l.itemId) } }).session(session);

    const noisy = stocks.filter((s) => roundQty(s.quantity) !== s.quantity);
    if (noisy.length) {
        await Stock.bulkWrite(noisy.map((s) => ({ updateOne: {
            filter: { _id: s._id, quantity: s.quantity }, update: { $set: { quantity: roundQty(s.quantity) } },
        } })), { session });
        for (const s of noisy) s.quantity = roundQty(s.quantity);
    }
    const byItem = new Map(stocks.map((s) => [String(s.itemId), s]));
    return lines.map((l) => byItem.get(String(l.itemId)));
}

/**
 * What `quantity` units still in a lot are worth, in whole paisa. A lot with a
 * saved `value` starts at exactly that and is never worth more.
 */
export function lotValue(lot, quantity) {
    if (lot.value === undefined || lot.value === null) return round2(lot.costPrice * quantity);
    return quantity >= lot.initialQuantity ? lot.value : Math.min(lot.value, lineAmount(quantity, lot.costPrice));
}

/**
 * Allocate `qty` units (already taken off the stock total) over the branch's
 * active batches, oldest first. Stock that predates batches is covered by an
 * auto-created GAPFILL- batch (older ones were called OPENING-) at the item's cost price.
 *
 * The cost taken from a lot is its value before minus its value after, each in
 * whole paisa. However many small parts a lot is sold in, they add up to
 * exactly what it came in for. A plain quantity x cost would round every part
 * the same way, and the books would leave the stock lots behind.
 * Returns { allocations, totalCost }, totalCost = the sum of the values.
 */
async function allocateFIFO({ organizationId, branchId, item, qty, userId, session }) {
    const batches = await StockBatch.find({
        organizationId, branchId, itemId: item._id,
        status: "active", remainingQuantity: { $gt: 0 },
    }).sort({ createdAt: 1, _id: 1 }).session(session);

    // Legacy stock that was added before batches existed: cover the gap
    // with an opening batch at the item's cost price.
    const batchQty = roundQty(batches.reduce((s, b) => s + b.remainingQuantity, 0));
    if (batchQty < qty) {
        const missingQty = roundQty(qty - batchQty);
        const [openingBatch] = await StockBatch.create([{
            organizationId, branchId, itemId: item._id,
            batchNumber: `GAPFILL-${Date.now().toString(36).toUpperCase()}`,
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
        const take = roundQty(Math.min(b.remainingQuantity, needed));
        const before = lotValue(b, b.remainingQuantity);
        b.remainingQuantity = roundQty(b.remainingQuantity - take);
        if (b.remainingQuantity <= 0) {
            b.remainingQuantity = 0;
            b.status = "depleted";
        }
        await b.save({ session });
        const value = round2(before - lotValue(b, b.remainingQuantity));
        allocations.push({ batchId: b._id, batchNumber: b.batchNumber, quantity: take, costPrice: b.costPrice, value });
        totalCost += value;
        needed = roundQty(needed - take);
    }

    return { allocations, totalCost: round2(totalCost) };
}

/**
 * Offline sales: take as many of `qty` units as the branch has (never below
 * zero), FIFO. The decrement is a compare-and-set on the quantity just read,
 * so a concurrent change makes it retry with the new figure; inside a
 * transaction a write conflict also retries the whole transaction.
 *
 * Returns { taken, short, previousQuantity, newQuantity, allocations, totalCost }
 * (allocations/totalCost cover only the `taken` units).
 */
export async function removeAvailableStockFIFO({ organizationId, branchId, item, qty: rawQty, userId, session }) {
    const qty = roundQty(rawQty);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = await Stock.findOne({ organizationId, branchId, itemId: item._id })
            .session(session).lean();
        const available = Math.max(0, roundQty(current?.quantity ?? 0));
        const take = roundQty(Math.min(qty, available));
        if (take <= 0) {
            return { taken: 0, short: qty, previousQuantity: available, newQuantity: available, allocations: [], totalCost: 0 };
        }
        const stockDoc = await Stock.findOneAndUpdate(
            { _id: current._id, quantity: current.quantity },
            { $inc: { quantity: -take } },
            { returnDocument: "after", session }
        );
        if (!stockDoc) continue; // changed meanwhile: read again
        const newQuantity = Math.max(0, await settleStockQuantity(stockDoc, session));
        const { allocations, totalCost } = await allocateFIFO({ organizationId, branchId, item, qty: take, userId, session });
        return {
            taken: take,
            short: roundQty(qty - take),
            previousQuantity: roundQty(newQuantity + take),
            newQuantity,
            allocations,
            totalCost,
        };
    }
    throw new AppError(409, `Stock of "${item.name}" is changing too fast, please retry`);
}

/**
 * Put stock into a branch as new batches, one per lot, keeping each lot's
 * cost price. Lots with the same cost are merged into one batch.
 *
 * lots: [{ quantity, costPrice, value? }] in the order they should be consumed
 * later. value = the exact cost of that lot; without it, quantity x cost.
 * Returns { previousQuantity, newQuantity, batches, totalCost, quantity }.
 */
export async function addStockLots({ organizationId, branchId, itemId, lots, batchPrefix, note, userId, session }) {
    const merged = [];
    for (const raw of lots) {
        const lot = {
            quantity: roundQty(raw.quantity), costPrice: raw.costPrice,
            ...(raw.value === undefined || raw.value === null ? {} : { value: raw.value }),
        };
        if (!(lot.quantity > 0)) continue;
        const last = merged[merged.length - 1];
        if (last && last.costPrice === lot.costPrice && ("value" in last) === ("value" in lot)) {
            last.quantity = roundQty(last.quantity + lot.quantity);
            if ("value" in lot) last.value = round2(last.value + lot.value);
        } else merged.push(lot);
    }
    const quantity = roundQty(merged.reduce((s, l) => s + l.quantity, 0));
    if (quantity <= 0) throw new AppError(400, "Nothing to add");

    const batches = await StockBatch.create(merged.map((lot, i) => ({
        organizationId, branchId, itemId,
        batchNumber: makeBatchCode(batchPrefix, i),
        costPrice: lot.costPrice,
        ...("value" in lot ? { value: lot.value } : {}),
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

    const newQuantity = await settleStockQuantity(stock, session);
    return {
        previousQuantity: roundQty(newQuantity - quantity),
        newQuantity,
        batches,
        quantity,
        totalCost: round2(merged.reduce((s, l) => s + (l.value ?? l.quantity * l.costPrice), 0)),
    };
}

/** Current stock quantity of one item in one branch (0 when no record). */
export async function currentQuantity(organizationId, branchId, itemId, session) {
    const doc = await Stock.findOne({ organizationId, branchId, itemId }).session(session).lean();
    return roundQty(doc?.quantity ?? 0);
}
