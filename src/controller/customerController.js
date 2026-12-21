import Customer from "../Schemas/customer.js";
import Branch from "../Schemas/branch.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import { createCustomerSchema, updateCustomerSchema } from "../validation/customer.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { validateInput } from "../utils/validation.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { runInTransaction } from "../utils/transaction.js";
import { post } from "../services/ledger/postingService.js";
import { customerOpeningDraft } from "../services/ledger/rules.js";

const fail = (res, status, message) =>
    res.status(status).json({ success: false, message });

// POST /customers — admin, manager
export const createCustomer = async (req, res) => {
    try {
        const { error, value } = validateInput(createCustomerSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role } = req.user;

        // Non-admin roles are locked to their own branch
        let branchId = value.branchId;
        if (role === "manager" || role === "cashier") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = req.allowedBranchId.toString();
        } else if (!branchId) {
            return fail(res, 400, "Branch is required");
        }

        // Verify branch belongs to this org and is active
        const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true });
        if (!branch) return fail(res, 400, "Invalid branch");

        // In a transaction so the general-ledger entry of the opening balance
        // (#9) is saved or lost together with the customer.
        const customer = await runInTransaction(async (session) => {
            const [created] = await Customer.create([{
                organizationId,
                branchId,
                name:           value.name,
                phone:          value.phone || null,
                address:        value.address || null,
                openingBalance: value.openingBalance || 0,
                currentBalance: value.openingBalance || 0,
            }], { session });
            await post(session, organizationId, () => customerOpeningDraft({ customer: created, userId: req.user.id }));
            return created;
        });

        return res.status(201).json({
            success: true,
            message: "Customer created successfully",
            data:    customer,
        });
    } catch (err) {
        console.error("createCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// GET /customers — admin, manager, cashier
export const getCustomers = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const filter = { organizationId };

        // Manager/cashier scoped to their branch
        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (req.query.branchId) {
            filter.branchId = req.query.branchId;
        }

        if (req.query.includeInactive !== "true") filter.isActive = true;

        // Name search — prefix match within org
        if (req.query.search) {
            filter.name = { $regex: `^${req.query.search}`, $options: "i" };
        }

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        let query = Customer.find(filter)
            .populate("branchId", "name")
            .sort({ name: 1 });

        let customers;
        let total = 0;

        if (isPaginated) {
            [customers, total] = await Promise.all([
                query.skip(skip).limit(limit).lean(),
                Customer.countDocuments(filter),
            ]);
        } else {
            customers = await query.lean();
        }

        // Attach last transaction date for each customer on current page
        const customerIds = customers.map((c) => c._id);
        const latestEntries = await LedgerEntry.aggregate([
            // A write-off (or its reversal) is not customer activity.
            { $match: { customerId: { $in: customerIds }, type: { $nin: ["writeoff", "writeoff_reversal"] } } },
            { $sort: { createdAt: -1 } },
            { $group: { _id: "$customerId", lastDate: { $first: "$createdAt" } } },
        ]);
        const dateMap = new Map(latestEntries.map((e) => [e._id.toString(), e.lastDate]));

        const data = customers.map((c) => ({
            ...c,
            branch: c.branchId?.name || null,
            lastTransactionDate: dateMap.get(c._id.toString()) || c.updatedAt || c.createdAt,
        }));

        const response = {
            success: true,
            message: "Customers fetched successfully",
            data,
        };

        if (isPaginated) {
            response.pagination = formatPagination(total, page, limit);
        }

        return res.status(200).json(response);
    } catch (err) {
        console.error("getCustomers error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// PUT /customers/:id — admin, manager
export const updateCustomer = async (req, res) => {
    try {
        const { error, value } = validateInput(updateCustomerSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role } = req.user;
        const { id } = req.params;

        const filter = { _id: id, organizationId };
        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        const customer = await Customer.findOne(filter);
        if (!customer) return fail(res, 404, "Customer not found");

        const updated = await Customer.findByIdAndUpdate(
            id,
            { $set: value },
            { new: true, runValidators: true }
        );

        return res.status(200).json({
            success: true,
            message: "Customer updated successfully",
            data:    updated,
        });
    } catch (err) {
        console.error("updateCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// DELETE /customers/:id — admin, manager (soft delete)
export const deactivateCustomer = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { id } = req.params;

        const filter = { _id: id, organizationId };
        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        const customer = await Customer.findOne(filter);
        if (!customer) return fail(res, 404, "Customer not found");
        if (!customer.isActive) return fail(res, 400, "Customer is already inactive");

        await Customer.findByIdAndUpdate(id, { $set: { isActive: false } });

        return res.status(200).json({
            success: true,
            message: "Customer deactivated successfully",
            data:    null,
        });
    } catch (err) {
        console.error("deactivateCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
