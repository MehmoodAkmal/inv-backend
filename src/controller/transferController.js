import joi from "joi";
import StockTransfer from "../Schemas/stockTransfer.js";
import * as transferService from "../services/transferService.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { getIdempotencyKey, sendError, AppError } from "../utils/transaction.js";
import { validateInput } from "../utils/validation.js";
import { qty, qtyOrZero } from "../utils/quantity.js";
import { canSeeCost, stripTransferCost, stripWhen } from "../utils/costVisibility.js";
import { objectId, fail, failValidation, assertId, resolveBranch, dateFilter, listQueryFields } from "../utils/controllerHelpers.js";
import { maySee, viewerOf } from "../utils/requestKey.js";

const sendSchema = joi.object({
    fromBranchId: objectId().optional(),
    toBranchId:   objectId().required(),
    items: joi.array().items(joi.object({
        itemId:   objectId().required(),
        quantity: qty().required(),
    })).min(1).unique("itemId").required()
        .messages({ "array.unique": "Each item can appear only once in a transfer" }),
    note: joi.string().max(500).optional().allow("", null),
});

const receiveSchema = joi.object({
    items: joi.array().items(joi.object({
        itemId:           objectId().required(),
        receivedQuantity: qtyOrZero().required(),
    })).unique("itemId").optional(),
    note: joi.string().max(500).optional().allow("", null),
});

const cancelSchema = joi.object({
    reason: joi.string().max(500).optional().allow("", null),
});

const listSchema = joi.object({
    ...listQueryFields,
    status: joi.string().valid("sent", "received", "cancelled").optional(),
});

const ownBranch = (req) => (req.user.role === "admin" ? null : req.allowedBranchId?.toString() || null);

// POST /transfers — send stock from one branch to another
export const sendTransfer = async (req, res) => {
    try {
        const { error, value } = validateInput(sendSchema, req.body);
        if (error) return failValidation(res, error);

        const fromBranchId = resolveBranch(req, value.fromBranchId, "send stock from");
        const viewer = viewerOf(req, "transfers", "view");
        const { transfer, replayed } = await transferService.sendTransfer({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            fromBranchId,
            toBranchId: value.toBranchId,
            items: value.items,
            note: value.note,
            idempotencyKey: getIdempotencyKey(req),
            viewer,
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Transfer already recorded" : "Stock sent",
            data: replayed && !maySee(viewer, { createdBy: transfer.sentBy, branchId: [transfer.fromBranchId, transfer.toBranchId] })
                ? { _id: transfer._id }
                : stripWhen(!(await canSeeCost(req)), stripTransferCost, transfer),
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "sendTransfer");
    }
};

// POST /transfers/:id/receive
export const receiveTransfer = async (req, res) => {
    try {
        assertId(req.params.id, "Transfer");
        const { error, value } = validateInput(receiveSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        if (req.user.role !== "admin" && !req.allowedBranchId) {
            return fail(res, 400, "No branch assigned to your account");
        }

        const transfer = await transferService.receiveTransfer({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            transferId: req.params.id,
            items: value.items ?? [],
            note: value.note,
            allowedBranchId: ownBranch(req),
        });
        return res.status(200).json({ success: true, message: "Transfer received", data: stripWhen(!(await canSeeCost(req)), stripTransferCost, transfer) });
    } catch (err) {
        return sendError(res, err, "receiveTransfer");
    }
};

// POST /transfers/:id/cancel
export const cancelTransfer = async (req, res) => {
    try {
        assertId(req.params.id, "Transfer");
        const { error, value } = validateInput(cancelSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        if (req.user.role !== "admin" && !req.allowedBranchId) {
            return fail(res, 400, "No branch assigned to your account");
        }

        const transfer = await transferService.cancelTransfer({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            transferId: req.params.id,
            reason: value.reason,
            allowedBranchId: ownBranch(req),
        });
        return res.status(200).json({ success: true, message: "Transfer cancelled; stock returned", data: stripWhen(!(await canSeeCost(req)), stripTransferCost, transfer) });
    } catch (err) {
        return sendError(res, err, "cancelTransfer");
    }
};

// GET /transfers — filters: status, branchId (either side), startDate, endDate, page, limit
export const getTransfers = async (req, res) => {
    try {
        const { error, value } = listSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const filter = { organizationId: req.user.organizationId };
        let branchId = value.branchId;
        if (req.user.role !== "admin") {
            branchId = resolveBranch(req, value.branchId, "view transfers of");
        }
        if (branchId) filter.$or = [{ fromBranchId: branchId }, { toBranchId: branchId }];
        if (value.status) filter.status = value.status;
        const created = dateFilter(value.startDate, value.endDate);
        if (created) filter.createdAt = created;

        const { page, limit, skip } = getPaginationParams(req.query, { paginateByDefault: true });
        const [data, total] = await Promise.all([
            StockTransfer.find(filter)
                .select("-items.batchAllocations")
                .populate("fromBranchId", "name")
                .populate("toBranchId", "name")
                .populate("sentBy", "firstName lastName")
                .populate("receivedBy", "firstName lastName")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StockTransfer.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Transfers fetched successfully",
            data: stripWhen(!(await canSeeCost(req)), stripTransferCost, data),
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getTransfers");
    }
};

// GET /transfers/:id
export const getTransferById = async (req, res) => {
    try {
        assertId(req.params.id, "Transfer");
        const transfer = await StockTransfer.findOne({ _id: req.params.id, organizationId: req.user.organizationId })
            .populate("fromBranchId", "name")
            .populate("toBranchId", "name")
            .populate("sentBy", "firstName lastName")
            .populate("receivedBy", "firstName lastName")
            .populate("cancelledBy", "firstName lastName")
            .lean();
        if (!transfer) throw new AppError(404, "Transfer not found");

        const own = ownBranch(req);
        if (req.user.role !== "admin") {
            if (!own) return fail(res, 400, "No branch assigned to your account");
            const sides = [transfer.fromBranchId?._id, transfer.toBranchId?._id].map((b) => b?.toString());
            if (!sides.includes(own)) return fail(res, 404, "Transfer not found");
        }

        return res.status(200).json({ success: true, message: "Transfer fetched successfully", data: stripWhen(!(await canSeeCost(req)), stripTransferCost, transfer) });
    } catch (err) {
        return sendError(res, err, "getTransferById");
    }
};
