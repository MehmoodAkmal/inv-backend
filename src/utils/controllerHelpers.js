import mongoose from "mongoose";
import joi from "joi";
import { AppError } from "./transaction.js";
import { joiFieldErrors } from "./validation.js";
import { addDays, localMidnight } from "./period.js";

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

/**
 * joi rule for a startDate / endDate in a query. The text is checked but kept
 * as typed (raw), because dayRange needs to know a plain day from a full time.
 */
export const queryDate = () => joi.date().iso().raw();

const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * { start, end } from a queryDate() pair; `end` is EXCLUSIVE, a missing side is
 * undefined. A plain YYYY-MM-DD is that whole day in the business time zone; a
 * full ISO time is that exact moment (an end time itself is still included).
 */
export function dayRange(startDate, endDate) {
    const range = {};
    if (startDate) range.start = PLAIN_DAY.test(startDate) ? localMidnight(startDate) : new Date(startDate);
    if (endDate) {
        range.end = PLAIN_DAY.test(endDate)
            ? localMidnight(addDays(endDate, 1))
            : new Date(new Date(endDate).getTime() + 1);
    }
    return range;
}

/** Mongo condition on a date field for dayRange(), or null without dates. */
export function dateFilter(startDate, endDate) {
    const { start, end } = dayRange(startDate, endDate);
    if (!start && !end) return null;
    return { ...(start ? { $gte: start } : {}), ...(end ? { $lt: end } : {}) };
}

/** Common list query fields: status, branchId, startDate, endDate, page, limit. */
export const listQueryFields = {
    branchId:  objectId().optional(),
    startDate: queryDate().optional(),
    endDate:   queryDate().optional(),
    page:      joi.any().optional(),
    limit:     joi.any().optional(),
    paginate:  joi.any().optional(),
    all:       joi.any().optional(),
};
