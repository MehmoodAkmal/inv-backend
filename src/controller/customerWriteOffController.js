import { AppError, getIdempotencyKey, sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { createWriteOffSchema, listWriteOffsSchema, reverseWriteOffSchema } from "../validation/customerWriteOff.js";
import * as writeOffs from "../services/customerWriteOffService.js";

// POST /customers/:id/write-off { amount, reason } + Idempotency-Key (required) — owner
export const createWriteOff = async (req, res) => {
    try {
        const { error, value } = validateInput(createWriteOffSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const idempotencyKey = getIdempotencyKey(req);
        if (!idempotencyKey) {
            throw new AppError(400, "An Idempotency-Key header is required to write off a balance",
                { code: "VALIDATION_ERROR", field: "idempotencyKey" });
        }
        const { writeOff, currentBalance, replayed } = await writeOffs.createWriteOff({
            organizationId: req.user.organizationId, userId: req.user.id, customerId: req.params.id, input: value, idempotencyKey,
        });
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "This write-off was already recorded" : "Balance written off",
            data: { writeOff, currentBalance, replayed },
        });
    } catch (err) {
        return sendError(res, err, "createWriteOff");
    }
};

// POST /write-offs/:id/reverse { reason } — owner
export const reverseWriteOff = async (req, res) => {
    try {
        const { error, value } = validateInput(reverseWriteOffSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const { writeOff, currentBalance } = await writeOffs.reverseWriteOff({
            organizationId: req.user.organizationId, userId: req.user.id, id: req.params.id, reason: value.reason,
        });
        return res.status(200).json({ success: true, message: "Write-off reversed", data: { writeOff, currentBalance } });
    } catch (err) {
        return sendError(res, err, "reverseWriteOff");
    }
};

// GET /write-offs?from&to&status&customerId&page&limit — owner
export const listWriteOffs = async (req, res) => {
    try {
        const { error, value } = validateInput(listWriteOffsSchema, req.query ?? {});
        if (error) return failValidation(res, error);
        const data = await writeOffs.listWriteOffs({ organizationId: req.user.organizationId, ...value });
        return res.status(200).json({ success: true, message: "Write-offs fetched", data });
    } catch (err) {
        return sendError(res, err, "listWriteOffs");
    }
};

// GET /write-offs/:id — owner
export const getWriteOff = async (req, res) => {
    try {
        const data = await writeOffs.getWriteOff({ organizationId: req.user.organizationId, id: req.params.id });
        return res.status(200).json({ success: true, message: "Write-off fetched", data });
    } catch (err) {
        return sendError(res, err, "getWriteOff");
    }
};
