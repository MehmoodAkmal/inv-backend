/**
 * Subscription access rules shared by the auth middleware, login and the
 * Super Admin pages. The status itself comes from utils/subscription.js.
 *
 * Kill switch: SUBSCRIPTION_ENFORCE is read on every call. Unless it is
 * exactly "true", statuses are still computed and returned, but nothing is
 * blocked (blocked: false). Unsetting it is the rollback.
 */
import { subscriptionStatus } from "./subscription.js";

export const SUBSCRIPTION_EXPIRED = "SUBSCRIPTION_EXPIRED";
export const ORG_SUSPENDED = "ORG_SUSPENDED";

// Kept word for word from the old middleware (the frontend shows it)
export const ORG_SUSPENDED_MESSAGE = "Your organization has been suspended. Please contact support.";
export const SUBSCRIPTION_EXPIRED_MESSAGE = "Your Smart Counter POS plan has ended. Please renew to continue.";

// Fields the middleware caches and login needs. NEVER add `renewals` here.
export const ORG_ACCESS_FIELDS = "isActive subscriptionType paidUntil graceDays subscriptionStart createdAt enabledFeatures";

export const subscriptionEnforced = () => process.env.SUBSCRIPTION_ENFORCE === "true";

/** subscriptionStatus(org, now) plus `blocked` (expired AND enforcing). */
export function subscriptionSummary(org, now = new Date()) {
    const s = subscriptionStatus(org, now);
    return { ...s, blocked: subscriptionEnforced() && s.status === "expired" };
}

/** Body of the 403 for an expired org (top-level keys, like DAY_CLOSED). */
export function expiredBody(summary) {
    return {
        success: false,
        code: SUBSCRIPTION_EXPIRED,
        message: SUBSCRIPTION_EXPIRED_MESSAGE,
        type: summary.type,
        paidUntil: summary.paidUntil,
        graceEndsOn: summary.graceEndsOn,
    };
}

export const suspendedBody = () => ({
    success: false,
    code: ORG_SUSPENDED,
    message: ORG_SUSPENDED_MESSAGE,
});
