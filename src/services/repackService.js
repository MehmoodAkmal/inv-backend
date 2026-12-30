import mongoose from "mongoose";
import Branch from "../Schemas/branch.js";
import Item, { REPACKS_KEPT } from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockCount from "../Schemas/stockCount.js";
import StockTransfer from "../Schemas/stockTransfer.js";
import { AppError, round2 } from "../utils/transaction.js";
import { hasValidDecimals, qtyGte, roundQty, unitAllowsDecimals } from "../utils/quantity.js";
import { assertSameDetails, fingerprint, idKey, OWNER_VIEWER, saveOnce } from "../utils/requestKey.js";
import { addStockLots, lotValue, removeStockFIFO, saveMovements } from "./inventoryCore.js";

/**
 * "Sell this loose" (plans/loose-sale.md sections 5 and 8), owner only: move all
 * stock of a product counted in bags, boxes or pieces to another product
 * counted loose, 1 old unit = `size` new ones, and switch the old one off.
 *
 * It is the same stock under another name: every branch keeps its own, closed
 * branches too, and every lot its exact value. So nothing is posted to the
 * books, and there is no profit, loss, purchase or sale. Old sales and bills
 * stay on the old product. A return of an old sale puts a bag back on it, also
 * when it is switched off, so the step can be run again.
 *
 * The run is kept on the old product (Item.repacks). It holds the
 * Idempotency-Key, and its _id is the refId of all its movements.
 */

const WHY = {
    TRANSFER_ON_WAY: "This product is in a transfer that is still on the way. Receive or cancel it first.",
    COUNT_OPEN: "One of the two products is in a stock count that is not finished. Approve or reject it first.",
    LOTS_MISSING: "Part of this stock is very old and has no cost lots, so it can't be moved. Let it sell out from the old product.",
    NOTHING_TO_MOVE: "This product is already switched off and has no stock left to move.",
};
const blocked = (why) => new AppError(409, WHY[why], { code: "REPACK_BLOCKED", details: { why } });
const wrong = (message, field, code = "BUSINESS_RULE") => new AppError(400, message, { code, field });

async function loadOld({ organizationId, itemId, session = null, runs = false }) {
    const item = mongoose.isValidObjectId(itemId)
        ? await Item.findOne({ _id: itemId, organizationId }).select(runs ? "+repacks" : "").session(session).lean() : null;
    if (!item) throw new AppError(404, "Item not found");
    return item;
}

function assertCountedWhole(item) {
    if (unitAllowsDecimals(item.unit)) {
        throw wrong(`"${item.name}" is already sold loose, in ${item.unit}. Only a product counted in bags, boxes or pieces can be moved.`);
    }
}

async function loadTarget({ organizationId, item, toItemId, session = null }) {
    if (idKey(toItemId) === idKey(item._id)) throw wrong("Choose another product, not the same one", "toItemId");
    const target = await Item.findOne({ _id: toItemId, organizationId, isActive: true }).session(session).lean();
    if (!target) throw wrong("The loose product was not found or is switched off", "toItemId");
    // A box of 24 pieces can itself be counted in pieces; "1 bag = 2 bags" is a mistake.
    if (target.unit === item.unit && item.unit !== "piece") {
        throw wrong(`"${target.name}" is also counted in ${target.unit}. Choose a product counted loose.`, "toItemId");
    }
    return target;
}

function assertSize(size, target) {
    if (!unitAllowsDecimals(target.unit) && !Number.isInteger(size)) {
        throw wrong(`"${target.name}" is counted in whole ${target.unit}: enter a whole number`, "size", "VALIDATION_ERROR");
    }
}

/**
 * Where the old product has stock: [{ branchId, branchName, isActive, quantity,
 * value, lotsMissing }]. value = the exact cost that moves, oldest lots first.
 * Old data can have more in its lots than in the stock total; the extra stays.
 */
async function stockOf({ organizationId, itemId, session = null }) {
    const branches = await Branch.find({ organizationId }).select("name isActive").sort({ _id: 1 }).session(session).lean();
    const where = { organizationId, branchId: { $in: branches.map((b) => b._id) }, itemId };
    const stocks = new Map((await Stock.find({ ...where, quantity: { $gt: 0 } }).select("branchId quantity").session(session).lean())
        .map((s) => [String(s.branchId), roundQty(s.quantity)]));
    const lots = stocks.size
        ? await StockBatch.find({ ...where, status: "active", remainingQuantity: { $gt: 0 } })
            .select("branchId costPrice value initialQuantity remainingQuantity").sort({ createdAt: 1, _id: 1 }).session(session).lean()
        : [];
    return branches.filter((b) => stocks.get(String(b._id)) > 0).map((b) => {
        const quantity = stocks.get(String(b._id));
        let left = quantity;
        let value = 0;
        for (const lot of lots.filter((l) => String(l.branchId) === String(b._id))) {
            const take = roundQty(Math.min(left, lot.remainingQuantity));
            value += lotValue(lot, lot.remainingQuantity) - lotValue(lot, roundQty(lot.remainingQuantity - take));
            left = roundQty(left - take);
        }
        return {
            branchId: b._id, branchName: b.name, isActive: b.isActive !== false,
            quantity, value: round2(value), lotsMissing: !qtyGte(0, left),
        };
    });
}

