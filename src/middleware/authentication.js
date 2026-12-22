import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Organization from "../Schemas/organization.js";
import User from "../Schemas/auth.js";
import { orgStatusCache, userTokenCache } from "../utils/ttlCache.js";
import {
    ORG_ACCESS_FIELDS, expiredBody, subscriptionSummary, suspendedBody,
} from "../utils/subscriptionAccess.js";
import {
    FEATURE_NOT_AVAILABLE, disabledFeatures, featureMessage, routeFeature,
} from "../utils/features.js";

// The raw access fields of the organization (isActive, subscription dates, features),
// cached per instance (TTL, cleared by the Organization write hooks). The
// status is computed from them on every request, so a cached entry never
// keeps a stale "active" past midnight. null = the org no longer exists
// (counts as active, and as "no_date" for the subscription, as before).
// `renewals` is never selected here.
const loadOrgAccess = async (organizationId) => {
    const key = String(organizationId);
    let access = orgStatusCache.get(key);
    if (access === undefined) {
        access = await Organization.findById(organizationId).select(ORG_ACCESS_FIELDS).lean();
        access = access ?? null;
        orgStatusCache.set(key, access);
    }
    return access;
};

// Routes an expired owner (role "admin") may still use: see the plan, their
// own subscription summary, their profile, and change their password.
// Matched on "METHOD /path" without the /api/v1 prefix and without the query.
export const EXPIRED_OWNER_ROUTES = new Set([
    "GET /account/subscription",
    "GET /account/profile",
    "PUT /account/change-password",
]);

const API_PREFIX = "/api/v1";

/** "/api/v1/account/profile/?x=1" → "/account/profile" */
export const routePath = (req) => {
    let path = String(req.originalUrl ?? req.url ?? "").split("?")[0];
    if (path.startsWith(API_PREFIX)) path = path.slice(API_PREFIX.length);
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return path || "/";
};

/**
 * An offline Counter sale made BEFORE access ended may still sync after the
 * org expired (any role). Replays of such a sale (same Idempotency-Key and
 * body) pass too and get the original back. Everything else is blocked.
 */
const isPreExpiryOfflineSale = (req, accessEndsAt) => {
    if (req.method !== "POST" || routePath(req) !== "/sales") return false;
    const body = req.body;
    if (!body || body.offline !== true || !body.soldAt || !accessEndsAt) return false;
    const soldAt = new Date(body.soldAt);
    if (Number.isNaN(soldAt.getTime())) return false;
    return soldAt.getTime() < new Date(accessEndsAt).getTime();
};

// The user's current tokenVersion, or null when the user no longer exists or
// has been deactivated (a removed staff member must lose access at once)
const loadTokenVersion = async (userId) => {
    const key = String(userId);
    let version = userTokenCache.get(key);
    if (version === undefined) {
        const user = await User.findById(userId).select("tokenVersion isActive").lean();
        version = user && user.isActive !== false ? user.tokenVersion ?? 0 : null;
        userTokenCache.set(key, version);
    }
    return version;
};

const SESSION_ENDED = "Your session has ended. Please sign in again.";

export const authentication = async (req, res, next) => {
    try {
        const authHead = req.headers.authorization;
        if (!authHead) {
            return res.status(401).json({ success: false, message: "Authentication token is required" });
        }

        const token = authHead.startsWith("Bearer ") ? authHead.split(" ")[1] : null;
        if (!token) {
            return res.status(401).json({ success: false, message: "Invalid authentication token" });
        }

        let decode;
        try {
            decode = jwt.verify(token, process.env.ACCESS_SECRET);
        } catch (jwtError) {
            // Expired, malformed or wrongly signed token → the client must log in again
            return res.status(401).json({ success: false, message: jwtError.message });
        }
        req.user = {
            id:             decode.id,
            role:           decode.role,
            organizationId: decode.organizationId,
            branchId:       decode.branchId,
        };

        // ── Session and organization checks ────────────────────────────────
        // Skipped for superAdmin, who is not scoped to a tenant (no
        // subscription either). Order: session, suspension, subscription. Both results
        // are cached per instance for a short time (see utils/ttlCache.js) so
        // most requests skip these database round trips; when both are cold
        // they are fetched in parallel.
        if (req.user.role !== "superAdmin") {
            if (!mongoose.isValidObjectId(decode.id)) {
                return res.status(401).json({ success: false, message: SESSION_ENDED });
            }
            const [currentVersion, org] = await Promise.all([
                loadTokenVersion(decode.id),
                req.user.organizationId ? loadOrgAccess(req.user.organizationId) : null,
            ]);

            // A password reset bumps tokenVersion, which ends every older
            // session. Tokens issued before this check existed carry no tv.
            if (currentVersion === null || (decode.tv ?? 0) !== currentVersion) {
                return res.status(401).json({ success: false, message: SESSION_ENDED });
            }

            if (org && org.isActive === false) {
                return res.status(403).json(suspendedBody());
            }

            req.disabledFeatures = disabledFeatures(org);

            // Subscription: computed on every request from the cached fields.
            // Only blocks when SUBSCRIPTION_ENFORCE=true (see subscriptionAccess).
            req.subscription = subscriptionSummary(org);
            if (req.subscription.blocked) {
                const allowed =
                    isPreExpiryOfflineSale(req, req.subscription.accessEndsAt) ||
                    (req.user.role === "admin" && EXPIRED_OWNER_ROUTES.has(`${req.method} ${routePath(req)}`));
                if (!allowed) return res.status(403).json(expiredBody(req.subscription));
            }

            // Features: matched on the declared route pattern, never the URL
            // (Express ignores case and trailing slashes).
            const feature = routeFeature(req.route?.path);
            if (feature && req.disabledFeatures.includes(feature)) {
                return res.status(403).json({
                    success: false, code: FEATURE_NOT_AVAILABLE, message: featureMessage(feature), errors: {},
                });
            }
        }

        next();
    } catch (error) {
        // A database problem is not the user's fault; don't log them out for it
        console.error("authentication error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};
