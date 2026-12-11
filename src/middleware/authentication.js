import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Organization from "../Schemas/organization.js";
import User from "../Schemas/auth.js";
import { orgStatusCache, userTokenCache } from "../utils/ttlCache.js";

// Whether the organization is active (a missing org counts as active, as before)
const loadOrgActive = async (organizationId) => {
    const key = String(organizationId);
    let isActive = orgStatusCache.get(key);
    if (isActive === undefined) {
        const org = await Organization.findById(organizationId).select("isActive").lean();
        isActive = org ? org.isActive !== false : true;
        orgStatusCache.set(key, isActive);
    }
    return isActive;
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
        // Skipped for superAdmin, who is not scoped to a tenant. Both results
        // are cached per instance for a short time (see utils/ttlCache.js) so
        // most requests skip these database round trips; when both are cold
        // they are fetched in parallel.
        if (req.user.role !== "superAdmin") {
            if (!mongoose.isValidObjectId(decode.id)) {
                return res.status(401).json({ success: false, message: SESSION_ENDED });
            }
            const [currentVersion, isActive] = await Promise.all([
                loadTokenVersion(decode.id),
                req.user.organizationId ? loadOrgActive(req.user.organizationId) : true,
            ]);

            // A password reset bumps tokenVersion, which ends every older
            // session. Tokens issued before this check existed carry no tv.
            if (currentVersion === null || (decode.tv ?? 0) !== currentVersion) {
                return res.status(401).json({ success: false, message: SESSION_ENDED });
            }

            if (!isActive) {
                return res.status(403).json({
                    success: false,
                    message: "Your organization has been suspended. Please contact support.",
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
