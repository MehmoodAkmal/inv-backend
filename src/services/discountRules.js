import { AppError, round2 } from "../utils/transaction.js";
import { lineAmount } from "../utils/quantity.js";
import { lowestPriceAtCost } from "./saleLines.js";

/**
 * Discount and below-cost rules for a sale (plans/qa-phase1-fixes.md, A2).
 *
 * Limits are stored on the Organization (optional, no schema default, so old
 * shops need no backfill); the defaults live here.
 * The owner ("admin") has no percent limit and may sell below cost, except an
 * open-price product: online nobody sells that below cost. Nobody may discount
 * above 100% (above the subtotal) or complete a free sale.
 * Offline sales are NEVER refused for these rules: they are accepted and get
 * the review reasons "discount_high" / "below_cost".
 */
export const DEFAULT_DISCOUNT_LIMIT_MANAGER = 10;
export const DEFAULT_DISCOUNT_LIMIT_CASHIER = 5;

const paisa = (n) => Math.round((Number(n) || 0) * 100);

/** Percent limit for a role (null = no limit, the owner). */
export function discountLimitFor(role, org) {
    if (role === "admin") return null;
    const own = role === "manager" ? org?.discountLimitManager : org?.discountLimitCashier;
    if (typeof own === "number" && Number.isFinite(own)) return own;
    return role === "manager" ? DEFAULT_DISCOUNT_LIMIT_MANAGER : DEFAULT_DISCOUNT_LIMIT_CASHIER;
}

/** True when the discount is a bigger share of the subtotal than `limit` percent (compared in paisa). */
export function overLimit(subtotal, discount, limit) {
    const d = paisa(discount);
    if (d <= 0) return false;
    return d * 100 > limit * paisa(subtotal) + 1e-6;
}

/**
 * Discount checks that need only the totals (run before any stock is taken).
 * Returns the review reasons that apply to an offline sale ([] otherwise).
 * `org` may be null when `role` is the owner.
 */
export function assertDiscountRules({ role, org, subtotal, discount, totalAmount, offline }) {
    const reasons = [];

    // Free sale. Offline it already happened at the counter: keep it, flag it.
    if (totalAmount <= 0) {
        if (!offline) {
            throw new AppError(400, "A sale cannot be free. Reduce the discount.",
                { code: "BUSINESS_RULE", field: "discount" });
        }
        if (role !== "admin") reasons.push("discount_high");
    }

    const limit = discountLimitFor(role, org);
    if (limit !== null && overLimit(subtotal, discount, limit)) {
        if (!offline) {
            throw new AppError(403, `Your discount limit is ${limit}%. Ask the owner.`,
                { code: "DISCOUNT_LIMIT", field: "discount", details: { limit } });
        }
        if (!reasons.includes("discount_high")) reasons.push("discount_high");
    }
    return reasons;
}

/**
 * What one line must at least bring in: its FIFO cost. For a daily product
 * (plans/daily-rates.md section 4) the smaller of that and the line at the
 * owner's rate, so staff may sell it at a loss the owner chose, but no lower.
 * A price of 0 is a rate nobody set yet, so there the full cost counts.
 */
export const lineFloor = ({ item, cost, rateAmount }) => (
    item.dailyRate === true && item.sellingPrice > 0 ? Math.min(cost, rateAmount) : cost
);

/**
 * Below-cost check (needs the FIFO cost, so it runs after stock is taken).
 * `totalCost` is the sum of lineFloor, not always the real cost.
 * Returns true when an OFFLINE non-owner sale should be flagged "below_cost".
 */
export function assertNotBelowCost({ role, totalAmount, totalCost, offline }) {
    if (role === "admin") return false;
    if (paisa(totalAmount) >= paisa(round2(totalCost))) return false;
    if (!offline) {
        throw new AppError(403, "This sale is below cost. Ask the owner.",
            { code: "BELOW_COST", field: "discount" });
    }
    return true;
}

// ── Open-price products (plans/open-price.md section 4) ────────────────────
// The seller agrees the price, so each open line has its own floor before the
// discount, and the whole sale must reach the sum of the floors after it. For
// the owner only the cost of the open lines counts, not their lowest price. No
// answer to staff names the cost: only the lowest price, which they may see.

