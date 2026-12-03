import joi from "joi";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import * as saleService from "../services/saleService.js";
import { getIdempotencyKey, sendError } from "../utils/transaction.js";

const objectId = () => joi.string().hex().length(24);

const createSaleSchema = joi.object({
    branchId:    objectId().optional(),
    paymentType: joi.string().valid("cash", "credit").required(),
    customerId:  objectId().optional().allow(null, ""),
    items: joi.array().items(
        joi.object({
            itemId:       objectId().required(),
            quantity:     joi.number().integer().min(1).required(),
            sellingPrice: joi.number().min(0).required(),
        })
    ).min(1).required(),
    amountPaid: joi.number().min(0).required(),
    discount:   joi.number().min(0).default(0),
    note:       joi.string().max(500).optional().allow("", null),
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
        const { error, value } = createSaleSchema.validate(req.body, { abortEarly: true });
        if (error) return fail(res, 400, error.message);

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
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Sale already recorded" : "Sale recorded successfully",
            data:    sale,
        });
    } catch (err) {
        return sendError(res, err, "createSale");
    }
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
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Sale.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Sales fetched successfully",
            data:    sales,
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
            .lean();

        if (!sale) return fail(res, 404, "Sale not found");

        return res.status(200).json({
            success: true,
            message: "Sale fetched successfully",
            data:    sale,
        });
    } catch (err) {
        console.error("getSaleById error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
