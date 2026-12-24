import User from "../Schemas/auth.js";
import Branch from "../Schemas/branch.js";
import Employee from "../Schemas/employee.js";
import Permission from "../Schemas/permission.js";
import { createStaffSchema, updateStaffSchema } from "../validation/auth.js";
import { validateInput } from "../utils/validation.js";
import { assertId, fail, failValidation } from "../utils/controllerHelpers.js";
import { AppError, sendError } from "../utils/transaction.js";
import { giveTemporaryPassword } from "../services/passwordResetService.js";

// Safe fields to return — never expose password
const SAFE_FIELDS = "firstName lastName email role isActive branchId organizationId createdAt updatedAt";

// Staff roles that an admin is allowed to manage
const STAFF_ROLES = ["manager", "cashier"];

// Human-readable designation for each role
const ROLE_DESIGNATION = {
    manager: "Branch Manager",
    cashier: "Cashier (Point of Sale)",
};

// POST /staff — admin only
export const createStaff = async (req, res) => {
    try {
        const { error, value } = validateInput(createStaffSchema, req.body);
        if (error) return failValidation(res, error);

        const { firstName, lastName, email, password, role, branchId } = value;
        const organizationId = req.user.organizationId; // always from token, never body

        // Verify the branch exists, belongs to this org, and is active
        const branch = await Branch.findOne({
            _id: branchId,
            organizationId,
            isActive: true,
        });
        if (!branch) {
            const message = "Invalid branch";
            return fail(res, 400, message, { code: "BUSINESS_RULE", errors: { branchId: message } });
        }

        // Case-insensitive duplicate check — email is stored lowercase by the schema
        const existingUser = await User.findOne({ email: email.toLowerCase() });
        if (existingUser) {
            const message = "Email already exists";
            return fail(res, 409, message, { code: "DUPLICATE", errors: { email: message } });
        }

        // Create user — plain password, pre-save hook hashes it
        const newUser = await User.create({
            firstName,
            lastName,
            email,
            password,
            role,
            branchId,
            organizationId,
        });

        // ── Auto-create a linked Employee record ──────────────────────────
        // Salary defaults to 0; admin should edit it in the Employees page.
        // This runs after User.create so a failure here doesn't block the user.
        try {
            await Employee.create({
                organizationId,
                branchId,
                userId:        newUser._id,
                name:          `${firstName} ${lastName}`.trim(),
                designation:   ROLE_DESIGNATION[role] || role,
                monthlySalary: 0,
                phone:         null,
            });
        } catch (empErr) {
            // Log but do not fail — admin can add employee manually if needed
            console.error("createStaff: auto-create employee failed:", empErr.message);
        }

        return res.status(201).json({
            success: true,
            message: "Staff member created successfully",
            data: {
                id: newUser._id,
                firstName: newUser.firstName,
                lastName: newUser.lastName,
                email: newUser.email,
                role: newUser.role,
                isActive: newUser.isActive,
                branchId: newUser.branchId,
                organizationId: newUser.organizationId,
            },
        });
    } catch (error) {
        console.error("createStaff error:", error);
        return res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
        });
    }
};

// GET /staff — admin only
export const getStaff = async (req, res) => {
    try {
        const organizationId = req.user.organizationId;

        // Base filter — always scoped to this org, always limited to staff roles
        const filter = {
            organizationId,
            role: { $in: STAFF_ROLES },
        };

        // Optional branch filter — AND-ed with organizationId, never replaces it
        if (req.query.branchId) {
            filter.branchId = req.query.branchId;
        }

        const [staff, overrides] = await Promise.all([
            User.find(filter)
                .select(SAFE_FIELDS)
                .populate("branchId", "name")
                .sort({ createdAt: -1 }),
            Permission.find({ organizationId, userId: { $ne: null } }).select("userId role").lean(),
        ]);

        // An override is keyed by (org, role, user), so one left under another
        // role is ignored by permission resolution and is not "custom" here.
        const custom = new Set(overrides.map((o) => `${o.role}:${o.userId}`));

        return res.status(200).json({
            success: true,
            message: "Staff fetched successfully",
            data: staff.map((s) => ({ ...s.toJSON(), hasCustomPermissions: custom.has(`${s.role}:${s._id}`) })),
        });
    } catch (error) {
        console.error("getStaff error:", error);
        return res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
        });
    }
};

