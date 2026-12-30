import mongoose from "mongoose";
import joi from "joi";
import Stock from "../Schemas/stock.js";
import StockMovement from "../Schemas/stockMovement.js";
import StockBatch from "../Schemas/stockBatch.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import * as stockService from "../services/stockService.js";
import { sendError, getIdempotencyKey } from "../utils/transaction.js";
import { validateInput } from "../utils/validation.js";
import { qty } from "../utils/quantity.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { canSeeCost, stripStockRowCost, stripBatchCost, stripMovementCost, stripWhen } from "../utils/costVisibility.js";
import { maySee, viewerOf } from "../utils/requestKey.js";

export const SELLING_PRICE_RIGHT_MESSAGE = "You need the Items: Edit right to change the selling price";

const objectId = () => joi.string().hex().length(24);

const addStockSchema = joi.object({
    itemId:       objectId().required(),
    branchId:     objectId().required(),
    quantity:     qty().required(),
    costPrice:    joi.number().min(0).optional(),
    sellingPrice: joi.number().min(0).optional(),
    batchNumber:  joi.string().trim().max(50).optional().allow(""),
    note:         joi.string().max(500).optional().allow(""),
    // Stock bought from a supplier: balance owed goes up by
    // quantity × costPrice − paidAmount (services/stockService.js).
    supplierId:   objectId().optional().allow(null, ""),
    paidAmount:   joi.number().min(0).optional(),
    // Money account the paid part came from (null/absent = the branch's
    // drawer). Used only when something is paid to the supplier, or when
    // there is no supplier; ignored otherwise.
    paidFromAccountId: objectId().optional().allow(null, ""),
    // Stock the shop already had (setup Opening stock step): its own line in
    // the Stock report instead of "Bought in".
    opening:      joi.boolean().optional(),
});

const movementQuerySchema = joi.object({
    itemId:   objectId().optional(),
    branchId: objectId().optional(),
    limit:    joi.number().integer().min(1).max(200).default(50),
    page:     joi.number().integer().min(1).default(1),
});

const fail = (res, status, message) =>
    res.status(status).json({ success: false, message });

