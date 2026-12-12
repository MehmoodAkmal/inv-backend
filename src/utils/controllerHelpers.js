import mongoose from "mongoose";
import joi from "joi";
import { AppError } from "./transaction.js";
import { joiFieldErrors } from "./validation.js";

export const objectId = () => joi.string().hex().length(24);

export const fail = (res, status, message, extra = {}) =>
    res.status(status).json({ success: false, message, ...extra });

/** 400 for a joi error: same `message` as before, plus `code` and a per-field `errors` map. */
export const failValidation = (res, joiError, prefix = "") =>
    fail(res, 400, joiError.message, { code: "VALIDATION_ERROR", errors: joiFieldErrors(joiError, prefix) });

/** Throw 404 for a malformed :id instead of letting Mongoose throw a CastError (500). */
export function assertId(id, label = "Record") {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, `${label} not found`);
}

/**
 * The branch a request acts on.
 * - owner (admin): the requested branch (required).
 * - manager/cashier: always their own branch; asking for another one is 403.
 */
export function resolveBranch(req, requestedBranchId, actionLabel = "act on") {
    if (req.user.role === "admin") {
        if (!requestedBranchId) throw new AppError(400, "branchId is required");
        return requestedBranchId.toString();
    }
    const own = req.allowedBranchId?.toString();
    if (!own) throw new AppError(400, "No branch assigned to your account");
    if (requestedBranchId && requestedBranchId.toString() !== own) {
        throw new AppError(403, `You can only ${actionLabel} your own branch`);
    }
    return own;
}

/** createdAt filter from optional startDate/endDate (endDate covers the whole day, UTC). */
export function dateFilter(startDate, endDate) {
    if (!startDate && !endDate) return null;
    const f = {};
    if (startDate) f.$gte = new Date(startDate);
    if (endDate) {
        const e = new Date(endDate);
        e.setUTCHours(23, 59, 59, 999);
        f.$lte = e;
    }
    return f;
}

/** Common list query fields: status, branchId, startDate, endDate, page, limit. */
export const listQueryFields = {
    branchId:  objectId().optional(),
    startDate: joi.date().iso().optional(),
    endDate:   joi.date().iso().optional(),
    page:      joi.any().optional(),
    limit:     joi.any().optional(),
    paginate:  joi.any().optional(),
    all:       joi.any().optional(),
};
