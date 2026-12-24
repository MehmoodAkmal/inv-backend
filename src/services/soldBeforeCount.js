import StockCount from "../Schemas/stockCount.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import { round2 } from "../utils/transaction.js";
import { roundQty } from "../utils/quantity.js";
import { applyAdjustmentStock } from "./adjustmentService.js";

/**
 * An offline sale that arrives after a stock count was approved, but was made
 * before the count. The goods were already gone when they were counted, so
 * the sale takes them off a second time. The sale is kept and flagged
 * sold_before_count; the owner decides whether that stock is put back.
 */
export const SOLD_BEFORE_COUNT = "sold_before_count";

/**
 * Which of these items were counted after `soldAt` in an approved count of
 * the branch: Map itemId -> countedAt (the latest). One query. Counts approved
 * before count times existed have no countedAt and never match.
 */
export async function countedAfter({ organizationId, branchId, itemIds, soldAt, session }) {
    const counts = await StockCount.find({
        organizationId, branchId, status: "approved",
        approvedAt: { $gt: soldAt }, // follows from the line below; keeps the search short
        lines: { $elemMatch: { itemId: { $in: itemIds }, countedAt: { $gt: soldAt } } },
    }).select("lines.itemId lines.countedAt").session(session).lean();

    const wanted = new Set(itemIds.map(String));
    const latest = new Map();
    for (const { itemId, countedAt } of counts.flatMap((c) => c.lines)) {
        const key = String(itemId);
        if (!countedAt || countedAt <= soldAt || !wanted.has(key)) continue;
        if (!latest.has(key) || latest.get(key) < countedAt) latest.set(key, countedAt);
    }
    return latest;
}

/** What the sale really took from stock (never the short part), oldest lot first, for one item. */
const lotsTaken = (saleItems, itemId) => saleItems
    .filter((l) => String(l.itemId) === String(itemId))
    .flatMap((l) => l.batchAllocations ?? [])
    .map((a) => ({ quantity: a.quantity, costPrice: a.costPrice }));

/** Sale.countedItems: [{ itemId, itemName, quantity, countedAt }], one per item, only what was taken. */
export function countedItemsOf(saleItems, countedAt) {
    return [...countedAt].map(([itemId, at]) => ({
        itemId,
        itemName: saleItems.find((l) => String(l.itemId) === itemId).itemName,
        quantity: roundQty(lotsTaken(saleItems, itemId).reduce((s, l) => s + l.quantity, 0)),
        countedAt: at,
    })).filter((i) => i.quantity > 0);
}

/**
 * What can still be put back for waiting sales: Map saleId -> countedItems.
 * An item counted again in a count approved after the sale arrived is left
 * out: that count already set the stock right, a put-back would add goods
 * that do not exist. One query for all the sales.
 */
export async function stillToPutBack(sales, session = null) {
    const open = sales.filter((s) => s.countedItems?.length);
    const counts = open.length
        ? await StockCount.find({
            organizationId: open[0].organizationId,
            branchId: { $in: [...new Set(open.map((s) => String(s.branchId?._id ?? s.branchId)))] },
            status: "approved",
            approvedAt: { $gt: new Date(Math.min(...open.map((s) => s.syncedAt.getTime()))) },
            "lines.itemId": { $in: open.flatMap((s) => s.countedItems.map((i) => i.itemId)) },
        }).select("branchId approvedAt lines.itemId lines.countedAt").session(session).lean()
        : [];
    const recounted = (sale, item) => counts.some((c) =>
        String(c.branchId) === String(sale.branchId?._id ?? sale.branchId)
        && c.approvedAt > sale.syncedAt
        && c.lines.some((l) => l.countedAt && String(l.itemId) === String(item.itemId)));
    return new Map(sales.map((s) => [
        String(s._id), (s.countedItems ?? []).filter((i) => !recounted(s, i)),
    ]));
}

/**
 * Put the stock of `items` (countedItems) back, inside the caller's
 * transaction: one count_correction adjustment per item, at the cost lots the
 * sale used, posted to the ledger like any adjustment (Dr Inventory / Cr Stock
 * differences). The sale and its cost of goods stay as they are. Works for a
 * branch closed since: the stock was taken from there.
 */
export async function putStockBack({ sale, items, userId, session }) {
    const at = new Date();
    for (const { itemId, itemName, quantity } of items) {
        const lots = lotsTaken(sale.items, itemId);
        const unitCost = round2(lots.reduce((s, l) => s + l.quantity * l.costPrice, 0) / quantity);
        const [adj] = await StockAdjustment.create([{
            organizationId: sale.organizationId,
            branchId: sale.branchId,
            itemId, itemName,
            quantityChange: quantity,
            reason: "count_correction",
            note: `Put back: offline sale ${sale._id.toString().slice(-6).toUpperCase()} was made before the stock count`,
            status: "applied",
            unitCost,
            value: round2(quantity * unitCost),
            createdBy: userId,
            approvedBy: userId,
            approvedAt: at,
        }], { session });
        await applyAdjustmentStock(adj, { _id: itemId, name: itemName }, userId, session, { lots });
        await adj.save({ session });
    }
}
