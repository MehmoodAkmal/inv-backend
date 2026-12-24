import joi from "joi";
import mongoose from "mongoose";
import Customer from "../Schemas/customer.js";
import Branch from "../Schemas/branch.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import { createCustomerSchema, updateCustomerSchema, reactivateCustomerSchema } from "../validation/customer.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { validateInput } from "../utils/validation.js";
import { failValidation, resolveBranch } from "../utils/controllerHelpers.js";
import { runInTransaction, AppError, round2, sendError } from "../utils/transaction.js";
import { assertNoDuplicatePerson, cleanName } from "../utils/duplicates.js";
import { resolvePhoneUpdate } from "../utils/phone.js";
import { personSearch } from "../utils/personSearch.js";
import { post } from "../services/ledger/postingService.js";
import { customerOpeningDraft } from "../services/ledger/rules.js";
import { collectCustomer, isLongEnough, lookupCustomers } from "../services/customerSharingService.js";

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
            // Same name (any case or spacing, inactive included) in this organization:
            // blocked with the same phone, a warning without one (QA Phase 1 fixes, B1).
            await assertNoDuplicatePerson(Customer, organizationId, {
                name: value.name, phone: value.phone, confirmDuplicate: value.confirmDuplicate === true,
                label: "Customer", session,
            });
            const [created] = await Customer.create([{
                organizationId,
                branchId,
                name:           cleanName(value.name),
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
        if (err instanceof AppError) return sendError(res, err, "createCustomer");
        console.error("createCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

/**
 * Totals of every customer that matches `filter`, not only one page.
 * totalBalance is what the shop has to receive: advances (balances below 0)
 * are not taken off, same as "Total outstanding" on Payments.
 */
async function customerSummary(filter) {
    const owes = { $gt: ["$currentBalance", 0] };
    const [row] = await Customer.aggregate([
        // aggregate() does not cast: the ids must be ObjectIds
        { $match: Customer.find(filter).cast() },
        { $group: {
            _id: null,
            totalBalance:     { $sum: { $cond: [owes, "$currentBalance", 0] } },
            withBalanceCount: { $sum: { $cond: [owes, 1, 0] } },
            activeCount:      { $sum: { $cond: [{ $eq: ["$isActive", true] }, 1, 0] } },
            count:            { $sum: 1 },
        } },
    ]);
    return {
        totalBalance:     round2(row?.totalBalance ?? 0),
        withBalanceCount: row?.withBalanceCount ?? 0,
        activeCount:      row?.activeCount ?? 0,
        count:            row?.count ?? 0,
    };
}

// GET /customers — admin, manager, cashier
// ?search= any part of the name, or the phone in any style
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

        const search = personSearch(req.query.search);
        if (search) filter.$or = search;

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        let query = Customer.find(filter)
            .populate("branchId", "name")
            .sort({ name: 1 });

        if (isPaginated) query = query.skip(skip).limit(limit);
        const [customers, summary] = await Promise.all([query.lean(), customerSummary(filter)]);

        // Attach last transaction date for each customer on current page
        const customerIds = customers.map((c) => c._id);
        const latestEntries = await LedgerEntry.aggregate([
            // organizationId lets MongoDB use the { organizationId, customerId,
            // createdAt } index. aggregate() does not cast: it must be an ObjectId.
            // A write-off, its reversal and an undone payment are not customer activity.
            { $match: {
                organizationId: new mongoose.Types.ObjectId(String(organizationId)),
                customerId: { $in: customerIds },
                type: { $nin: ["writeoff", "writeoff_reversal", "payment_reversal"] },
            } },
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
            summary,
        };

        if (isPaginated) {
            response.pagination = formatPagination(summary.count, page, limit);
        }

        return res.status(200).json(response);
    } catch (err) {
        console.error("getCustomers error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

const TOO_SHORT = "Type at least 2 letters of the name, or 4 digits of the phone number";
const lookupSchema = joi.object({
    search: joi.string().trim().max(100).required()
        .custom((text, helpers) => (isLongEnough(text) ? text : helpers.message({ custom: TOO_SHORT })))
        .messages({ "any.required": TOO_SHORT, "string.empty": TOO_SHORT }),
});
/** The branch staff collect for; null = the owner, for whom every branch is their own. */
const collectingBranch = (req) => (req.user.role === "admin" ? null : resolveBranch(req, null));

// GET /customers/lookup?search= — documented in routes/customerRoutes.js
export const lookupShopCustomers = async (req, res) => {
    try {
        const { error, value } = validateInput(lookupSchema, req.query);
        if (error) return failValidation(res, error);
        const data = await lookupCustomers({
            organizationId: req.user.organizationId, ownBranchId: collectingBranch(req), search: value.search,
        });
        return res.status(200).json({ success: true, message: "Customers found", data });
    } catch (err) {
        return sendError(res, err, "lookupShopCustomers");
    }
};

// GET /customers/:id/collect — documented in routes/customerRoutes.js
export const getCustomerToCollect = async (req, res) => {
    try {
        const data = await collectCustomer({
            organizationId: req.user.organizationId, ownBranchId: collectingBranch(req),
            userId: req.user.id, customerId: req.params.id,
        });
        return res.status(200).json({ success: true, message: "Customer fetched", data });
    } catch (err) {
        return sendError(res, err, "getCustomerToCollect");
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

        // isActive is ignored here (use POST /customers/:id/reactivate); the
        // phone is checked only when it changed; the duplicate rule runs only
        // when the name or the phone changed.
        const { isActive: _ignored, confirmDuplicate, ...changes } = value;
        if ("name" in changes) changes.name = cleanName(changes.name);
        const phone = resolvePhoneUpdate(customer.phone, changes.phone);
        if (phone === undefined) delete changes.phone; else changes.phone = phone;
        const nameChanged = "name" in changes && changes.name !== customer.name;
        let updated = customer;
        if (nameChanged || "phone" in changes) {
            await assertNoDuplicatePerson(Customer, organizationId, {
                name: changes.name ?? customer.name,
                phone: "phone" in changes ? changes.phone : customer.phone,
                excludeId: customer._id, confirmDuplicate: confirmDuplicate === true, label: "Customer",
            });
        }
        if (Object.keys(changes).length) {
            updated = await Customer.findByIdAndUpdate(
                id,
                { $set: changes },
                { returnDocument: "after", runValidators: true }
            );
        }

        return res.status(200).json({
            success: true,
            message: "Customer updated successfully",
            data:    updated,
        });
    } catch (err) {
        if (err instanceof AppError) return sendError(res, err, "updateCustomer");
        console.error("updateCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

const rupees = (n) => n.toLocaleString("en-PK", { maximumFractionDigits: 2 });

function balanceBlocksSwitchOff(balance) {
    const message = balance > 0
        ? `This customer still owes Rs ${rupees(balance)}. Collect it or write it off first (only the owner can write off).`
        : `This customer has an advance of Rs ${rupees(-balance)} with you. Use it up on a credit sale first, then switch the customer off.`;
    return new AppError(409, message, { code: "CUSTOMER_HAS_BALANCE", details: { data: { balance } } });
}

// DELETE /customers/:id — admin, manager (soft delete)
// Refused while the balance is not 0 (409 CUSTOMER_HAS_BALANCE). The check and
// the switch-off are one transaction: a credit sale at the same moment changes
// the same customer record, so one of the two is run again and sees the other.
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

        await runInTransaction(async (session) => {
            const customer = await Customer.findOne(filter).session(session).lean();
            if (!customer) throw new AppError(404, "Customer not found");
            if (customer.isActive === false) throw new AppError(400, "Customer is already inactive");
            const balance = round2(customer.currentBalance);
            if (balance !== 0) throw balanceBlocksSwitchOff(balance);
            await Customer.updateOne({ _id: customer._id }, { $set: { isActive: false } }, { session });
        });

        return res.status(200).json({
            success: true,
            message: "Customer deactivated successfully",
            data:    null,
        });
    } catch (err) {
        return sendError(res, err, "deactivateCustomer");
    }
};

// POST /customers/:id/reactivate { confirmDuplicate? } — turn a customer back on
// (permission customers.deactivate). 400 already active or its branch is closed;
// 409 DUPLICATE when an ACTIVE customer now has the same name (and phone).
export const reactivateCustomer = async (req, res) => {
    try {
        const { error, value } = validateInput(reactivateCustomerSchema, req.body ?? {});
        if (error) return failValidation(res, error);

        const { organizationId, role } = req.user;
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) return fail(res, 404, "Customer not found");

        const filter = { _id: id, organizationId };
        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        const updated = await runInTransaction(async (session) => {
            const customer = await Customer.findOne(filter).session(session);
            if (!customer) throw new AppError(404, "Customer not found");
            if (customer.isActive) throw new AppError(400, "Customer is already active");
            const branch = await Branch.findOne({ _id: customer.branchId, organizationId, isActive: true }).select("_id").session(session).lean();
            if (!branch) {
                throw new AppError(400, "This customer's branch is closed. Reopen the branch first.",
                    { code: "BUSINESS_RULE", field: "branchId" });
            }
            await assertNoDuplicatePerson(Customer, organizationId, {
                name: customer.name, phone: customer.phone, excludeId: customer._id, activeOnly: true,
                confirmDuplicate: value.confirmDuplicate === true, label: "Customer", session,
            });
            return Customer.findOneAndUpdate(
                { _id: customer._id, organizationId, isActive: false },
                { $set: { isActive: true } },
                { returnDocument: "after", session },
            );
        });

        return res.status(200).json({
            success: true,
            message: "Customer reactivated successfully",
            data:    updated,
        });
    } catch (err) {
        if (err instanceof AppError) return sendError(res, err, "reactivateCustomer");
        console.error("reactivateCustomer error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
