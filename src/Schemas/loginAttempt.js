import mongoose from "mongoose";

/**
 * Short-lived counters for wrong sign-in tries (services/loginLimitService.js).
 *
 * `_id` is the key itself, so one document per key is guaranteed by MongoDB's
 * built-in _id index: the atomic upserts are safe even before
 * `npm run migrate:indexes` has been run. Emails and addresses are only stored
 * as keyed hashes, and nothing about the password is stored.
 *
 *   pair:<email>:<address>    wrong tries for one email from one address
 *   email:<email>             wrong tries for one email from unknown addresses
 *   addr:<address>            wrong tries from one unknown address, any email
 *   known:<email>:<address>   this email signed in from this address (30 days)
 */
const loginAttemptSchema = new mongoose.Schema({
    _id: { type: String, required: true },
    count: { type: Number },
    startedAt: { type: Date },
    blockedUntil: { type: Date },
    lastTry: { type: String }, // id of the last try that was let through
    expiresAt: { type: Date, required: true }, // from here on the document counts as absent
}, { versionKey: false });

// Only cleans up: the service checks expiresAt itself, because MongoDB's
// clean-up runs about once a minute.
loginAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("LoginAttempt", loginAttemptSchema);