/** What an open line sold at its lowest price brings in (0 = no lowest price). */
export const lineAtLowest = ({ item, quantity }) => lineAmount(quantity, item.minPrice ?? 0);

/** What a line must bring in: for an open one the higher of its cost and its lowest price, else lineFloor (`floor`). */
export const lineLowest = ({ item, quantity, cost, floor }) => (
    item.openPrice === true ? Math.max(cost, lineAtLowest({ item, quantity })) : floor
);

const priceField = (index) => `items.${index}.sellingPrice`;

/** Online nobody, not even the owner, sells an open product without a price. */
export function assertPriceGiven({ item, index, price }) {
    if (round2(price) > 0) return;
    throw new AppError(400, `Write the price of "${item.name}".`, {
        code: "PRICE_REQUIRED", field: priceField(index), details: { itemId: String(item._id), itemName: item.name },
    });
}

/**
 * One open line, before the discount. Online it refuses everyone below cost, and
 * staff below the lowest price too, which is named first. The owner has no lowest
 * price and is told what the goods cost per unit or pack (`line` and `allocations` are
 * for that). Offline it returns what to flag, for everyone: { priceLow, belowCost }.
 */
export function checkOpenLine({ role, item, index, quantity, price, lineTotal, cost, line, allocations, offline }) {
    const noPrice = round2(price) <= 0;
    const isOwner = role === "admin";
    const belowLowest = !isOwner && paisa(lineTotal) < paisa(lineAtLowest({ item, quantity }));
    const belowCost = paisa(lineTotal) < paisa(cost);
    if (offline) return { priceLow: noPrice || belowLowest, belowCost };
    if (!belowLowest && !belowCost) return { priceLow: false, belowCost: false };

    if (isOwner) {
        const enough = lowestPriceAtCost({ line, quantity, cost, allocations });
        throw new AppError(403, `"${item.name}" can't be sold below its cost. Write ${enough} or more.`, {
            code: "PRICE_TOO_LOW", field: priceField(index),
            details: { itemId: String(item._id), itemName: item.name, belowCost: true, lowestPrice: enough },
        });
    }
    const lowestPrice = round2(item.minPrice);
    throw new AppError(403, belowLowest
        ? `"${item.name}" can't be sold below ${lowestPrice}.`
        : `The price of "${item.name}" is too low. Ask for more, or ask the owner.`, {
        code: "PRICE_TOO_LOW", field: priceField(index),
        details: { itemId: String(item._id), itemName: item.name, ...(belowLowest ? { lowestPrice } : {}) },
    });
}

/**
 * The whole sale after the discount, for a cart with an open line; it takes the
 * place of assertNotBelowCost. `totalLowest` is the sum of lineLowest,
 * `totalCost` the sum of lineFloor. When the lines were already too low before
 * the discount, a product of another type is below its cost: BELOW_COST, as in
 * any other cart. Offline it returns what to flag: { priceLow, belowCost };
 * `flagged` = a line already is.
 * The owner: the sale must bring in `openCost`, the cost of the open lines alone,
 * so the discount comes out of the other products first.
 */
export function assertNotBelowLowest({ role, subtotal, totalAmount, totalCost, totalLowest, openCost, flagged, offline }) {
    if (role === "admin") {
        const belowCost = paisa(totalAmount) < paisa(round2(openCost));
        if (belowCost && !offline) {
            const maxDiscount = round2(subtotal - openCost);
            throw new AppError(403, `This discount takes the sale below cost. The most you can give is ${maxDiscount}.`,
                { code: "PRICE_TOO_LOW", field: "discount", details: { belowCost: true, maxDiscount } });
        }
        return { priceLow: false, belowCost };
    }
    const lowest = paisa(round2(totalLowest));
    const cost = paisa(round2(totalCost));
    const total = paisa(totalAmount);
    const byDiscount = paisa(subtotal) >= lowest;
    if (total >= lowest) return { priceLow: false, belowCost: false };
    if (!offline) {
        if (!byDiscount) return { priceLow: false, belowCost: assertNotBelowCost({ role, totalAmount, totalCost: totalLowest, offline }) };
        throw new AppError(403, "This discount is too big for these products. Reduce it, or ask the owner.",
            { code: "PRICE_TOO_LOW", field: "discount" });
    }
    return {
        priceLow: byDiscount && lowest > cost,
        belowCost: total < cost || (!byDiscount && !flagged),
    };
}
