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

// Reads the user and remembers { version, active, checkedFor }. `version` is -1
// when the user no longer exists.
const readSession = async (key, checkedFor) => {
    const user = await User.findById(key).select("tokenVersion isActive").lean();
    const session = {
        version: user ? user.tokenVersion ?? 0 : -1,
        active: Boolean(user) && user.isActive !== false,
        checkedFor,
    };
    userTokenCache.set(key, session);
    return session;
};

const rereads = new Map(); // "user:version" → the read in progress

/**
 * Is this token's version the user's current one? False when the user no longer
 * exists or was deactivated (a removed staff member must lose access at once).
 *
 * A version HIGHER than the remembered one means another instance raised it
 * (a password, branch or on/off change) and the person has a new token, so the
 * user is read once more. `checkedFor` remembers that, so repeating the token
 * costs no further read until the cache entry expires. Only signed tokens get
 * this far.
 */
const isCurrentSession = async (userId, tokenVersion) => {
    const key = String(userId);
    let session = userTokenCache.get(key) ?? await readSession(key, tokenVersion);
    if (tokenVersion > session.version && tokenVersion > session.checkedFor) {
        const readKey = `${key}:${tokenVersion}`;
        if (!rereads.has(readKey)) {
            rereads.set(readKey, readSession(key, tokenVersion).finally(() => rereads.delete(readKey)));
        }
        session = await rereads.get(readKey);
    }
    return session.active && session.version === tokenVersion;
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
        // The session check is for every role. superAdmin is not scoped to a
        // tenant, so the organization checks (suspension, subscription, features)
        // are skipped. Order: session, suspension, subscription. Both results
        // are cached per instance for a short time (see utils/ttlCache.js) so
        // most requests skip these database round trips; when both are cold
        // they are fetched in parallel.
        const isSuperAdmin = req.user.role === "superAdmin";
        if (!mongoose.isValidObjectId(decode.id)) {
            return res.status(401).json({ success: false, message: SESSION_ENDED });
        }
        const [sessionIsCurrent, org] = await Promise.all([
            isCurrentSession(decode.id, decode.tv ?? 0),
            !isSuperAdmin && req.user.organizationId ? loadOrgAccess(req.user.organizationId) : null,
        ]);

        // A password, branch or on/off change raises tokenVersion, which ends
        // every older session. Tokens issued before this check existed carry no tv.
        if (!sessionIsCurrent) {
            return res.status(401).json({ success: false, message: SESSION_ENDED });
        }

        if (!isSuperAdmin) {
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
