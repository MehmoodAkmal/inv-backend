import mongoose from "mongoose";

/**
 * A money change that touched a day which was already closed (pending or
 * approved close) for one branch. Append-only audit log, read by the close
 * record ("lateChanges") and the day close history.
 *
 *   date        the affected business-local day "YYYY-MM-DD" (Asia/Karachi),
 *               same format as DayClose.date
 *   closeId     the DayClose that was closed when the change was made
 *   closeStatus that close's status at the time ("pending" | "approved";
 *               closes without a status count as "approved")
 *   kind/action what changed (an expense edit moving between two closed days
 *               writes one row per affected day)
 *   refId       the changed record (Expense, LedgerEntry, SupplierLedger,
 *               SalaryPayment, SaleReturn). Kept after a delete.
 *   amount      the amount of the record (always positive)
 *   cashEffect  signed effect on that day's drawer: + cash in (customer
 *               payment, a smaller or deleted expense), − cash out
 *               (payment_reversal: a wrong customer payment undone)
 *   before/after expense edits and deletes only: { amount, date }
 *   override/reason  owner override of a locked past day (reason 3–300 chars)
 *
 * Only rows with createdAt > close.closedAt count for a close (a row logged
 * before a re-close is already inside the re-counted figures).
 *
 * Immutable: no update or delete paths (same guards as SupplierLedger).
 */
const DAY_FORMAT = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const DAY_CLOSE_CHANGE_KINDS = [
    "expense", "customer_payment", "supplier_payment", "stock_in_payment", "salary", "return",
    "payment_reversal",
];
export const DAY_CLOSE_CHANGE_ACTIONS = ["create", "edit", "delete"];

const snapshotSchema = new mongoose.Schema({
    amount: { type: Number, min: 0 },
    date:   { type: Date },
}, { _id: false });

const dayCloseChangeSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    date: {
        type: String,
        required: true,
        match: [DAY_FORMAT, "date must be in YYYY-MM-DD format"],
    },
    closeId:     { type: mongoose.Schema.Types.ObjectId, ref: "DayClose", required: true },
    closeStatus: { type: String, required: true, enum: ["pending", "approved"] },
    kind:        { type: String, required: true, enum: DAY_CLOSE_CHANGE_KINDS },
    action:      { type: String, required: true, enum: DAY_CLOSE_CHANGE_ACTIONS },
    refId:       { type: mongoose.Schema.Types.ObjectId, required: true },
    amount:      { type: Number, required: true, min: 0 },
    cashEffect:  { type: Number, required: true },
    before:      { type: snapshotSchema, default: undefined },
    after:       { type: snapshotSchema, default: undefined },
    override:    { type: Boolean, default: false },
    reason:      { type: String, trim: true, maxlength: 300, default: null },
    createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: true });

// Close record and month history: changes of branch B (or all branches of
// the org) on one day or a date range. The org-only form scans the branch
// key fully but stays bounded by organizationId and the date range.
dayCloseChangeSchema.index({ organizationId: 1, branchId: 1, date: 1 });

const IMMUTABLE_ERROR = "DayCloseChange records are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    dayCloseChangeSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    dayCloseChangeSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["validate", "save"]) {
    dayCloseChangeSchema.pre(hook, function () {
        if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    });
}

const DayCloseChange = mongoose.model("DayCloseChange", dayCloseChangeSchema);
export default DayCloseChange;
