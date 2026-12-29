import { AppError, round2 } from "../utils/transaction.js";

/**
 * Discount and below-cost rules for a sale (plans/qa-phase1-fixes.md, A2).
 *
 * Limits are stored on the Organization (optional, no schema default, so old
 * shops need no backfill); the defaults live here.
 * The owner ("admin") has no percent limit and may sell below cost. Nobody
 * may discount above 100% (above the subtotal) or complete a free sale.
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
