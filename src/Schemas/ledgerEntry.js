import mongoose from "mongoose";

const ledgerEntrySchema = new mongoose.Schema({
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
    customerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Customer",
        required: true,
    },
    type: {
        type: String,
        required: true,
        enum: ["sale", "payment", "return", "writeoff", "writeoff_reversal", "payment_reversal"],
        // "sale"    — customer received goods on credit; their balance increases
        // "payment" — customer paid some or all of what they owe; balance decreases
        // "return"  — customer returned goods from a credit sale; balance decreases
        // "writeoff" — owner gave up the debt (CustomerWriteOff); balance decreases, no cash
        // "writeoff_reversal" — that write-off was reversed; balance increases
        // "payment_reversal" — a wrong payment was undone (reversesEntryId); balance increases
    },
    amount: {
        type: Number,
        required: true,
        min: 0,
        // Always a positive number. Direction is conveyed by `type`, not sign.
        // This keeps aggregations (total sales on credit, total payments received)
        // unambiguous — same convention as StockMovement.quantity.
    },
    balanceAfter: {
        type: Number,
        required: true,
        // Snapshot of Customer.currentBalance immediately after this entry was
        // applied. Enables accurate point-in-time statement reconstruction even
        // if the customer's current balance changes later. Never recomputed.
    },
    referenceSaleId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Sale",
        default: null,
        // Set when type is "sale" (links to the originating Sale document) or
        // when a payment is applied against a specific outstanding sale.
        // null is valid for general (unallocated) payments.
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
    referenceReturnId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SaleReturn",
        default: null,
        // Set when type is "return".
    },
    referenceWriteOffId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "CustomerWriteOff",
        default: undefined,
        // Set when type is "writeoff" or "writeoff_reversal".
    },
    clientRequestId: {
        type: String,
        trim: true,
        // From the Idempotency-Key header on POST /payments, so a retried
        // payment is recorded once.
    },
    // Fingerprint of the details sent with the key (utils/requestKey.js). Older records have none.
    clientRequestHash: { type: String, select: false },
    atSale: {
        type: Boolean,
        default: undefined,
        // true on the "payment" entry written by a credit sale for the amount
        // paid up front. That cash is already in Sale.amountPaid, so the day
        // close counts it with the sales, not as a customer payment.
        // Entries written before this field existed are recognised by
        // referenceSaleId + note "Partial payment at time of sale" + no
        // clientRequestId (see services/dayCloseService.js).
    },
    afterDayClose: {
        type: Boolean,
        // true when written after the branch's day was already closed (see
        // DayCloseChange). No default: old and normal entries stay without it.
    },
    moneyAccountId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Account",
        // "payment" entries: the money account the customer paid into.
        // Absent = the branch's cash drawer. Set at create time only (this
        // collection is immutable). No default.
        // "payment_reversal" entries: the same account the payment went into.
    },
    // On a "payment_reversal": the payment it undoes. Absent on every other entry.
    reversesEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "LedgerEntry" },
    // On a "payment" that was undone, set once by its reversal (see the guard
    // below). Absent on every other entry; no defaults.
    reversedAt:      { type: Date },
    reversedBy:      { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reversalReason:  { type: String, trim: true },
    reversalEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "LedgerEntry" },
}, { timestamps: true }); // createdAt is the canonical transaction timestamp

// Customer statement query: "show full ledger for customer X, newest first"
ledgerEntrySchema.index({ organizationId: 1, customerId: 1, createdAt: -1 });

// Day close and branch payment lists: entries of branch B in a time range
// (type is filtered after the scan; it has only a few values).
ledgerEntrySchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });

ledgerEntrySchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

// ── Immutability guards ────────────────────────────────────────────────────
// LedgerEntry is a permanent financial audit trail. Any post-creation
// mutation would corrupt the integrity of customer statements and balance
// history. Block all update and delete paths at the Mongoose middleware level.
//
// The one exception marks a payment as undone, once:
//
//   LedgerEntry.updateOne(
//       { _id, organizationId, type: "payment", reversedAt: { $exists: false } },
//       { $set: { reversedAt, reversedBy, reversalReason, reversalEntryId } },
//       { markReversed: true, timestamps: false, session },
//   )
//
// Exactly this filter and exactly these four fields: amount, balance, account
// and date can never change, and a mark is never removed or replaced.

const IMMUTABLE_ERROR = "LedgerEntry records are immutable and cannot be modified or deleted.";

const MARK_FIELDS = ["reversalEntryId", "reversalReason", "reversedAt", "reversedBy"];

function isReversalMark(query) {
    const { markReversed, upsert } = query.getOptions();
    if (markReversed !== true || upsert) return false;
    const { _id, type, reversedAt } = query.getFilter();
    if (!mongoose.isValidObjectId(_id) || type !== "payment" || reversedAt?.$exists !== false) return false;
    const update = query.getUpdate();
    return Object.keys(update).join() === "$set"
        && Object.keys(update.$set).sort().join() === MARK_FIELDS.join()
        && Object.values(update.$set).every(Boolean);
}

ledgerEntrySchema.pre("updateOne", function () {
    if (!isReversalMark(this)) throw new Error(IMMUTABLE_ERROR);
});

for (const hook of ["findOneAndUpdate", "updateMany"]) {
    ledgerEntrySchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}

for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    ledgerEntrySchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}

const LedgerEntry = mongoose.model("LedgerEntry", ledgerEntrySchema);
export default LedgerEntry;