// PUT /staff/:id — admin only
export const updateStaff = async (req, res) => {
    try {
        const { error, value } = validateInput(updateStaffSchema, req.body);
        if (error) return failValidation(res, error);

        const { id } = req.params;
        const organizationId = req.user.organizationId;

        // Ownership + role guard — 404 for both not-found and wrong-org/role
        // so we never leak the existence of other orgs' users or admins
        const target = await User.findOne({
            _id: id,
            organizationId,
            role: { $in: STAFF_ROLES },
        });
        if (!target) {
            return res.status(404).json({
                success: false,
                message: "Staff member not found",
            });
        }

        // If branchId is changing, verify the new branch belongs to the same org
        if (value.branchId) {
            const branch = await Branch.findOne({
                _id: value.branchId,
                organizationId,
                isActive: true,
            });
            if (!branch) {
                const message = "Invalid branch";
                return fail(res, 400, message, { code: "BUSINESS_RULE", errors: { branchId: message } });
            }
        }

        const updatedUser = await User.findByIdAndUpdate(
            id,
            { $set: value },
            { returnDocument: "after", runValidators: true }
        ).select(SAFE_FIELDS);

        return res.status(200).json({
            success: true,
            message: "Staff member updated successfully",
            data: updatedUser,
        });
    } catch (error) {
        console.error("updateStaff error:", error);
        return res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
        });
    }
};

// DELETE /staff/:id — admin only (soft delete)
export const deactivateStaff = async (req, res) => {
    try {
        const { id } = req.params;
        const organizationId = req.user.organizationId;

        // Same ownership + role guard as updateStaff
        const target = await User.findOne({
            _id: id,
            organizationId,
            role: { $in: STAFF_ROLES },
        });
        if (!target) {
            return res.status(404).json({
                success: false,
                message: "Staff member not found",
            });
        }

        if (!target.isActive) {
            return res.status(400).json({
                success: false,
                message: "Staff member is already deactivated",
            });
        }

        await User.findByIdAndUpdate(id, { $set: { isActive: false } });

        return res.status(200).json({
            success: true,
            message: "Staff member deactivated successfully",
            data: null,
        });
    } catch (error) {
        console.error("deactivateStaff error:", error);
        return res.status(500).json({
            success: false,
            message: "An unexpected error occurred",
        });
    }
};

// POST /staff/:id/reset-password — admin only, no body
// Gives a manager or cashier a new temporary password, shown once, and ends
// every session they have open.
export const resetStaffPassword = async (req, res) => {
    try {
        const { id } = req.params;
        assertId(id, "Staff member");

        // Same ownership + role guard as updateStaff: also 404 for the owner's own account
        const staff = await User.findOne({
            _id: id,
            organizationId: req.user.organizationId,
            role: { $in: STAFF_ROLES },
        });
        if (!staff) throw new AppError(404, "Staff member not found");
        if (!staff.isActive) {
            throw new AppError(409, "This person is switched off. Switch them on first, then reset the password.",
                { code: "STAFF_INACTIVE" });
        }

        const temporaryPassword = await giveTemporaryPassword(staff);
        const { _id, firstName, lastName, email, role } = staff;

        // The response carries a password, so nothing along the way may keep it
        res.set("Cache-Control", "no-store");
        return res.status(200).json({
            success: true,
            message: "Password reset",
            data: { staff: { _id, firstName, lastName, email, role }, temporaryPassword },
        });
    } catch (err) {
        return sendError(res, err, "resetStaffPassword");
    }
};
