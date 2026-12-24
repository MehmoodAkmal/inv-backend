import mongoose from "mongoose";

/**
 * What we owe a supplier, entry by entry (permanent audit trail, like the
 * customer LedgerEntry).
 *   opening  — balance owed when the supplier was added       (balance up)
 *   purchase — stock received from the supplier (qty × cost)  (balance up)
 *   payment  — money paid to the supplier                     (balance down)
 *   purchase_reversal — a wrong stock in was undone, no cash  (balance down)
 * amount is always positive; the direction comes from `type`.
 * balanceAfter is the supplier's currentBalance right after this entry.
 */
const supplierLedgerSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    supplierId:     { type: mongoose.Schema.Types.ObjectId, ref: "Supplier", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null }, // null for "opening"
    type:           { type: String, required: true, enum: ["purchase", "payment", "opening", "purchase_reversal"] },
    amount:         { type: Number, required: true, min: 0 },
    balanceAfter:   { type: Number, required: true },
    refType:        { type: String, trim: true, default: null }, // e.g. "StockBatch"
    refId:          { type: mongoose.Schema.Types.ObjectId, default: null },
    note:           { type: String, trim: true, default: null },
    createdBy:      { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    clientRequestId: { type: String, trim: true }, // Idempotency-Key of POST /suppliers/:id/payments
    // Fingerprint of the details sent with the key (utils/requestKey.js). Older records have none.
    clientRequestHash: { type: String, select: false },
    // true when written after the branch's day was already closed (see
    // DayCloseChange). No default: old and normal entries stay without it.
    afterDayClose:  { type: Boolean },
    // "payment" entries (incl. the part paid at stock in): the money account
    // the supplier was paid from. Absent = the branch's cash drawer. Set at
    // create time only (immutable collection). No default.
    moneyAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    // The purchase bill of a "purchase", its "payment" or a "purchase_reversal".
    // Absent = not on a bill. Set at create time only, so the bill's _id is made
    // first. No default, no index: rows are read by supplier.
    purchaseId:     { type: mongoose.Schema.Types.ObjectId, ref: "Purchase" },
}, { timestamps: true });

supplierLedgerSchema.index({ organizationId: 1, supplierId: 1, createdAt: -1 });
// Day close: supplier payments (incl. the part paid at stock in) made from
// branch B in a time range. Equality on type before the createdAt range.
supplierLedgerSchema.index({ organizationId: 1, branchId: 1, type: 1, createdAt: -1 });
supplierLedgerSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

const IMMUTABLE_ERROR = "SupplierLedger records are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    supplierLedgerSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    supplierLedgerSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["validate", "save"]) {
    supplierLedgerSchema.pre(hook, function () {
        if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    });
}

const SupplierLedger = mongoose.model("SupplierLedger", supplierLedgerSchema);
export default SupplierLedger;
