/**
 * Subscription type and status of an organization (pure, no database).
 *
 * Types:  trial | paid | unlimited. An org without a stored type (made before
 *         this release) is "paid" when it has a paidUntil date, else
 *         "unlimited" (same rule in subscriptionType and typeExpr).
 *
 * Status, always on Karachi calendar days (paidUntil may be stored as the end
 * of the Karachi day or as UTC midnight; karachiDay() gives the right day for
 * both):
 *   unlimited  type is unlimited: never blocked, no dates.
 *   no_date    trial/paid without paidUntil (bad data, not blocked).
 *   expired    today > paidDay + graceDays.
 *   grace      today > paidDay (still full access).
 *   due_soon   paidDay is within DUE_SOON_DAYS days, today included (0..6).
 *   active     otherwise.
 *
 * Access ends at accessEndsAt = local midnight after graceEndsOn.
 *
 * subscriptionStatusExpr() is the same rule as a MongoDB aggregation
 * expression (for list filters and stats); a parity test keeps them equal.
 */
import {
    addDays, businessTimeZone, daysBetween, localDateString, localMidnight, todayLocal,
} from "./period.js";

export const DUE_SOON_DAYS = 7;
export const DEFAULT_GRACE_DAYS = 3;
export const TRIAL_DAYS = 14;
export const MIN_GRACE_DAYS = 2;
export const MAX_GRACE_DAYS = 5;
export const SUBSCRIPTION_TYPES = Object.freeze(["trial", "paid", "unlimited"]);
export const SUBSCRIPTION_STATUSES = Object.freeze(["active", "due_soon", "grace", "expired", "no_date", "unlimited"]);

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The Karachi calendar day ("YYYY-MM-DD") of a Date / ISO string / timestamp.
 * A plain "YYYY-MM-DD" string is returned as is. Anything else → null.
 */
export function karachiDay(v) {
    if (v == null || v === "") return null;
    if (typeof v === "string" && DAY_RE.test(v)) return v;
    if (!(v instanceof Date) && typeof v !== "string" && typeof v !== "number") return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return null;
    return localDateString(d, businessTimeZone());
}

/** Last millisecond of a Karachi day: "2026-12-31" → 2026-12-31T18:59:59.999Z. */
export function endOfKarachiDay(day) {
    return new Date(localMidnight(addDays(day, 1), businessTimeZone()).getTime() - 1);
}

/** Stored type, or the fallback for orgs made before types existed. */
export function subscriptionType(org) {
    const t = org?.subscriptionType;
    if (SUBSCRIPTION_TYPES.includes(t)) return t;
    return paidDayOf(org?.paidUntil) ? "paid" : "unlimited";
}

/** Karachi day of a paidUntil value (Date, or an ISO / YYYY-MM-DD string), else null. */
function paidDayOf(v) {
    if (v instanceof Date || typeof v === "string") return karachiDay(v);
    return null;
}

function graceOf(org) {
    const g = org?.graceDays;
    return typeof g === "number" && Number.isFinite(g) ? g : DEFAULT_GRACE_DAYS;
}

/**
 * Status summary of an org at `now`.
 *   org: { subscriptionType?, paidUntil?, graceDays?, subscriptionStart?, createdAt? }
 *        (null/undefined org, e.g. a user without an org → no_date, type null)
 * Returns {
 *   type,               "trial" | "paid" | "unlimited" | null
 *   status,             one of SUBSCRIPTION_STATUSES
 *   subscriptionStart,  "YYYY-MM-DD" | null   (falls back to createdAt's day)
 *   paidUntil,          "YYYY-MM-DD" | null   (Karachi day of paidUntil)
 *   graceDays,          number
 *   graceEndsOn,        "YYYY-MM-DD" | null   (last day of grace)
 *   accessEndsAt,       Date | null           (serialises to ISO; first instant without access)
 *   daysLeft,           number | null         (paidUntil − today in days; 0 on the day, < 0 after)
 *   graceDaysLeft,      number | null         (grace: days of grace left, today included; expired: 0)
 * }
 * Not included: `blocked` (depends on SUBSCRIPTION_ENFORCE, added by the caller).
 */