/**
 * What must be finished first, as `why` codes. A transfer matters only for the
 * old product: what arrives would be bags again. A count matters for both: its
 * numbers were written while the goods still had the other name.
 */
async function blockersOf({ organizationId, itemId, toItemId = null, rows, session = null }) {
    const why = [];
    if (await StockTransfer.exists({ organizationId, status: "sent", "items.itemId": itemId }).session(session)) why.push("TRANSFER_ON_WAY");
    const counted = { $in: [itemId, ...(toItemId ? [toItemId] : [])] };
    if (await StockCount.exists({ organizationId, status: { $in: ["draft", "submitted"] }, "lines.itemId": counted }).session(session)) why.push("COUNT_OPEN");
    if (rows.some((r) => r.lotsMissing)) why.push("LOTS_MISSING");
    return why;
}

const totals = (branches) => ({
    quantity: roundQty(branches.reduce((s, b) => s + b.quantity, 0)),
    ...(branches.every((b) => b.newQuantity !== undefined)
        ? { newQuantity: roundQty(branches.reduce((s, b) => s + b.newQuantity, 0)) } : {}),
    value: round2(branches.reduce((s, b) => s + b.value, 0)),
});

/** GET /items/:id/repack-check: what a move would do now. Reads only. size and toItemId are optional. */
export async function repackCheck({ organizationId, itemId, toItemId = null, size = null }) {
    const item = await loadOld({ organizationId, itemId });
    assertCountedWhole(item);
    const target = toItemId ? await loadTarget({ organizationId, item, toItemId }) : null;
    if (target && size) assertSize(size, target);
    const rows = await stockOf({ organizationId, itemId: item._id });
    const why = await blockersOf({ organizationId, itemId: item._id, toItemId: target?._id, rows });
    if (!rows.length && item.isActive === false) why.push("NOTHING_TO_MOVE");
    const branches = rows.map(({ lotsMissing: _, ...r }) => ({ ...r, ...(size ? { newQuantity: roundQty(r.quantity * size) } : {}) }));
    return {
        item: { _id: item._id, name: item.name, unit: item.unit, isActive: item.isActive !== false, barcode: item.barcode ?? null },
        branches, ...totals(branches),
        canRepack: why.length === 0,
        blockers: why.map((w) => ({ why: w, message: WHY[w] })),
    };
}

/** The answer, the same for the first request and a repeated one. */
async function answerOf({ organizationId, item, run, session = null }) {
    const target = await Item.findOne({ _id: run.toItemId, organizationId }).select("name unit barcode").session(session).lean();
    const names = new Map((await Branch.find({ _id: { $in: run.branches.map((b) => b.branchId) }, organizationId })
        .select("name").session(session).lean()).map((b) => [String(b._id), b.name]));
    const branches = run.branches.map((b) => ({
        branchId: b.branchId, branchName: names.get(String(b.branchId)) ?? null,
        quantity: b.quantity, newQuantity: roundQty(b.quantity * run.size), value: b.value,
    }));
    return {
        repack: { _id: run._id, at: run.at, size: run.size, branches, ...totals(branches) },
        item: { _id: item._id, name: item.name, unit: item.unit, isActive: item.isActive !== false },
        toItem: { _id: run.toItemId, name: target?.name ?? null, unit: target?.unit ?? null, barcode: target?.barcode ?? null },
    };
}

