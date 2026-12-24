import joi from "joi";
import StockAdjustment, { ADJUSTMENT_REASONS } from "../Schemas/stockAdjustment.js";
import * as adjustmentService from "../services/adjustmentService.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { sendError, AppError, getIdempotencyKey } from "../utils/transaction.js";
import { validateInput } from "../utils/validation.js";
import { maySee, viewerOf } from "../utils/requestKey.js";
import { qtySigned } from "../utils/quantity.js";
import { canSeeCost, stripAdjustmentCost, stripWhen } from "../utils/costVisibility.js";
import { objectId, fail, failValidation, assertId, resolveBranch, dateFilter, listQueryFields } from "../utils/controllerHelpers.js";

const createSchema = joi.object({
    branchId:       objectId().optional(),
    itemId:         objectId().required(),
    quantityChange: qtySigned().required(),
    reason: joi.string().valid(...ADJUSTMENT_REASONS).required(),
    note: joi.string().trim().max(500).when("reason", {
        is: "other",
        then: joi.required().messages({ "any.required": "A note is required when the reason is \"other\"" }),
        otherwise: joi.optional().allow("", null),
    }),
});

const rejectSchema = joi.object({
    reason: joi.string().max(500).optional().allow("", null),
});

const listSchema = joi.object({
    ...listQueryFields,
    status: joi.string().valid("pending", "applied", "rejected").optional(),
    itemId: objectId().optional(),
    reason: joi.string().valid(...ADJUSTMENT_REASONS).optional(),
});

// POST /stock/adjustments
export const createAdjustment = async (req, res) => {
    try {
        const { error, value } = validateInput(createSchema, req.body);
        if (error) return failValidation(res, error);

        const branchId = resolveBranch(req, value.branchId, "adjust stock of");
        const viewer = viewerOf(req, "adjustments", "view");
        const { adjustment, replayed } = await adjustmentService.createAdjustment({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            role: req.user.role,
            branchId,
            itemId: value.itemId,
            quantityChange: value.quantityChange,
            reason: value.reason,
            note: value.note,
            idempotencyKey: getIdempotencyKey(req),
            viewer,
        });

        if (replayed) {
            return res.status(200).json({
                success: true,
                message: "Adjustment already saved",
                data: maySee(viewer, adjustment)
                    ? stripWhen(!(await canSeeCost(req)), stripAdjustmentCost, adjustment)
                    : { _id: adjustment._id },
                replayed: true,
            });
        }

        const pending = adjustment.status === "pending";
        return res.status(201).json({
            success: true,
            message: pending
                ? "Adjustment saved and waiting for the owner's approval"
                : "Stock adjusted",
            data: stripWhen(!(await canSeeCost(req)), stripAdjustmentCost, adjustment),
        });
    } catch (err) {
        return sendError(res, err, "createAdjustment");
    }
};

// POST /stock/adjustments/:id/approve — owner only
export const approveAdjustment = async (req, res) => {
    try {
        assertId(req.params.id, "Adjustment");
        const adjustment = await adjustmentService.approveAdjustment({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            adjustmentId: req.params.id,
        });
        return res.status(200).json({ success: true, message: "Adjustment approved and applied", data: adjustment });
    } catch (err) {
        return sendError(res, err, "approveAdjustment");
    }
};

// POST /stock/adjustments/:id/reject — owner only
export const rejectAdjustment = async (req, res) => {
    try {
        assertId(req.params.id, "Adjustment");
        const { error, value } = validateInput(rejectSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const adjustment = await adjustmentService.rejectAdjustment({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            adjustmentId: req.params.id,
            reason: value.reason,
        });
        return res.status(200).json({ success: true, message: "Adjustment rejected", data: adjustment });
    } catch (err) {
        return sendError(res, err, "rejectAdjustment");
    }
};

// GET /stock/adjustments — filters: status, branchId, itemId, reason, startDate, endDate, page, limit
export const getAdjustments = async (req, res) => {
    try {
        const { error, value } = listSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const filter = { organizationId: req.user.organizationId };
        const branchId = req.user.role === "admin"
            ? value.branchId
            : resolveBranch(req, value.branchId, "view adjustments of");
        if (branchId) filter.branchId = branchId;
        if (value.status) filter.status = value.status;
        if (value.itemId) filter.itemId = value.itemId;
        if (value.reason) filter.reason = value.reason;
        const created = dateFilter(value.startDate, value.endDate);
        if (created) filter.createdAt = created;

        const { page, limit, skip } = getPaginationParams(req.query, { paginateByDefault: true });
        const [data, total] = await Promise.all([
            StockAdjustment.find(filter)
                .populate("branchId", "name")
                .populate("itemId", "name sku unit")
                .populate("createdBy", "firstName lastName")
                .populate("approvedBy", "firstName lastName")
                .populate("rejectedBy", "firstName lastName")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StockAdjustment.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Adjustments fetched successfully",
            data: stripWhen(!(await canSeeCost(req)), stripAdjustmentCost, data),
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getAdjustments");
    }
};

// GET /stock/adjustments/:id
export const getAdjustmentById = async (req, res) => {
    try {
        assertId(req.params.id, "Adjustment");
        const filter = { _id: req.params.id, organizationId: req.user.organizationId };
        if (req.user.role !== "admin") filter.branchId = resolveBranch(req, null);
        const adjustment = await StockAdjustment.findOne(filter)
            .populate("branchId", "name")
            .populate("itemId", "name sku unit")
            .populate("createdBy", "firstName lastName")
            .populate("approvedBy", "firstName lastName")
            .populate("rejectedBy", "firstName lastName")
            .lean();
        if (!adjustment) throw new AppError(404, "Adjustment not found");
        return res.status(200).json({ success: true, message: "Adjustment fetched successfully", data: stripWhen(!(await canSeeCost(req)), stripAdjustmentCost, adjustment) });
    } catch (err) {
        return sendError(res, err, "getAdjustmentById");
    }
};