export function subscriptionStatus(org, now = new Date()) {
    const graceDays = graceOf(org);
    const base = {
        type: org ? subscriptionType(org) : null,
        status: "no_date",
        subscriptionStart: karachiDay(org?.subscriptionStart) ?? karachiDay(org?.createdAt),
        paidUntil: paidDayOf(org?.paidUntil),
        graceDays,
        graceEndsOn: null,
        accessEndsAt: null,
        daysLeft: null,
        graceDaysLeft: null,
    };
    if (!org) return base;
    if (base.type === "unlimited") return { ...base, status: "unlimited" };

    const paidDay = base.paidUntil;
    if (!paidDay) return base; // trial / paid without a date

    const today = todayLocal(now);
    const graceEndsOn = addDays(paidDay, graceDays);
    const accessEndsAt = localMidnight(addDays(graceEndsOn, 1), businessTimeZone());
    const daysLeft = daysBetween(today, paidDay);
    const out = { ...base, graceEndsOn, accessEndsAt, daysLeft };

    if (today > graceEndsOn) return { ...out, status: "expired", graceDaysLeft: 0 };
    if (today > paidDay) return { ...out, status: "grace", graceDaysLeft: daysBetween(today, graceEndsOn) + 1 };
    if (daysLeft <= DUE_SOON_DAYS - 1) return { ...out, status: "due_soon" };
    return { ...out, status: "active" };
}

/**
 * Date rules for create / plan update (all days "YYYY-MM-DD").
 *   { type, startDay, paidDay, today, isCreate, confirmPastDate }
 * Returns null when fine, else { field: "paidUntil", message, needsConfirm? }.
 *   - unlimited: no date rules (null).
 *   - trial / paid: paidDay is required (the caller fills a trial's default
 *     start + TRIAL_DAYS first) and must be after startDay.
 *   - a past paidDay: refused on create; on update it needs confirmPastDate
 *     (needsConfirm: true), because it can block the org at once.
 */
export function checkSubscriptionDates({
    type, startDay = null, paidDay = null, today = todayLocal(), isCreate = false, confirmPastDate = false,
} = {}) {
    if (type === "unlimited") return null;
    const field = "paidUntil";
    if (!paidDay) return { field, message: "Paid until date is required." };
    if (startDay && paidDay <= startDay) {
        return { field, message: "Paid until date must be after the start date." };
    }
    if (paidDay < today) {
        if (isCreate) return { field, message: "Paid until date can't be in the past." };
        if (!confirmPastDate) {
            return {
                field,
                message: "This date is in the past. The client may lose access straight away. Confirm to save it.",
                needsConfirm: true,
            };
        }
    }
    return null;
}

// ── MongoDB mirrors ────────────────────────────────────────────────────────

/** Aggregation expression for the effective type (same fallback as subscriptionType). */
export function typeExpr() {
    return {
        $cond: [
            { $in: [{ $ifNull: ["$subscriptionType", null] }, [...SUBSCRIPTION_TYPES]] },
            "$subscriptionType",
            { $cond: [{ $eq: [{ $type: "$paidUntil" }, "date"] }, "paid", "unlimited"] },
        ],
    };
}

/**
 * Aggregation expression for the status at `now` (same rule as
 * subscriptionStatus). Usable in $match via { $expr: { $eq: [expr, "grace"] } }
 * or in $group. Days are counted in the business time zone with $dateDiff
 * from today's local midnight to paidUntil.
 */
export function subscriptionStatusExpr(now = new Date()) {
    const timeZone = businessTimeZone();
    const todayStart = localMidnight(todayLocal(now), timeZone);
    const grace = { $cond: [{ $isNumber: "$graceDays" }, "$graceDays", DEFAULT_GRACE_DAYS] };
    return {
        $let: {
            vars: { type: typeExpr() },
            in: {
                $switch: {
                    branches: [
                        { case: { $eq: ["$$type", "unlimited"] }, then: "unlimited" },
                        { case: { $ne: [{ $type: "$paidUntil" }, "date"] }, then: "no_date" },
                    ],
                    default: {
                        $let: {
                            vars: {
                                daysLeft: {
                                    $dateDiff: {
                                        startDate: todayStart, endDate: "$paidUntil", unit: "day", timezone: timeZone,
                                    },
                                },
                            },
                            in: {
                                $switch: {
                                    branches: [
                                        { case: { $lt: ["$$daysLeft", { $multiply: [-1, grace] }] }, then: "expired" },
                                        { case: { $lt: ["$$daysLeft", 0] }, then: "grace" },
                                        { case: { $lte: ["$$daysLeft", DUE_SOON_DAYS - 1] }, then: "due_soon" },
                                    ],
                                    default: "active",
                                },
                            },
                        },
                    },
                },
            },
        },
    };
}
