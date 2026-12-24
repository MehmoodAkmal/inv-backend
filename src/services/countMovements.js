import StockMovement from "../Schemas/stockMovement.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import Sale from "../Schemas/sale.js";
import Stock from "../Schemas/stock.js";
import { roundQty } from "../utils/quantity.js";

/** An offline sale this close to the count is marked: its time comes from the device clock. */
export const OFFLINE_CLOCK_MS = 5 * 60 * 1000;

export const isCounted = (line) => line.countedQuantity !== null && line.countedQuantity !== undefined;

/** One query for a whole count, on the index organizationId, branchId, itemId, createdAt. */
export const movementsSince = ({ organizationId, branchId, itemIds, since }) => ({
    organizationId, branchId, itemId: { $in: itemIds }, createdAt: { $gte: since },
});

/**
 * Goods that moved in a branch since `since`: Map itemId -> [{ at, change, offline }].
 *  - change: newQuantity - previousQuantity (a sale is negative).
 *  - at: when it really happened. That is the movement's createdAt (for an
 *    offline sale the time of sale), but a sale from a closed month is
 *    recorded at sync time and keeps its real time in Sale.soldAtOriginal.
 *    That sync time is after the time of sale, so searching on createdAt
 *    finds it too.
 *  - count_correction adjustments are left out: they correct the books, no
 *    goods moved. With them, two overlapping counts, or a stock put-back
 *    during an open count, would be applied twice.
 *  - a purchase_reversal corrects the entry of a stock in, no goods moved: it
 *    is taken off that stock in, at the time of the stock in. When the stock in
 *    is not in this window it was before every line was counted, so the stock
 *    now is already right and the undo is left out. No extra query is needed.
 */
async function goodsMoved({ session, ...where }) {
    const rows = await StockMovement.find(movementsSince(where))
        .select("itemId type previousQuantity newQuantity refId createdAt").session(session).lean();

    // By _id, and only when the window holds such movements.
    const refs = (type) => [...new Set(rows.filter((m) => m.type === type && m.refId).map((m) => String(m.refId)))];
    const saleIds = refs("sale");
    const offlineSales = saleIds.length
        ? await Sale.find({ _id: { $in: saleIds }, organizationId: where.organizationId, offline: true })
            .select("soldAtOriginal").session(session).lean()
        : [];
    const adjustmentIds = refs("adjustment");
    const corrections = adjustmentIds.length
        ? await StockAdjustment.find({ _id: { $in: adjustmentIds }, organizationId: where.organizationId, reason: "count_correction" })
            .select("_id").session(session).lean()
        : [];
    const offlineById = new Map(offlineSales.map((s) => [String(s._id), s]));
    const correctionIds = new Set(corrections.map((a) => String(a._id)));

    const undone = new Map(); // lot id -> quantity taken back
    for (const m of rows) {
        if (m.type === "purchase_reversal") undone.set(String(m.refId), (undone.get(String(m.refId)) ?? 0) + m.previousQuantity - m.newQuantity);
    }

    const byItem = new Map();
    for (const m of rows) {
        const ref = String(m.refId);
        if (m.type === "purchase_reversal") continue;
        if (m.type === "adjustment" && correctionIds.has(ref)) continue;
        const change = roundQty(m.newQuantity - m.previousQuantity - (m.type === "purchase" ? undone.get(ref) ?? 0 : 0));
        if (m.type === "purchase" && change === 0) continue; // undone completely
        const sale = m.type === "sale" ? offlineById.get(ref) : null;
        const key = String(m.itemId);
        if (!byItem.has(key)) byItem.set(key, []);
        byItem.get(key).push({
            at: (sale?.soldAtOriginal ?? m.createdAt).getTime(),
            change,
            offline: Boolean(sale),
        });
    }
    return byItem;
}

/**
 * Work out every line of a count against the stock now. Used at Submit and
 * again at Approve, so a sale that arrives in between is handled the same way:
 *
 *   expected = stock now - what moved after the line was counted
 *
 * and correcting stock by (counted - expected) gives "counted + what moved
 * after counting", whatever happened before the count.
 *
 * A counted line without a time (an old app sends none) counts as counted at
 * `defaultCountedAt`. Changes the lines, saves nothing.
 * Returns Map itemId -> stock now.
 */
export async function workOutLines(count, { defaultCountedAt, session }) {
    const { organizationId, branchId, lines } = count;
    const stocks = await Stock.find({ organizationId, branchId, itemId: { $in: lines.map((l) => l.itemId) } })
        .select("itemId quantity").session(session).lean();
    const stockNow = new Map(stocks.map((s) => [String(s.itemId), roundQty(s.quantity)]));

    const counted = lines.filter(isCounted);
    for (const line of counted) {
        if (line.countedAt) continue;
        line.countedAt = defaultCountedAt;
        line.firstCountedAt = defaultCountedAt;
    }
    const windowStart = (l) => Math.min((l.firstCountedAt ?? l.countedAt).getTime(), l.countedAt.getTime() - OFFLINE_CLOCK_MS);
    const moved = counted.length
        ? await goodsMoved({
            organizationId, branchId, itemIds: counted.map((l) => l.itemId), session,
            since: new Date(counted.reduce((min, l) => Math.min(min, windowStart(l)), Infinity)),
        })
        : new Map();

    for (const line of lines) {
        const now = stockNow.get(String(line.itemId)) ?? 0;
        if (!isCounted(line)) {
            line.expectedQuantity = now;
            line.difference = null;
            continue;
        }
        const last = line.countedAt.getTime();
        const first = (line.firstCountedAt ?? line.countedAt).getTime();
        const moves = moved.get(String(line.itemId)) ?? [];
        line.movedAfterCount = roundQty(moves.reduce((s, m) => s + (m.at > last ? m.change : 0), 0));
        line.expectedQuantity = roundQty(now - line.movedAfterCount);
        line.difference = roundQty(line.countedQuantity - line.expectedQuantity);
        line.countAgain = moves.some((m) => (m.at > first && m.at <= last)
            || (m.offline && Math.abs(m.at - last) <= OFFLINE_CLOCK_MS));
    }
    return stockNow;
}
