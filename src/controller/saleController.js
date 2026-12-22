import joi from "joi";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import * as saleService from "../services/saleService.js";
import { AppError, getIdempotencyKey, sendError } from "../utils/transaction.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { qty } from "../utils/quantity.js";
import { canSeeCost, stripSaleCost, stripWhen } from "../utils/costVisibility.js";

const objectId = () => joi.string().hex().length(24);

const createSaleSchema = joi.object({
    branchId:    objectId().optional(),
    paymentType: joi.string().valid("cash", "credit").required(),
    customerId:  objectId().optional().allow(null, ""),
    items: joi.array().items(
        joi.object({
            itemId:       objectId().required(),
            // Offline sales are never refused for a new quantity rule: any
            // positive number is accepted and rounded in the service.
            quantity:     joi.when("/offline", {
                is: true,
                then: joi.number().positive().required(),
                otherwise: qty().required(),
            }),
            sellingPrice: joi.number().min(0).required(),
        })
    ).min(1).required(),
    amountPaid: joi.number().min(0).required(),
    discount:   joi.number().min(0).default(0),
    note:       joi.string().max(500).optional().allow("", null),
    // Offline Counter sales (see services/saleService.js): Idempotency-Key
    // header required; soldAt = when the sale really happened.
    offline:    joi.boolean().default(false),
    soldAt:     joi.date().iso().optional().allow(null),
    // Money account amountPaid went to (null/absent = the branch's cash
    // drawer). A plain string on purpose: a bad id must never refuse an
    // OFFLINE sale (it falls back to the drawer in the service); online it
    // is a 400 BUSINESS_RULE errors.moneyAccountId there.
    moneyAccountId: joi.string().max(64).optional().allow(null, ""),
});

const getSalesQuerySchema = joi.object({
    branchId:    objectId().optional(),
    startDate:   joi.date().iso().optional(),
    endDate:     joi.date().iso().optional(),
    paymentType: joi.string().valid("cash", "credit").optional(),
    customerId:  objectId().optional(),
    page:        joi.number().integer().min(1).default(1),
    limit:       joi.number().integer().min(1).max(200).default(20),
});

const fail  = (res, status, message) => res.status(status).json({ success: false, message });
const round2 = (n) => Math.round(n * 100) / 100;

// ── 1. createSale ──────────────────────────────────────────────────────────
// POST /sales — admin, manager, cashier
// All writes happen in one transaction inside services/saleService.js.
export const createSale = async (req, res) => {
    try {
        // abortEarly stays true: the offline Counter compares this message.
        // failValidation only adds code + an errors map for the one field.
        const { error, value } = createSaleSchema.validate(req.body, { abortEarly: true });
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;

        let branchId = value.branchId;
        if (role === "manager" || role === "cashier") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = req.allowedBranchId.toString();
        } else if (!branchId && req.allowedBranchId) {
            branchId = req.allowedBranchId.toString();
        }
        if (!branchId) return fail(res, 400, "Branch is required to process sale");

        const { sale, replayed } = await saleService.createSale({
            organizationId,
            userId,
            branchId,
            paymentType:    value.paymentType,
            customerId:     value.customerId || null,
            items:          value.items,
            amountPaid:     value.amountPaid,
            discount:       value.discount || 0,
            note:           value.note,
            idempotencyKey: getIdempotencyKey(req),
            offline:        value.offline,
            soldAt:         value.soldAt || null,
            moneyAccountId: value.moneyAccountId || null,
            disabledFeatures: req.disabledFeatures,
            role,
            // Only the owner and people with sales.editPrice may charge a
            // price other than the product's price (discounts are separate).
            canEditPrice:   role === "admin" || Boolean(req.permissions?.sales?.editPrice),
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Sale already recorded" : "Sale recorded successfully",
            data:    await withoutCostFor(req, sale),
        });
    } catch (err) {
        return sendError(res, err, "createSale");
    }
};

// A6 (item 14): `balanceDue` on a sale is a point-in-time number (customer
// payments go to the customer ledger, not to the sale). Rows also carry
// `leftOnCreditAtSale` = total minus the part paid at the sale, so the screen
// can name it honestly; `balanceDue` stays for old clients.
const withCreditAtSale = (sale) => ({
    ...sale,
    leftOnCreditAtSale: sale.paymentType === "credit"
        ? Math.max(0, Math.round(((sale.totalAmount ?? 0) - (sale.amountPaid ?? 0)) * 100) / 100)
        : 0,
});

// Item 8: purchase cost (costPriceAtSale, FIFO lots) only for people with
// cost rights; a cashier's sale list, detail, review and create responses
// carry none. `sale` may be a lean object or a Mongoose document.
const withoutCostFor = async (req, sale) => {
    if (await canSeeCost(req)) return sale;
    return stripSaleCost(typeof sale?.toObject === "function" ? sale.toObject() : sale);
};

