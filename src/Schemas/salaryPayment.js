import mongoose from "mongoose";

/**
 * One cash payout inside a month's salary record. `amount` on the parent is
 * the running total of these (kept for reports and month close); the
 * entries record WHEN, FROM WHICH BRANCH and BY WHOM each payout was made,
 * so the day close can subtract salary paid from that branch's drawer on
 * that day.
 *
 * legacy: true marks the single entry back-filled from a record created
 * before payments[] existed (amount = old total, paidAt = old paidOn). The
 * day close skips legacy entries: their real payout time is unknown.
 */
const salaryPayoutSchema = new mongoose.Schema({
    // Positive = a payout; negative = a reversal of an earlier payout (kind
    // "reversal"). Never 0.
    amount:    { type: Number, required: true, validate: { validator: (v) => v !== 0, message: "amount must not be 0" } },
    paidAt:    { type: Date, required: true },
    branchId:  { type: mongoose.Schema.Types.ObjectId, ref: "Branch" },  // absent on legacy entries
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },    // absent on legacy entries
    note:      { type: String, trim: true, default: null },
    legacy:    { type: Boolean, default: undefined },
    // true when paid out after the branch's day was already closed (see
    // DayCloseChange). No default: old and normal payouts stay without it.
    afterDayClose: { type: Boolean },
    // The money account this payout came from. Absent = the branch's cash
    // drawer (legacy entries never have it). No default.
    moneyAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    // "bonus" = paid above the monthly salary on purpose; "reversal" = a
    // negative entry that undoes entry `reversesIndex`. Absent = a normal payout.
    kind: { type: String, enum: ["bonus", "reversal"] },
    reversesIndex: { type: Number, min: 0 },
    // Set once on a payout that has been reversed (the ledger entry itself is
    // never changed; the reversal is a new entry).
    reversedAt: { type: Date },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reversalReason: { type: String, trim: true },
    // Idempotency-Key of the POST /salary that made this payout and a
    // fingerprint of what was asked for (utils/requestKey.js). No unique
    // index: it can't stop a repeat inside one document, so the key is
    // checked in the transaction.
    clientRequestId:   { type: String, trim: true },
    clientRequestHash: { type: String, select: false },
}, { _id: false });

const salaryPaymentSchema = new mongoose.Schema({
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
    },
    branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        required: true,
    },
    employeeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
    },
    month: {
        type: String,
        required: true,
        match: [/^\d{4}-(0[1-9]|1[0-2])$/, "month must be in YYYY-MM format"],
        // e.g. "2026-08". Stored as a string rather than a Date so that
        // "August 2026" is always unambiguous — no time zone drift, no
        // need to normalise to first-of-month before querying.
    },
    amount: {
        type: Number,
        required: true,
        min: 0,
        // Net amount paid (payouts minus reversals); can be 0 after a full reversal.
        // Actual amount paid — may be partial, full, or include bonus.
        // Does not need to equal Employee.monthlySalary.
        // On upsert (follow-up partial payment), the controller adds to
        // this field rather than replacing it, so it accumulates.
    },
    paidOn: {
        type: Date,
        required: true,
        default: Date.now,
    },
    status: {
        type: String,
        required: true,
        enum: ["paid", "partial", "pending"],
        default: "paid",
    },
    note: {
        type: String,
        trim: true,
        default: null,
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
    },
    payments: {
        type: [salaryPayoutSchema],
        // undefined (not []) so records written before this field existed
        // stay without it: the legacy back-fill matches
        // { payments: { $exists: false } } and must not race a default [].
        default: undefined,
    },
}, { timestamps: true });

// One record per employee per month — follow-up payments update this
// document rather than inserting a duplicate row.
salaryPaymentSchema.index({ organizationId: 1, employeeId: 1, month: 1 }, { unique: true });

// Day close: salary paid out from branch B on local day D. Multikey on the
// same array (allowed), queried with $elemMatch on branchId + paidAt range so
// both bounds apply to one entry. Records without payments[] (legacy) are
// not indexed under any branch and so cost nothing here.
salaryPaymentSchema.index({ organizationId: 1, "payments.branchId": 1, "payments.paidAt": 1 });

const SalaryPayment = mongoose.model("SalaryPayment", salaryPaymentSchema);
export default SalaryPayment;
