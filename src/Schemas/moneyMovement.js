import mongoose from "mongoose";
import { toPaisa } from "./journalEntry.js";

/**
 * MoneyMovement: owner capital, drawings and transfers between money
 * accounts (plans/general-ledger-phase5.md section 2). It is the source
 * document of a journal entry with sourceType "money_move" and postingKey
 * `move:<_id>`.
 *
 * - `amount` is rupees, whole paisa (like JournalEntry lines), 0.01 .. 1e9.
 * - from/to are REAL Account ids (drawers included). `*BranchId` is a
 *   snapshot copied from the account at write time (drawer = its branch,
 *   Head office account = null); it exists only to serve expectedCash.
 * - kind rules: capital has `to` only; drawings has `from` only; transfer
 *   has both and from != to.
 * - Immutable except ONE guarded transition done by the service:
 *   updateOne({ _id, status: "active" }, { $set: { status: "reversed",
 *   reversedAt, reversedBy, reversalReason } }). Deletes are blocked.
 * - createdAt only, no updatedAt.
 */

export const MONEY_MOVE_KINDS = Object.freeze(["capital", "drawings", "transfer"]);
export const MONEY_MOVE_STATUSES = Object.freeze(["active", "reversed"]);
export const MONEY_MOVE_MAX_AMOUNT = 1e9;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const REVERSE_FIELDS = new Set(["status", "reversedAt", "reversedBy", "reversalReason"]);
const IMMUTABLE_ERROR = "MoneyMovement records are immutable except for the active to reversed transition, and cannot be deleted.";

const ref = (to) => ({ type: mongoose.Schema.Types.ObjectId, ref: to, default: null });

const moneyMovementSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    kind: { type: String, required: true, enum: MONEY_MOVE_KINDS },
    amount: { type: Number, required: true, min: 0.01, max: MONEY_MOVE_MAX_AMOUNT },
    // Karachi business day, YYYY-MM-DD.
    day: { type: String, required: true, match: DAY },
    date: { type: Date, required: true },
    fromAccountId: ref("Account"),
    fromBranchId: ref("Branch"),
    toAccountId: ref("Account"),
    toBranchId: ref("Branch"),
    note: { type: String, trim: true, maxlength: 200 },
    idempotencyKey: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    // Hash of kind|day|amount|from|to|note, computed by the service.
    fingerprint: { type: String, required: true, trim: true, maxlength: 128 },
    status: { type: String, required: true, enum: MONEY_MOVE_STATUSES, default: "active" },
    reversedAt: { type: Date },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reversalReason: { type: String, trim: true, maxlength: 300 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Replay by Idempotency-Key.
moneyMovementSchema.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true });
// List and repost/Checks window.
moneyMovementSchema.index({ organizationId: 1, day: -1, _id: -1 });
// expectedCash: drawer moves of a branch on a day (one index per side).
moneyMovementSchema.index({ organizationId: 1, fromBranchId: 1, day: 1 });
moneyMovementSchema.index({ organizationId: 1, toBranchId: 1, day: 1 });

const bad = (msg) => new Error(`MoneyMovement: ${msg}`);
const same = (a, b) => String(a) === String(b);

moneyMovementSchema.pre("validate", function checkMove() {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    if (toPaisa(this.amount) === null) throw bad("amount must be whole paisa");
    if (!(this.date instanceof Date) || Number.isNaN(this.date.getTime())) throw bad("date is invalid");

    const hasFrom = this.fromAccountId != null;
    const hasTo = this.toAccountId != null;
    if (this.kind === "capital" && (!hasTo || hasFrom)) throw bad("capital needs a to account and no from account");
    if (this.kind === "drawings" && (!hasFrom || hasTo)) throw bad("drawings needs a from account and no to account");
    if (this.kind === "transfer") {
        if (!hasFrom || !hasTo) throw bad("transfer needs both a from and a to account");
        if (same(this.fromAccountId, this.toAccountId)) throw bad("transfer needs two different accounts");
    }
    if (!hasFrom && this.fromBranchId != null) throw bad("fromBranchId without fromAccountId");
    if (!hasTo && this.toBranchId != null) throw bad("toBranchId without toAccountId");
    if (this.status !== "active") throw bad("a new movement must be active");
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
for (const hook of ["updateOne", "findOneAndUpdate"]) moneyMovementSchema.pre(hook, guardReverse);
for (const hook of ["updateMany", "replaceOne", "findOneAndReplace",
    "deleteOne", "findOneAndDelete", "deleteMany"]) {
    moneyMovementSchema.pre(hook, function () { throw new Error(IMMUTABLE_ERROR); });
}
moneyMovementSchema.pre("save", function () {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
});

const MoneyMovement = mongoose.model("MoneyMovement", moneyMovementSchema);
export default MoneyMovement;
