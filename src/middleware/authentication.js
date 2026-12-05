import jwt from "jsonwebtoken";
import Organization from "../Schemas/organization.js";
import { orgStatusCache } from "../utils/ttlCache.js";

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

        // ── Organization suspension check ──────────────────────────────────
        // Skipped for superAdmin, who is not scoped to a tenant. The result is
        // cached per instance for a short time (see utils/ttlCache.js) so most
        // requests skip this database round trip.
        if (req.user.role !== "superAdmin" && req.user.organizationId) {
            const key = String(req.user.organizationId);
            let isActive = orgStatusCache.get(key);
            if (isActive === undefined) {
                const org = await Organization.findById(req.user.organizationId)
                    .select("isActive")
                    .lean();
                // A missing org is treated as active, as before
                isActive = org ? org.isActive !== false : true;
                orgStatusCache.set(key, isActive);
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
