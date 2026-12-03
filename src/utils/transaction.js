import mongoose from "mongoose";

/**
 * AppError — an expected business-rule failure (bad input, not enough stock,
 * overpayment...). Services throw it; controllers turn it into a JSON response.
 * Throwing inside runInTransaction also aborts the transaction, so nothing
 * written before the failure is kept.
 */
export class AppError extends Error {
    constructor(status, message) {
        super(message);
        this.name = "AppError";
        this.status = status;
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
        return res.status(err.status).json({ success: false, message: err.message });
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
