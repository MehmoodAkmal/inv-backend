import mongoose from "mongoose";

export const EXPENSE_CATEGORIES = Object.freeze(["rent", "utilities", "transport", "maintenance", "supplies", "misc"]);

const expenseSchema = new mongoose.Schema({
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
    category: {
        type: String,
        required: true,
        enum: EXPENSE_CATEGORIES,
    },
    amount: {
        type: Number,
        required: true,
        min: 0.01,
    },
    description: {
        type: String,
        trim: true,
        default: null,
    },
    date: {
        type: Date,
        required: true,
        default: Date.now,
        // The date the expense actually occurred — may differ from createdAt
        // if the entry is made retroactively (e.g. entering last week's rent).
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
    },
    // Lock closed days. All three are optional with NO default, so old and
    // normal expenses never store them:
    //   afterDayClose   true when created/edited/deleted while its day was closed
    //   closedDayReason the owner's override reason for a locked past day
    //   closedDayBy     who made that override
    afterDayClose:   { type: Boolean },
    closedDayReason: { type: String, trim: true, maxlength: 300 },
    closedDayBy:     { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    // The money account the expense was paid from. Absent = the branch's
    // cash drawer. No default.
    moneyAccountId:  { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    // Idempotency-Key of POST /expenses and a fingerprint of what was asked for
    // (utils/requestKey.js). Optional, no default, no backfill.
    clientRequestId:   { type: String, trim: true },
    clientRequestHash: { type: String, select: false },
}, { timestamps: true });

// Primary reporting query: expenses for a branch within a date range
expenseSchema.index({ organizationId: 1, branchId: 1, date: -1 });

// One expense per Idempotency-Key per organization (partial: most have none).
expenseSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

const Expense = mongoose.model("Expense", expenseSchema);
export default Expense;
