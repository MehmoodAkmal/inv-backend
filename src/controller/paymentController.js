import joi from "joi";
import mongoose from "mongoose";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Sale from "../Schemas/sale.js";
import { localMidnight, todayLocal } from "../utils/period.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import * as paymentService from "../services/paymentService.js";
import { COLLECTED_AMOUNT } from "../services/reportCore.js";
import { statementPeriod } from "../services/customerBalanceService.js";
import { getIdempotencyKey, sendError } from "../utils/transaction.js";
import { personSearch } from "../utils/personSearch.js";
import { failValidation, dateFilter, queryDate } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { maySee, viewerOf } from "../utils/requestKey.js";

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
    startDate: queryDate().optional(),
    endDate:   queryDate().optional(),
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

        const viewer = viewerOf(req, "payments", "viewLedger");
        const { entry, currentBalance, customerBalanceAt, replayed } = await paymentService.recordPayment({
            organizationId,
            userId,
            branchId,
            customerId:      value.customerId,
            amount:          value.amount,
            referenceSaleId: value.referenceSaleId || null,
            note:            value.note,
            moneyAccountId:  value.moneyAccountId || null,
            disabledFeatures: req.disabledFeatures,
            idempotencyKey:  getIdempotencyKey(req),
            viewer,
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Payment already recorded" : "Payment recorded successfully",
            data:    replayed && !maySee(viewer, entry) ? { entry: { _id: entry._id } } : { entry, currentBalance, customerBalanceAt },
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "recordPayment");
    }
};

// ── 2. getCustomerLedger ───────────────────────────────────────────────────
// Entries oldest first (createdAt, then _id). With `page`: that page, counted
// from the oldest entry. With `limit` but no `page` (the statement screen of
// older installed apps): the NEWEST `limit` entries, still oldest first, so a
// long statement ends with today's entries. `pagination.total` is always the
// count of all matching entries.
// With startDate / endDate, data.period has the balance before and after the
// whole period and its totals, whatever page is asked.
export const getCustomerLedger = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { customerId } = req.params;

        const { error, value } = ledgerQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);
        const { startDate, endDate, page, limit } = value;
        const skip = (page - 1) * limit;
        const newestOnly = req.query.limit !== undefined && req.query.page === undefined;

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
        const dates = dateFilter(startDate, endDate);
        if (dates) filter.createdAt = dates;

        const [entries, total, period] = await Promise.all([
            LedgerEntry.find(filter)
                .populate("createdBy",       "firstName lastName")
                .populate("reversedBy",      "firstName lastName")
                .populate("referenceSaleId", "_id totalAmount")
                .sort(newestOnly ? { createdAt: -1, _id: -1 } : { createdAt: 1, _id: 1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            LedgerEntry.countDocuments(filter),
            dates ? statementPeriod({ customer, startDate, endDate }) : null,
        ]);
        if (newestOnly) entries.reverse();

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
                    currentBalance: customer.currentBalance ?? 0,
                    openingBalance: customer.openingBalance ?? 0,
                    isActive:       customer.isActive !== false,
                    createdAt:      customer.createdAt,
                    updatedAt:      customer.updatedAt,
                },
                entries,
                ...(period ? { period } : {}),
            },
            pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
        });
    } catch (err) {
        console.error("getCustomerLedger error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getCustomersWithBalance ─────────────────────────────────────────────
// Switched-off customers who still owe are included (isActive: false on the
// row), so a debt can never disappear from the list or the total.
export const getCustomersWithBalance = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const filter = { organizationId, currentBalance: { $gt: 0 } };

        if (role === "manager" || role === "cashier") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (req.query.branchId) {
            filter.branchId = req.query.branchId;
        }

        // The totals describe the whole branch scope, not the search result.
        const scopeFilter = { ...filter };

        const search = personSearch(req.query.search);
        if (search) filter.$or = search;

        // aggregate() does not cast: organizationId / branchId must be ObjectIds
        // or nothing matches (QA item 10: Total outstanding was always 0).
        const toOid = (v) => new mongoose.Types.ObjectId(String(v));
        const aggScope = { ...scopeFilter, organizationId: toOid(organizationId) };
        if (scopeFilter.branchId) aggScope.branchId = toOid(scopeFilter.branchId);

        // Collected this month: month start is the Karachi 1st, not UTC.
        const monthStart = localMidnight(`${todayLocal().slice(0, 7)}-01`);
        const paymentFilter = {
            organizationId: toOid(organizationId),
            type: { $in: ["payment", "payment_reversal"] },
            createdAt: { $gte: monthStart },
        };
        if (scopeFilter.branchId) paymentFilter.branchId = toOid(scopeFilter.branchId);

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        const query = Customer.find(filter)
            .populate("branchId", "name")
            .sort({ currentBalance: -1 });

        const [rows, totalsAgg, collectedAgg, matchCount] = await Promise.all([
            (isPaginated ? query.skip(skip).limit(limit) : query).lean(),
            Customer.aggregate([
                { $match: aggScope },
                { $group: { _id: null, totalOutstanding: { $sum: "$currentBalance" }, customerCount: { $sum: 1 } } },
            ]),
            LedgerEntry.aggregate([
                { $match: paymentFilter },
                { $group: { _id: null, total: { $sum: COLLECTED_AMOUNT } } },
            ]),
            isPaginated ? Customer.countDocuments(filter) : Promise.resolve(0),
        ]);

        const totalCollectedThisMonth = round2(collectedAgg[0]?.total ?? 0);
        const totalOutstanding = round2(totalsAgg[0]?.totalOutstanding ?? 0);
        const customerCount = totalsAgg[0]?.customerCount ?? 0;
        // Each row's share of the branch total, 2 decimals (0 when nothing is owed).
        const data = rows.map((c) => ({
            ...c,
            percentOfTotal: totalOutstanding > 0 ? round2(((c.currentBalance || 0) / totalOutstanding) * 100) : 0,
        }));
        const summary = { totalOutstanding, customerCount, totalCollectedThisMonth };

        return res.status(200).json({
            success: true,
            message: "Outstanding balances fetched successfully",
            data,
            summary,
            ...(isPaginated ? { pagination: formatPagination(matchCount, page, limit) } : {}),
        });
    } catch (err) {
        console.error("getCustomersWithBalance error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
