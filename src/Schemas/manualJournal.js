import mongoose from "mongoose";
import { toPaisa } from "./journalEntry.js";

/**
 * ManualJournal: an owner-made journal entry (plans/general-ledger-phase6.md
 * section 1.4). It is the source document of a journal entry with sourceType
 * "manual_journal" and postingKey `manual:<_id>`.
 *
 * - `lines` hold only what the owner typed (2..20): accountId, optional
 *   branchId (null = Head office), and exactly one of debit / credit > 0, in
 *   rupees, whole paisa. Total debit equals total credit in paisa, over at
 *   least 2 distinct accounts. `totalAmount` = sum of debits (set by service).
 * - `reason` (3..200) becomes the entry memo; `reference` is optional.
 * - Immutable except ONE guarded transition done by the service:
 *   updateOne({ _id, status: "active" }, { $set: { status: "reversed",
 *   reversedAt, reversedBy, reversalReason } }). Deletes are blocked.
 * - createdAt only, no updatedAt.
 */

export const MANUAL_JOURNAL_MIN_LINES = 2;
export const MANUAL_JOURNAL_MAX_LINES = 20;
export const MANUAL_JOURNAL_STATUSES = Object.freeze(["active", "reversed"]);
export const MANUAL_JOURNAL_MAX_AMOUNT = 1e9;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const REVERSE_FIELDS = new Set(["status", "reversedAt", "reversedBy", "reversalReason"]);
const IMMUTABLE_ERROR = "ManualJournal records are immutable except for the active to reversed transition, and cannot be deleted.";

const lineSchema = new mongoose.Schema({
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account", required: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null },
    debit: { type: Number, default: 0, min: 0, max: MANUAL_JOURNAL_MAX_AMOUNT },
    credit: { type: Number, default: 0, min: 0, max: MANUAL_JOURNAL_MAX_AMOUNT },
}, { _id: false });

const manualJournalSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    // Karachi business day, YYYY-MM-DD.
    day: { type: String, required: true, match: DAY },
    date: { type: Date, required: true },
    reason: { type: String, required: true, trim: true, minlength: 3, maxlength: 200 },
    reference: { type: String, trim: true, maxlength: 60 },
    lines: { type: [lineSchema], default: undefined },
    totalAmount: { type: Number, required: true, min: 0.01, max: MANUAL_JOURNAL_MAX_AMOUNT },
    idempotencyKey: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    // Hash of day|reason|reference|lines, computed by the service.
    fingerprint: { type: String, required: true, trim: true, maxlength: 128 },
    status: { type: String, required: true, enum: MANUAL_JOURNAL_STATUSES, default: "active" },
    reversedAt: { type: Date },
    reversedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reversalReason: { type: String, trim: true, maxlength: 300 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Replay by Idempotency-Key.
manualJournalSchema.index({ organizationId: 1, idempotencyKey: 1 }, { unique: true });
// List, repost window and Checks. No lines.accountId index: tens of rows a year.
manualJournalSchema.index({ organizationId: 1, day: -1, _id: -1 });

const bad = (msg) => new Error(`ManualJournal: ${msg}`);

manualJournalSchema.pre("validate", function checkJournal() {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    if (!(this.date instanceof Date) || Number.isNaN(this.date.getTime())) throw bad("date is invalid");
    if (this.status !== "active") throw bad("a new journal must be active");

    const lines = this.lines ?? [];
    if (lines.length < MANUAL_JOURNAL_MIN_LINES || lines.length > MANUAL_JOURNAL_MAX_LINES) {
        throw bad(`needs ${MANUAL_JOURNAL_MIN_LINES} to ${MANUAL_JOURNAL_MAX_LINES} lines`);
    }
    let dr = 0;
    let cr = 0;
    const accounts = new Set();
    for (const line of lines) {
        const d = toPaisa(line.debit ?? 0);
        const c = toPaisa(line.credit ?? 0);
        if (d === null || c === null) throw bad("line amounts must be whole paisa");
        if ((d > 0) === (c > 0)) throw bad("each line needs exactly one of debit or credit above zero");
        dr += d;
        cr += c;
        accounts.add(String(line.accountId));
    }
    if (dr !== cr) throw bad("total debit must equal total credit");
    if (accounts.size < 2) throw bad("needs at least 2 distinct accounts");
    if (toPaisa(this.totalAmount) !== dr) throw bad("totalAmount must equal total debit");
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
for (const hook of ["updateOne", "findOneAndUpdate"]) manualJournalSchema.pre(hook, guardReverse);
for (const hook of ["updateMany", "replaceOne", "findOneAndReplace",
    "deleteOne", "findOneAndDelete", "deleteMany"]) {
    manualJournalSchema.pre(hook, function () { throw new Error(IMMUTABLE_ERROR); });
}
manualJournalSchema.pre("save", function () {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
});

const ManualJournal = mongoose.model("ManualJournal", manualJournalSchema);
export default ManualJournal;