/** POST /items/:id/repack. input: { organizationId, userId, itemId, toItemId, size, moveBarcode, idempotencyKey } */
export async function repackItem(input) {
    const { organizationId, itemId, toItemId, size, moveBarcode = false, idempotencyKey } = input;
    if (!idempotencyKey) throw new AppError(400, "An Idempotency-Key header is required", { code: "VALIDATION_ERROR" });
    const hash = fingerprint({ repack: idKey(itemId), toItemId: idKey(toItemId), size: roundQty(size), moveBarcode: Boolean(moveBarcode) });
    return saveOnce({
        key: idempotencyKey,
        // The key is looked up inside its own product, so it needs no index.
        find: async (session) => {
            const item = await loadOld({ organizationId, itemId, session, runs: true });
            const run = item.repacks?.find((r) => r.clientRequestId === idempotencyKey);
            if (!run) return null;
            assertSameDetails({
                hash, viewer: OWNER_VIEWER, label: "move",
                saved: { _id: run._id, amount: null, createdAt: run.at, createdBy: run.by, hash: run.clientRequestHash },
            });
            return { ...(await answerOf({ organizationId, item, run, session })), replayed: true };
        },
        run: (session) => repackInSession({ ...input, size: roundQty(size), hash }, session),
    });
}

async function repackInSession({ organizationId, userId, itemId, toItemId, size, moveBarcode, idempotencyKey, hash }, session) {
    const item = await loadOld({ organizationId, itemId, session });
    assertCountedWhole(item);
    const target = await loadTarget({ organizationId, item, toItemId, session });
    assertSize(size, target);
    const givesBarcode = Boolean(moveBarcode && item.barcode);
    if (givesBarcode && target.barcode) {
        throw wrong(`"${target.name}" already has a barcode. Remove it first, or leave this off.`, "moveBarcode");
    }

    const rows = await stockOf({ organizationId, itemId: item._id, session });
    const [why] = await blockersOf({ organizationId, itemId: item._id, toItemId: target._id, rows, session });
    if (why) throw blocked(why);
    if (!rows.length && item.isActive === false && !givesBarcode) throw blocked("NOTHING_TO_MOVE");

    const run = {
        _id: new mongoose.Types.ObjectId(), at: new Date(), by: userId, toItemId: target._id, size,
        branches: [], clientRequestId: idempotencyKey, clientRequestHash: hash,
    };
    // Both products are written in every run, before the stock: a second run, an
    // edit or a switch-off of either at the same moment makes one of the two
    // start again. The barcode is taken off first, it is unique in the shop.
    const claim = async (doc, update) => {
        const { matchedCount } = await Item.updateOne({ _id: doc._id, organizationId, unit: doc.unit }, update, { session });
        if (matchedCount !== 1) throw new AppError(409, "This product is changing right now. Please try again.");
    };
    await claim(item, { $set: { isActive: false }, ...(givesBarcode ? { $unset: { barcode: 1 } } : {}) });
    await claim(target, { $set: { updatedAt: run.at, ...(givesBarcode ? { barcode: item.barcode } : {}) } });

    const movements = [];
    const rule = `1 ${item.unit} = ${size} ${target.unit}`;
    for (const { branchId, quantity } of rows) {
        const ids = { organizationId, branchId, userId, session };
        const taken = await removeStockFIFO({ ...ids, item, qty: quantity });
        const lots = taken.allocations.map((a) => {
            const exact = a.quantity * size;
            // Only after an offline sale of half a bag: 2.333 boxes of 24 are not whole pieces.
            if (roundQty(exact) <= 0 || (!unitAllowsDecimals(target.unit) && (!hasValidDecimals(exact) || !Number.isInteger(roundQty(exact))))) {
                throw wrong(`${a.quantity} ${item.unit} of "${item.name}" do not make a whole number of ${target.unit}. Correct the stock first.`, "size");
            }
            return { quantity: roundQty(exact), costPrice: a.costPrice / size, value: a.value };
        });
        const added = await addStockLots({
            ...ids, itemId: target._id, lots, batchPrefix: "RPK", note: `From "${item.name}": ${rule}`,
        });
        const row = (product, type, moved, units, note, batchId = null) => ({
            organizationId, branchId, itemId: product._id, type, quantity: units,
            previousQuantity: moved.previousQuantity, newQuantity: moved.newQuantity,
            refId: run._id, batchId, costPrice: taken.totalCost / units, value: taken.totalCost, note, createdBy: userId,
        });
        const lotOf = (list, field) => (list.length === 1 ? list[0][field] : null);
        movements.push(
            row(item, "repack_out", taken, quantity, `Moved to "${target.name}": ${rule}`, lotOf(taken.allocations, "batchId")),
            row(target, "repack_in", added, added.quantity, `Moved from "${item.name}": ${rule}`, lotOf(added.batches, "_id")),
        );
        run.branches.push({ branchId, quantity, value: taken.totalCost });
    }
    await saveMovements(movements, session);
    await Item.updateOne({ _id: item._id, organizationId }, { $push: { repacks: { $each: [run], $slice: -REPACKS_KEPT } } }, { session });
    return answerOf({ organizationId, item: { ...item, isActive: false }, run, session });
}
