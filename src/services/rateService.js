import Item from "../Schemas/item.js";
import RateSheet from "../Schemas/rateSheet.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { todayLocal } from "../utils/period.js";

/**
 * Daily rates (plans/daily-rates.md). The rate of a daily product is its
 * sellingPrice; rateDay is the Pakistan day it was last set or kept, and every
 * change is one RateSheet. All three change in one transaction.
 */

/** A rate set this shortly before a sale may not have reached that Counter yet. */
export const RATE_GRACE_MS = 5 * 60 * 1000;

const RATES_CHANGED_MESSAGE = "Some rates were changed a moment ago. Check them and save again.";
const OWNER_ONLY_MESSAGE = "Only the owner can change the rate of this product";
const ABOVE_ZERO_MESSAGE = "The rate must be more than 0";

export const samePrice = (a, b) => round2(a) === round2(b);

/** `price` as a rate: 2 decimals and above 0, else 400 on `field`. */
export function toRate(price, field = "sellingPrice") {
    const rate = round2(price);
    if (rate <= 0) throw new AppError(400, ABOVE_ZERO_MESSAGE, { code: "BUSINESS_RULE", field });
    return rate;
}

/**
 * The new rate when `price` changes the one of a daily product, or undefined
 * when no price or the same price was sent. Only the owner may change it.
 */
export function changedRate({ role, item, price, field = "sellingPrice" }) {
    if (price === undefined || samePrice(price, item.sellingPrice)) return undefined;
    if (role !== "admin") throw new AppError(403, OWNER_ONLY_MESSAGE, { code: "BUSINESS_RULE", field });
    return toRate(price, field);
}

/**
 * Write the history of rates that were set or kept: the only place that does.
 * The caller saves the products in the same transaction. `lines` are
 * { item, rate }, with `item` as it was before (no sellingPrice = a new product).
 */
export async function recordRates(session, { organizationId, userId, day, lines }) {
    if (!lines.length) return;
    await RateSheet.create([{
        organizationId, day, createdBy: userId,
        lines: lines.map(({ item, rate }) => ({
            itemId: item._id, itemName: item.name, rate,
            previousRate: item.sellingPrice === undefined ? null : round2(item.sellingPrice),
        })),
    }], { session });
}

/** GET /rates: the shop's active daily products, by name. */
export async function listRates({ organizationId }) {
    const day = todayLocal();
    // dailyRate: true as it is, or the partial index is not used
    const items = await Item.find({ organizationId, isActive: true, dailyRate: true })
        .select("name unit costPrice sellingPrice rateDay").sort({ name: 1 }).lean();
    return {
        day,
        notSet: items.filter((i) => i.rateDay !== day).length,
        items: items.map((i) => ({
            id: String(i._id), name: i.name, unit: i.unit, costPrice: i.costPrice,
            rate: round2(i.sellingPrice), rateDay: i.rateDay ?? null,
        })),
    };
}

/**
 * PUT /rates. Every line has the rate the owner saw (lastRate): when a product
 * has another rate by now, nothing is saved (409). A line that is already saved
 * is left out, so a repeated request changes nothing.
 * Two saves at once write the same products, so the database runs the later one
 * again; it then reads the first one's rates.
 */
export async function saveRates({ organizationId, userId, rates }) {
    return runInTransaction(async (session) => {
        const day = todayLocal();
        const items = new Map((await Item.find({
            _id: { $in: rates.map((r) => r.itemId) }, organizationId, isActive: true, dailyRate: true,
        }).select("name sellingPrice rateDay").session(session).lean()).map((i) => [String(i._id), i]));

        const changed = rates.flatMap(({ itemId, rate, lastRate }) => {
            const now = items.get(itemId)?.sellingPrice;
            if (now !== undefined && (samePrice(now, lastRate) || samePrice(now, rate))) return [];
            return [{ itemId, rate: now === undefined ? null : round2(now) }];
        });
        if (changed.length) throw new AppError(409, RATES_CHANGED_MESSAGE, { code: "RATES_CHANGED", details: { changed } });

        const lines = rates.map(({ itemId, rate }) => ({ item: items.get(itemId), rate }))
            .filter(({ item, rate }) => item.rateDay !== day || !samePrice(item.sellingPrice, rate));
        if (lines.length) {
            await Item.bulkWrite(lines.map(({ item, rate }) => ({
                updateOne: { filter: { _id: item._id, organizationId }, update: { $set: { sellingPrice: rate, rateDay: day } } },
            })), { session });
            await recordRates(session, { organizationId, userId, day, lines });
        }
        return {
            day, saved: lines.length,
            changed: lines.filter(({ item, rate }) => !samePrice(item.sellingPrice, rate)).length,
        };
    });
}

/** GET /rates/history, newest first. With itemId only that product's line of each save. */
export async function rateHistory({ organizationId, itemId = null, before = null, limit }) {
    const sheets = await RateSheet.find({
        organizationId,
        ...(before ? { createdAt: { $lt: before } } : {}),
        ...(itemId ? { "lines.itemId": itemId } : {}),
    }).sort({ createdAt: -1 }).limit(limit + 1).populate("createdBy", "firstName lastName").lean();
    return {
        rows: sheets.slice(0, limit).map((s) => ({
            id: String(s._id), day: s.day, createdAt: s.createdAt,
            by: s.createdBy ? { firstName: s.createdBy.firstName, lastName: s.createdBy.lastName } : null,
            lines: s.lines.filter((l) => !itemId || String(l.itemId) === itemId).map((l) => ({
                itemId: String(l.itemId), name: l.itemName, rate: l.rate, previousRate: l.previousRate ?? null,
            })),
        })),
        hasMore: sheets.length > limit,
    };
}

/**
 * The older rates that were right for a sale made at `soldAt`: Map of item id →
 * rates. Per product: the rate before its first save since soldAt − 5 minutes,
 * and every rate set from then until soldAt. A product without a save since then
 * is not in the map: only its current rate is right.
 */
export async function ratesInForce({ organizationId, itemIds, soldAt, session }) {
    const sheets = await RateSheet.find({
        organizationId,
        createdAt: { $gte: new Date(soldAt.getTime() - RATE_GRACE_MS) },
        "lines.itemId": { $in: itemIds },
    }).select("createdAt lines.itemId lines.rate lines.previousRate").sort({ createdAt: 1 }).session(session).lean();

    const wanted = new Set(itemIds.map(String));
    const valid = new Map();
    for (const { createdAt, lines } of sheets) {
        for (const { itemId, rate, previousRate } of lines) {
            const id = String(itemId);
            if (!wanted.has(id)) continue;
            if (!valid.has(id)) valid.set(id, previousRate == null ? [] : [previousRate]);
            if (createdAt <= soldAt) valid.get(id).push(rate);
        }
    }
    return valid;
}