// ── 2. getSales ────────────────────────────────────────────────────────────
export const getSales = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { error, value } = getSalesQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { startDate, endDate, paymentType, customerId, page, limit } = value;
        const skip = (page - 1) * limit;
        const filter = { organizationId };

        if (role === "admin") {
            if (value.branchId) filter.branchId = value.branchId;
        } else {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        if (paymentType) filter.paymentType = paymentType;
        if (customerId)  filter.customerId  = customerId;

        if (startDate || endDate) {
            filter.createdAt = {};
            if (startDate) filter.createdAt.$gte = new Date(startDate);
            if (endDate)   filter.createdAt.$lte = new Date(new Date(endDate).setHours(23, 59, 59, 999));
        }

        const [sales, total] = await Promise.all([
            Sale.find(filter)
                .populate("customerId", "name phone")
                .populate("createdBy",  "firstName lastName")
                .populate("moneyAccountId", "name moneyKind last4")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Sale.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Sales fetched successfully",
            data:    stripWhen(!(await canSeeCost(req)), stripSaleCost, sales.map(withCreditAtSale)),
            pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
        });
    } catch (err) {
        console.error("getSales error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getSaleById ─────────────────────────────────────────────────────────
export const getSaleById = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { id } = req.params;
        const filter = { _id: id, organizationId };

        if (role !== "admin") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        const sale = await Sale.findOne(filter)
            .populate("customerId", "name phone address")
            .populate("createdBy",  "firstName lastName")
            .populate("moneyAccountId", "name moneyKind last4")
            .lean();

        if (!sale) return fail(res, 404, "Sale not found");

        return res.status(200).json({
            success: true,
            message: "Sale fetched successfully",
            data:    stripWhen(!(await canSeeCost(req)), stripSaleCost, withCreditAtSale(sale)),
        });
    } catch (err) {
        console.error("getSaleById error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 4. Review queue (offline sales that sold more than the branch had) ─────
const reviewListSchema = joi.object({
    branchId: objectId().optional(),
    status:   joi.string().valid("pending", "reviewed", "all").default("pending"),
    page:     joi.any().optional(),
    limit:    joi.any().optional(),
});

const reviewSchema = joi.object({
    resolution: joi.string().valid(...saleService.REVIEW_RESOLUTIONS).required(),
    note:       joi.string().max(500).optional().allow("", null),
});

// GET /sales/review — owner (any branch, optional branchId) or managers (own branch)
export const getSalesForReview = async (req, res) => {
    try {
        const { error, value } = reviewListSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);
        const { organizationId, role } = req.user;

        const filter = { organizationId, needsReview: true };
        if (role === "admin") {
            if (value.branchId) filter.branchId = value.branchId;
        } else {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = req.allowedBranchId;
        }
        if (value.status === "pending") filter.reviewStatus = "pending";
        else if (value.status === "reviewed") filter.reviewStatus = { $in: saleService.REVIEW_RESOLUTIONS };

        const { page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 50, maxLimit: 200, paginateByDefault: true });
        const [sales, total] = await Promise.all([
            Sale.find(filter)
                .populate("branchId", "name")
                .populate("createdBy", "firstName lastName")
                .populate("reviewedBy", "firstName lastName")
                .populate("customerId", "name phone")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Sale.countDocuments(filter),
        ]);

        const hideCost = !(await canSeeCost(req));
        const data = sales.map((s) => ({
            ...(hideCost ? stripSaleCost(s) : s),
            shortLines: s.items
                .filter((l) => l.shortQuantity > 0)
                .map((l) => ({ itemId: l.itemId, itemName: l.itemName, quantity: l.quantity, shortQuantity: l.shortQuantity })),
        }));

        return res.status(200).json({
            success: true,
            message: "Sales needing review fetched",
            data,
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getSalesForReview");
    }
};

// POST /sales/:id/review { resolution: "stock_corrected" | "accepted", note }
export const reviewSale = async (req, res) => {
    try {
        const { error, value } = validateInput(reviewSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        if (!/^[a-f0-9]{24}$/i.test(req.params.id)) throw new AppError(404, "Sale not found");

        const { organizationId, role, id: userId } = req.user;
        let allowedBranchId = null;
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            allowedBranchId = req.allowedBranchId;
        }

        const sale = await saleService.reviewSale({
            organizationId, saleId: req.params.id, allowedBranchId, userId,
            resolution: value.resolution, note: value.note,
        });
        return res.status(200).json({ success: true, message: "Sale review recorded", data: await withoutCostFor(req, sale) });
    } catch (err) {
        return sendError(res, err, "reviewSale");
    }
};
