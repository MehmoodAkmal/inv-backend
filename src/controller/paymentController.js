import joi from "joi";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Sale from "../Schemas/sale.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import * as paymentService from "../services/paymentService.js";
import { getIdempotencyKey, sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";

const objectId = () => joi.string().hex().length(24);

const recordPaymentSchema = joi.object({
    customerId:      objectId().required(),
    amount:          joi.number().min(0.01).required(),
    branchId:        objectId().required(),
    referenceSaleId: objectId().optional().allow(null, ""),
    note:            joi.string().max(500).optional().allow("", null),
    // Money account the customer paid into (null/absent = the branch's drawer).
    moneyAccountId:  objectId().optional().allow(null, ""),
});

const ledgerQuerySchema = joi.object({
    startDate: joi.date().iso().optional(),
    endDate:   joi.date().iso().optional(),
    page:      joi.number().integer().min(1).default(1),
    limit:     joi.number().integer().min(1).max(200).default(20),
});

const fail   = (res, status, message) => res.status(status).json({ success: false, message });
const round2 = (n) => Math.round(n * 100) / 100;

// ── 1. recordPayment ───────────────────────────────────────────────────────
// POST /payments — balance check and update are atomic (services/paymentService.js)
export const recordPayment = async (req, res) => {
    try {
        const { error, value } = validateInput(recordPaymentSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;

        let branchId = value.branchId;
        if (role === "manager" || role === "cashier") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = req.allowedBranchId.toString();
        }

        const { entry, currentBalance, replayed } = await paymentService.recordPayment({
            organizationId,
            userId,
            branchId,
            customerId:      value.customerId,
            amount:          value.amount,
            referenceSaleId: value.referenceSaleId || null,
            note:            value.note,
            moneyAccountId:  value.moneyAccountId || null,
            idempotencyKey:  getIdempotencyKey(req),
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Payment already recorded" : "Payment recorded successfully",
            data:    { entry, currentBalance },
        });
    } catch (err) {
        return sendError(res, err, "recordPayment");
    }
};

// ── 2. getCustomerLedger ───────────────────────────────────────────────────
export const getCustomerLedger = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { customerId } = req.params;

        const { error, value } = ledgerQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);
        const { startDate, endDate, page, limit } = value;
        const skip = (page - 1) * limit;

        const customer = await Customer.findOne({ _id: customerId, organizationId })
            .populate("branchId", "name")
            .lean();
        if (!customer) return fail(res, 404, "Customer not found");

        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId?.toString();
            const custBranchId = (customer.branchId?._id ?? customer.branchId)?.toString();
            if (!locked || custBranchId !== locked) {
                return fail(res, 404, "Customer not found");
            }
        }

        const filter = { organizationId, customerId };
        if (startDate || endDate) {
            filter.createdAt = {};
            if (startDate) filter.createdAt.$gte = new Date(startDate);
            if (endDate)   filter.createdAt.$lte = new Date(new Date(endDate).setHours(23, 59, 59, 999));
        }

        const [entries, total] = await Promise.all([
            LedgerEntry.find(filter)
                .populate("createdBy",       "firstName lastName")
                .populate("referenceSaleId", "_id totalAmount")
                .sort({ createdAt: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            LedgerEntry.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Customer ledger fetched successfully",
            data: {
                customer: {
                    _id:            customer._id,
                    name:           customer.name,
                    phone:          customer.phone,
                    address:        customer.address,
                    branchId:       customer.branchId?._id || customer.branchId,
                    branch:         customer.branchId?.name || null,
                    currentBalance: customer.currentBalance,
                    openingBalance: customer.openingBalance,
                    createdAt:      customer.createdAt,
                    updatedAt:      customer.updatedAt,
                },
                entries,
            },
            pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
        });
    } catch (err) {
        console.error("getCustomerLedger error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getCustomersWithBalance ─────────────────────────────────────────────
export const getCustomersWithBalance = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const filter = { organizationId, currentBalance: { $gt: 0 }, isActive: true };

        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (req.query.branchId) {
            filter.branchId = req.query.branchId;
        }

        if (req.query.search && req.query.search.trim()) {
            const escaped = req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const reg = new RegExp(escaped, "i");
            filter.$or = [{ name: reg }, { phone: reg }];
        }

        const now = new Date();
        const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

        const paymentFilter = {
            organizationId,
            type: "payment",
            createdAt: { $gte: startOfMonth },
        };
        if (filter.branchId) {
            paymentFilter.branchId = filter.branchId;
        }

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        let query = Customer.find(filter)
            .populate("branchId", "name")
            .sort({ currentBalance: -1 });

        let customers;
        let totalCount = 0;

        if (isPaginated) {
            const [pageCustomers, count, totalsAgg, collectedAgg] = await Promise.all([
                query.skip(skip).limit(limit).lean(),
                Customer.countDocuments(filter),
                Customer.aggregate([
                    { $match: filter },
                    { $group: { _id: null, totalOutstanding: { $sum: "$currentBalance" } } },
                ]),
                LedgerEntry.aggregate([
                    { $match: paymentFilter },
                    { $group: { _id: null, total: { $sum: "$amount" } } },
                ]),
            ]);

            customers = pageCustomers;
            totalCount = count;
            const totalCollectedThisMonth = round2(collectedAgg[0]?.total ?? 0);
            const totalOutstanding = round2(totalsAgg[0]?.totalOutstanding ?? 0);

            return res.status(200).json({
                success: true,
                message: "Outstanding balances fetched successfully",
                data: customers,
                summary: {
                    totalOutstanding,
                    customerCount: totalCount,
                    totalCollectedThisMonth,
                },
                pagination: formatPagination(totalCount, page, limit),
            });
        }

        const [allCustomers, collectedAgg] = await Promise.all([
            query.lean(),
            LedgerEntry.aggregate([
                { $match: paymentFilter },
                { $group: { _id: null, total: { $sum: "$amount" } } },
            ]),
        ]);

        const totalCollectedThisMonth = round2(collectedAgg[0]?.total ?? 0);
        const totalOutstanding = round2(allCustomers.reduce((sum, c) => sum + (c.currentBalance || 0), 0));

        return res.status(200).json({
            success: true,
            message: "Outstanding balances fetched successfully",
            data:    allCustomers,
            summary: {
                totalOutstanding,
                customerCount: allCustomers.length,
                totalCollectedThisMonth,
            },
        });
    } catch (err) {
        console.error("getCustomersWithBalance error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
