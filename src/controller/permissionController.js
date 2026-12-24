import Permission from "../Schemas/permission.js";
import User from "../Schemas/auth.js";
import {
    resolvePermissions,
    sanitizePermissions,
} from "../utils/permissionDefaults.js";
import mongoose from "mongoose";
import { getResolvedPermissions } from "../middleware/checkPermission.js";
import { fail } from "../utils/controllerHelpers.js";
import { keepHiddenPermissions, visibleCatalog, visiblePermissions } from "../utils/features.js";
import { unusedPermissions } from "../utils/unusedPermissions.js";

const STAFF_ROLES = ["manager", "cashier"];

const validRole = (role) => STAFF_ROLES.includes(role);

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// `{}` (or only empty modules, e.g. `{ sales: {} }`) means "nothing is custom"
const isEmptyOverride = (input) =>
    Object.values(input).every((v) => isPlainObject(v) && Object.keys(v).length === 0);

const invalidRole = (res) =>
    fail(res, 400, "Invalid staff role", { code: "VALIDATION_ERROR", errors: { role: "Invalid staff role" } });

const invalidPermissions = (res, message) =>
    fail(res, 400, message, { code: "VALIDATION_ERROR", errors: { permissions: message } });

const staffNotFound = (res) => fail(res, 404, "Staff member not found", { code: "NOT_FOUND" });

async function getUserInOrganization(id, organizationId) {
    if (!mongoose.isValidObjectId(id)) return null;
    return User.findOne({ _id: id, organizationId, role: { $in: STAFF_ROLES } })
        .select("_id firstName lastName role")
        .lean();
}

/**
 * Replace a permission record with `permissions`, keeping the stored values of
 * hidden features (the screen cannot show or send them). Nothing left to store
 * removes the record. Returns what is now stored.
 */
async function saveRecord(filter, permissions, disabled) {
    const stored = disabled?.length ? (await Permission.findOne(filter).lean())?.permissions : null;
    const next = keepHiddenPermissions(permissions, stored, disabled);
    if (Object.keys(next).length === 0) {
        await Permission.deleteOne(filter);
    } else {
        await Permission.findOneAndUpdate(
            filter,
            { $set: { permissions: next } },
            { upsert: true, returnDocument: "after", runValidators: true }
        );
    }
    return next;
}

// GET /permissions/me — current staff member's resolved permissions
export const getMyPermissions = async (req, res) => {
    try {
        const { role, id: userId, organizationId } = req.user;
        if (!STAFF_ROLES.includes(role)) {
            return res.json({ success: true, data: { permissions: null, catalog: visibleCatalog(req.disabledFeatures) } });
        }
        // Same cached lookup checkPermission uses, so a refetch is mostly free
        const permissions = await getResolvedPermissions({ organizationId, role, userId });
        // Hidden only in this answer: checkPermission and cost visibility keep the full set
        return res.json({ success: true, data: {
            permissions: visiblePermissions(permissions, req.disabledFeatures),
            catalog: visibleCatalog(req.disabledFeatures),
        }});
    } catch (error) {
        console.error("getMyPermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// GET /permissions/roles/:role — resolved permission set for an org role
export const getRolePermissions = async (req, res) => {
    try {
        const { role } = req.params;
        if (!validRole(role)) return invalidRole(res);

        const roleDefault = await Permission.findOne({ organizationId: req.user.organizationId, role, userId: null }).lean();
        return res.json({ success: true, data: {
            role,
            permissions: resolvePermissions(role, roleDefault, null),
            hasCustomDefault: Boolean(roleDefault),
            catalog: visibleCatalog(req.disabledFeatures),
            notUsed: unusedPermissions(req.app, role, req.disabledFeatures),
        }});
    } catch (error) {
        console.error("getRolePermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// PUT /permissions/roles/:role — replaces the org-level role default
export const updateRolePermissions = async (req, res) => {
    try {
        const { role } = req.params;
        if (!validRole(role)) return invalidRole(res);
        if (!req.body?.permissions || typeof req.body.permissions !== "object") {
            return invalidPermissions(res, "permissions is required");
        }

        const sent = sanitizePermissions(req.body.permissions);
        if (Object.keys(sent).length === 0) {
            return invalidPermissions(res, "No valid permissions were provided");
        }
        const filter = { organizationId: req.user.organizationId, role, userId: null };
        const permissions = await saveRecord(filter, sent, req.disabledFeatures);
        return res.json({ success: true, message: `${role} default permissions updated`, data: { role, permissions } });
    } catch (error) {
        console.error("updateRolePermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// GET /permissions/users/:userId — resolved permissions for one staff member
export const getUserPermissions = async (req, res) => {
    try {
        const user = await getUserInOrganization(req.params.userId, req.user.organizationId);
        if (!user) return staffNotFound(res);

        const [roleDefault, userOverride] = await Promise.all([
            Permission.findOne({ organizationId: req.user.organizationId, role: user.role, userId: null }).lean(),
            Permission.findOne({ organizationId: req.user.organizationId, role: user.role, userId: user._id }).lean(),
        ]);
        return res.json({ success: true, data: {
            user,
            permissions: resolvePermissions(user.role, roleDefault, userOverride),
            roleDefault: resolvePermissions(user.role, roleDefault, null),
            overrides: sanitizePermissions(userOverride?.permissions),
            hasCustomPermissions: Boolean(userOverride),
            catalog: visibleCatalog(req.disabledFeatures),
            notUsed: unusedPermissions(req.app, user.role, req.disabledFeatures),
        }});
    } catch (error) {
        console.error("getUserPermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// PUT /permissions/users/:userId — replaces this user's permission override.
// The client sends only the differences from the role default; an empty object
// removes the override so the person follows the shop setting again (values of
// hidden features stay, see saveRecord).
export const updateUserPermissions = async (req, res) => {
    try {
        const user = await getUserInOrganization(req.params.userId, req.user.organizationId);
        if (!user) return staffNotFound(res);
        const input = req.body?.permissions;
        if (!isPlainObject(input)) return invalidPermissions(res, "permissions is required");

        const overrides = sanitizePermissions(input);
        const reset = isEmptyOverride(input);
        if (!reset && Object.keys(overrides).length === 0) {
            return invalidPermissions(res, "No valid permissions were provided");
        }

        const filter = { organizationId: req.user.organizationId, role: user.role, userId: user._id };
        const saved = await saveRecord(filter, overrides, req.disabledFeatures);

        const roleDefault = await Permission.findOne({ organizationId: req.user.organizationId, role: user.role, userId: null }).lean();
        return res.json({ success: true, message: "User permissions updated", data: {
            permissions: resolvePermissions(user.role, roleDefault, { permissions: saved }),
            overrides: saved,
        }});
    } catch (error) {
        console.error("updateUserPermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// DELETE /permissions/users/:userId — restore inheritance from the role default
export const resetUserPermissions = async (req, res) => {
    try {
        const user = await getUserInOrganization(req.params.userId, req.user.organizationId);
        if (!user) return staffNotFound(res);

        await Permission.deleteOne({ organizationId: req.user.organizationId, role: user.role, userId: user._id });
        return res.json({ success: true, message: "User permissions reset to the role default", data: null });
    } catch (error) {
        console.error("resetUserPermissions error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};
