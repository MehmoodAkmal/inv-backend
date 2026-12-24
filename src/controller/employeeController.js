import Employee from "../Schemas/employee.js";
import Branch from "../Schemas/branch.js";
import { createEmployeeSchema, updateEmployeeSchema } from "../validation/employee.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { resolvePhoneUpdate } from "../utils/phone.js";
import { AppError, sendError } from "../utils/transaction.js";
import { escapeRegex } from "../utils/escapeRegex.js";


// POST /employees — admin only
export const createEmployee = async (req, res) => {
    try {
        const { error, value } = validateInput(createEmployeeSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId } = req.user;

        // Verify branch belongs to this org and is active
        const branch = await Branch.findOne({ _id: value.branchId, organizationId, isActive: true });
        if (!branch) return fail(res, 400, "Invalid branch", { code: "BUSINESS_RULE", errors: { branchId: "Invalid branch" } });

        const employee = await Employee.create({
            organizationId,
            branchId:      value.branchId,
            name:          value.name,
            phone:         value.phone || null,
            designation:   value.designation || null,
            monthlySalary: value.monthlySalary,
        });

        return res.status(201).json({
            success: true,
            message: "Employee created successfully",
            data:    employee,
        });
    } catch (err) {
        console.error("createEmployee error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// GET /employees — admin, and managers with "salary: view" (own branch only)
export const getEmployees = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const filter = { organizationId };

        // Everyone but the owner is locked to their own branch (a branchId in
        // the query is ignored for them).
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = req.allowedBranchId;
        } else if (req.query.branchId) {
            filter.branchId = req.query.branchId;
        }
        if (req.query.includeInactive !== "true") filter.isActive = true;

        if (req.query.search) {
            filter.name = { $regex: `^${escapeRegex(req.query.search)}`, $options: "i" };
        }

        const employees = await Employee.find(filter)
            .populate("branchId", "name")
            .sort({ name: 1 })
            .lean();

        return res.status(200).json({
            success: true,
            message: "Employees fetched successfully",
            data:    employees,
        });
    } catch (err) {
        console.error("getEmployees error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// PUT /employees/:id — admin only
export const updateEmployee = async (req, res) => {
    try {
        const { error, value } = validateInput(updateEmployeeSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId } = req.user;
        const { id } = req.params;

        const employee = await Employee.findOne({ _id: id, organizationId });
        if (!employee) return fail(res, 404, "Employee not found");

        // The phone is checked only when it changed (an old bad number never blocks other edits).
        const set = { ...value };
        const phone = resolvePhoneUpdate(employee.phone, set.phone);
        if (phone === undefined) delete set.phone; else set.phone = phone;
        if (!Object.keys(set).length) {
            return res.status(200).json({ success: true, message: "Employee updated successfully", data: employee });
        }

        const updated = await Employee.findByIdAndUpdate(
            id,
            { $set: set },
            { returnDocument: "after", runValidators: true }
        );

        return res.status(200).json({
            success: true,
            message: "Employee updated successfully",
            data:    updated,
        });
    } catch (err) {
        if (err instanceof AppError) return sendError(res, err, "updateEmployee");
        console.error("updateEmployee error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// DELETE /employees/:id — admin only (soft delete)
export const deactivateEmployee = async (req, res) => {
    try {
        const { organizationId } = req.user;
        const { id } = req.params;

        const employee = await Employee.findOne({ _id: id, organizationId });
        if (!employee)         return fail(res, 404, "Employee not found");
        if (!employee.isActive) return fail(res, 400, "Employee is already inactive");

        await Employee.findByIdAndUpdate(id, { $set: { isActive: false } });

        return res.status(200).json({
            success: true,
            message: "Employee deactivated successfully",
            data:    null,
        });
    } catch (err) {
        console.error("deactivateEmployee error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
