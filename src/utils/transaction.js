import mongoose from "mongoose";

/**
 * AppError — an expected business-rule failure (bad input, not enough stock,
 * overpayment...). Services throw it; controllers turn it into a JSON response.
 * Throwing inside runInTransaction also aborts the transaction, so nothing
 * written before the failure is kept.
 */
export class AppError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     * @param {{ code?: string, field?: string, details?: object }} [opts] optional
     *   machine code (VALIDATION_ERROR | DUPLICATE | BUSINESS_RULE | DAY_CLOSED),
     *   the form field the message belongs to, and extra top-level keys for
     *   the response body (e.g. { day, canOverride }); all are added to the
     *   response when given.
     */
    constructor(status, message, { code, field, details } = {}) {
        super(message);
        this.name = "AppError";
        this.status = status;
        if (code) this.code = code;
        if (field) this.field = field;
        if (details) this.details = details;
    }
}

/**
 * Run `fn(session)` inside one MongoDB transaction.
 *
 * Every read and write inside `fn` must pass `{ session }`. If `fn` throws,
 * all of its writes are rolled back. Write conflicts between concurrent
 * requests (two cashiers selling the last unit) are retried automatically by
 * the driver, and the retry sees the other request's committed result.
 *
 * Requires a replica set (MongoDB Atlas always is one).
 */
export async function runInTransaction(fn) {
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await fn(session);
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/** Send an AppError as JSON, or a generic 500 for anything unexpected. */
export function sendError(res, err, label) {
    if (err instanceof AppError) {
        const body = { success: false, message: err.message };
        if (err.code) body.code = err.code;
        if (err.field) body.errors = { [err.field]: err.message };
        if (err.details) Object.assign(body, err.details);
        return res.status(err.status).json(body);
    }
    console.error(`${label} error:`, err);
    return res.status(500).json({ success: false, message: "An unexpected error occurred" });
}

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Read the optional Idempotency-Key header (offline POS and retries send it). */
export function getIdempotencyKey(req) {
    const key = req.get("Idempotency-Key");
    if (!key) return null;
    const trimmed = String(key).trim();
    if (!trimmed || trimmed.length > 100) return null;
    return trimmed;
}