// ── 1. addStock (purchase entry with FIFO batch tracking) ─────────────────
// POST /stock/add — one transaction in services/stockService.js
export const addStock = async (req, res) => {
    try {
        const { error, value } = validateInput(addStockSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;

        // Changing the selling price is an Items: Edit act. Stock in only
        // needs stock.addPurchase, so a price in the body is refused (never
        // ignored) unless the owner, or the user has items.edit.
        if (value.sellingPrice !== undefined && role !== "admin" && !req.permissions?.items?.edit) {
            return res.status(403).json({
                success: false,
                message: SELLING_PRICE_RIGHT_MESSAGE,
                code: "BUSINESS_RULE",
                errors: { sellingPrice: SELLING_PRICE_RIGHT_MESSAGE },
            });
        }

        if (role === "manager" || role === "cashier") {
            const allowed = req.allowedBranchId?.toString();
            if (!allowed || allowed !== value.branchId) {
                return fail(res, 403, "You can only add stock to your assigned branch");
            }
        }

        const viewer = viewerOf(req, "stock", "view");
        const data = await stockService.addStock({
            ...value, supplierId: value.supplierId || null, paidFromAccountId: value.paidFromAccountId || null,
            disabledFeatures: req.disabledFeatures,
            organizationId, userId, role, idempotencyKey: getIdempotencyKey(req), viewer,
        });

        const { replayed, ...all } = data;
        const rest = replayed && !maySee(viewer, all.batch) ? { batch: { _id: all.batch._id } } : all;
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "This stock in was already saved" : "Stock added successfully with batch tracking",
            replayed,
            data: { ...rest, replayed },
        });
    } catch (err) {
        return sendError(res, err, "addStock");
    }
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ── 2. getStockByBranch ────────────────────────────────────────────────────
// GET /stock — admin, manager, cashier
export const getStockByBranch = async (req, res) => {
    try {
        const { organizationId, role } = req.user;

        const filter = { organizationId };

        if (role === "admin") {
            if (req.query.branchId) {
                const branch = await Branch.findOne({ _id: req.query.branchId, organizationId, isActive: true });
                if (!branch) return fail(res, 400, "Invalid branch");
                filter.branchId = req.query.branchId;
            }
            // If branchId is not passed by admin, returns all stock across organization
        } else {
            const branchId = req.allowedBranchId;
            if (!branchId) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = branchId;
        }

        if (req.query.categoryId || (req.query.search && req.query.search.trim())) {
            const itemFilter = { organizationId, isActive: true };
            if (req.query.categoryId) {
                itemFilter.categoryId = req.query.categoryId;
            }
            if (req.query.search && req.query.search.trim()) {
                const escaped = req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const reg = new RegExp(escaped, "i");
                itemFilter.$or = [{ name: reg }, { sku: reg }];
            }
            const matchingItemIds = await Item.find(itemFilter).distinct("_id");
            filter.itemId = { $in: matchingItemIds };
        }

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        let query = Stock.find(filter)
            .populate({
                path: "itemId",
                select: "name sku unit pack costPrice sellingPrice reorderLevel isActive categoryId",
                populate: {
                    path: "categoryId",
                    select: "name",
                },
            })
            .populate("branchId", "name")
            .sort({ updatedAt: -1 });

        let stockDocs;
        let total = 0;

        if (isPaginated) {
            const aggMatch = {};
            if (organizationId) aggMatch.organizationId = new mongoose.Types.ObjectId(organizationId);
            if (filter.branchId) aggMatch.branchId = new mongoose.Types.ObjectId(filter.branchId);
            if (filter.itemId?.$in) aggMatch.itemId = { $in: filter.itemId.$in.map((id) => new mongoose.Types.ObjectId(id)) };

            const [stockDocsResult, count, statsAgg] = await Promise.all([
                query.skip(skip).limit(limit).lean(),
                Stock.countDocuments(filter),
                Stock.aggregate([
                    { $match: aggMatch },
                    {
                        $lookup: {
                            from: "items",
                            localField: "itemId",
                            foreignField: "_id",
                            as: "item",
                        },
                    },
                    { $unwind: "$item" },
                    {
                        $group: {
                            _id: null,
                            totalSKUs: { $sum: 1 },
                            totalStockValue: { $sum: { $multiply: ["$quantity", { $ifNull: ["$item.costPrice", 0] }] } },
                            criticalCount: {
                                $sum: {
                                    $cond: [
                                        {
                                            $or: [
                                                { $lte: ["$quantity", 0] },
                                                {
                                                    $and: [
                                                        { $gt: ["$item.reorderLevel", 0] },
                                                        { $lte: ["$quantity", { $multiply: ["$item.reorderLevel", 0.5] }] },
                                                    ],
                                                },
                                            ],
                                        },
                                        1,
                                        0,
                                    ],
                                },
                            },
                            lowCount: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $gt: ["$quantity", 0] },
                                                { $gt: ["$item.reorderLevel", 0] },
                                                { $gt: ["$quantity", { $multiply: ["$item.reorderLevel", 0.5] }] },
                                                { $lte: ["$quantity", "$item.reorderLevel"] },
                                            ],
                                        },
                                        1,
                                        0,
                                    ],
                                },
                            },
                        },
                    },
                ]),
            ]);

            stockDocs = stockDocsResult;
            total = count;
            const stats = statsAgg[0] || null;
            const totalSKUs = stats?.totalSKUs ?? total;
            const criticalCount = stats?.criticalCount ?? 0;
            const lowCount = stats?.lowCount ?? 0;

            const seeCost = await canSeeCost(req);
            const data = stockDocs
                .filter((s) => s.itemId)
                .map((s) => ({
                    ...stripWhen(!seeCost, stripStockRowCost, s),
                    isLowStock: s.quantity <= (s.itemId.reorderLevel ?? 0),
                }));

            return res.status(200).json({
                success: true,
                message: "Stock fetched successfully",
                data,
                pagination: formatPagination(total, page, limit),
                summary: {
                    totalSKUs,
                    // Stock value is at purchase cost: hidden without cost rights.
                    ...(seeCost ? { totalStockValue: round2(stats?.totalStockValue ?? 0) } : {}),
                    criticalCount,
                    lowCount,
                    healthyCount: Math.max(0, totalSKUs - criticalCount - lowCount),
                },
            });
        }

        stockDocs = await query.lean();

        const seeCost = await canSeeCost(req);
        const data = stockDocs
            .filter((s) => s.itemId)
            .map((s) => ({
                ...stripWhen(!seeCost, stripStockRowCost, s),
                isLowStock: s.quantity <= (s.itemId.reorderLevel ?? 0),
            }));

        return res.status(200).json({
            success: true,
            message: "Stock fetched successfully",
            data,
        });
    } catch (err) {
        console.error("getStockByBranch error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getStockMovementHistory ─────────────────────────────────────────────
// GET /stock/movements — admin, manager
export const getStockMovementHistory = async (req, res) => {
    try {
        const { organizationId, role } = req.user;

        const { error, value } = movementQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { limit, page } = value;
        const skip = (page - 1) * limit;
        const filter = { organizationId };

        // Manager and cashier: own branch only (query branchId ignored)
        if (role !== "admin") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (value.branchId) {
            filter.branchId = value.branchId;
        }

        if (value.itemId) filter.itemId = value.itemId;

        const [movements, total] = await Promise.all([
            StockMovement.find(filter)
                .populate("itemId",    "name sku unit")
                .populate("branchId",  "name")
                .populate("createdBy", "firstName lastName")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StockMovement.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Stock movement history fetched successfully",
            data:    stripWhen(!(await canSeeCost(req)), stripMovementCost, movements),
            pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
        });
    } catch (err) {
        console.error("getStockMovementHistory error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 4. getStockBatches ─────────────────────────────────────────────────────
// GET /stock/batches — admin, manager, cashier
export const getStockBatches = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { itemId, branchId, status } = req.query;

        const filter = { organizationId };
        if (itemId) filter.itemId = itemId;
        if (branchId) filter.branchId = branchId;
        if (status) filter.status = status;
        else filter.status = "active";

        // Manager and cashier: own branch only (query branchId ignored); no
        // branch assigned → 400, never the whole organization.
        if (role !== "admin") {
            const allowed = req.allowedBranchId?.toString();
            if (!allowed) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = allowed;
        }

        const batches = await StockBatch.find(filter)
            .populate("itemId", "name sku unit costPrice sellingPrice")
            .populate("branchId", "name")
            .sort({ createdAt: 1 })
            .lean();

        return res.status(200).json({
            success: true,
            message: "Stock batches fetched successfully",
            data: stripWhen(!(await canSeeCost(req)), stripBatchCost, batches),
        });
    } catch (err) {
        console.error("getStockBatches error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

