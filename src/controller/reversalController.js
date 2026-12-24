import joi from "joi";
import { getIdempotencyKey, sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { qty } from "../utils/quantity.js";
import { reversePayment as undoPayment } from "../services/paymentReversalService.js";
import * as stockReversal from "../services/stockReversalService.js";

/** Undo a wrong entry, owner only (plans/phase-12-contract.md). */

const SHORT = "Give a reason (at least 3 letters)";
const reason = () => joi.string().trim().min(3).max(200).required().messages({
    "any.required": SHORT, "string.empty": SHORT, "string.min": SHORT, "string.base": SHORT,
    "string.max": "The reason can be at most 200 letters",
});
export const undoReasonSchema = joi.object({ reason: reason() });
const stockInSchema = joi.object({ reason: reason(), quantity: qty().optional().allow(null) });

const reply = (res, message, { replayed, ...data }) => res.status(200).json({
    success: true, message, data, ...(replayed ? { replayed: true } : {}),
});

// POST /payments/:entryId/reverse { reason }
export const reversePayment = async (req, res) => {
    try {
        const { error, value } = validateInput(undoReasonSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const out = await undoPayment({
            organizationId: req.user.organizationId, userId: req.user.id, entryId: req.params.entryId,
            reason: value.reason, idempotencyKey: getIdempotencyKey(req),
        });
        return reply(res, "Payment undone", out);
    } catch (err) {
        return sendError(res, err, "reversePayment");
    }
};

// POST /stock/batches/:batchId/reverse { reason, quantity? }
export const reverseStockIn = async (req, res) => {
    try {
        const { error, value } = validateInput(stockInSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const out = await stockReversal.reverseStockIn({
            organizationId: req.user.organizationId, userId: req.user.id, batchId: req.params.batchId,
            reason: value.reason, quantity: value.quantity ?? null, idempotencyKey: getIdempotencyKey(req),
        });
        return reply(res, "Stock in undone", out);
    } catch (err) {
        return sendError(res, err, "reverseStockIn");
    }
};

// GET /stock/batches/:batchId/reverse-check
export const getStockInReverseCheck = async (req, res) => {
    try {
        const data = await stockReversal.reverseCheck({
            organizationId: req.user.organizationId, batchId: req.params.batchId,
        });
        return reply(res, "Stock in checked", data);
    } catch (err) {
        return sendError(res, err, "getStockInReverseCheck");
    }
};
