import mongoose from "mongoose";
import { toPaisa } from "./journalEntry.js";

/**
 * CustomerWriteOff: the owner gives up a customer's unpaid balance (bad debt)
 * (plans/customer-write-off.md section 2.1). It is the source document of a
 * journal entry with sourceType "customer_writeoff" and postingKey
 * `wo:<_id>`. The customer statement lines live in LedgerEntry
 * (types "writeoff" / "writeoff_reversal", referenceWriteOffId).
 *
 * - `amount` is rupees, whole paisa, 0.01 .. 1e9.
 * - `branchId` is a snapshot of Customer.branchId at write time, so the
 *   posting rule and repost stay exact.
 * - Immutable except ONE guarded transition done by the service:
 *   updateOne({ _id, organizationId, status: "active" }, { $set: { status:
 *   "reversed", reversedAt, reversedBy, reversalReason } }). Deletes are blocked.
 * - createdAt only, no updatedAt.
 */

export const WRITEOFF_STATUSES = Object.freeze(["active", "reversed"]);
export const WRITEOFF_MAX_AMOUNT = 1e9;

const REVERSE_FIELDS = new Set(["status", "reversedAt", "reversedBy", "reversalReason"]);
const IMMUTABLE_ERROR = "CustomerWriteOff records are immutable except for the active to reversed transition, and cannot be deleted.";

const customerWriteOffSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true },
    // Snapshot of the customer name at write time.
    customerName: { type: String, trim: true, maxlength: 200 },
    // Snapshot of Customer.branchId at write time.
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    amount: { type: Number, required: true, min: 0.01, max: WRITEOFF_MAX_AMOUNT },
    reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 200 },
    balanceBefore: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    status: { type: String, required: true, enum: WRITEOFF_STATUSES, default: "active" },
    reversedAt: { type: Date },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reversalReason: { type: String, trim: true, minlength: 3, maxlength: 300 },
    idempotencyKey: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    // sha256 of customerId|paisa|reason, computed by the service.
    fingerprint: { type: String, required: true, trim: true, maxlength: 128 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Replay by Idempotency-Key.
customerWriteOffSchema.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true });
// Customer's write-offs, newest first.
customerWriteOffSchema.index({ organizationId: 1, customerId: 1, _id: -1 });
// Org list, repost window, plRecon, orphan check.
customerWriteOffSchema.index({ organizationId: 1, createdAt: -1, _id: -1 });

customerWriteOffSchema.pre("validate", function checkWriteOff() {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    if (toPaisa(this.amount) === null) throw new Error("CustomerWriteOff: amount must be whole paisa");
    if (this.status !== "active") throw new Error("CustomerWriteOff: a new write-off must be active");
});

// The only allowed update: the conditional active -> reversed flip.
function guardReverse() {
    const filter = this.getFilter();
    const update = this.getUpdate() ?? {};
    const keys = Object.keys(update);
    const set = update.$set;
    const ok = keys.length === 1 && keys[0] === "$set" && set
        && set.status === "reversed"
        && Object.keys(set).every((k) => REVERSE_FIELDS.has(k))
        && filter.status === "active";
    if (!ok) throw new Error(IMMUTABLE_ERROR);
}
for (const hook of ["updateOne", "findOneAndUpdate"]) customerWriteOffSchema.pre(hook, guardReverse);
for (const hook of ["updateMany", "replaceOne", "findOneAndReplace",
    "deleteOne", "findOneAndDelete", "deleteMany"]) {
    customerWriteOffSchema.pre(hook, function () { throw new Error(IMMUTABLE_ERROR); });
}
customerWriteOffSchema.pre("save", function () {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
});

const CustomerWriteOff = mongoose.model("CustomerWriteOff", customerWriteOffSchema);
export default CustomerWriteOff;
