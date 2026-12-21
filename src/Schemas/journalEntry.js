import mongoose from "mongoose";
import { localDateString } from "../utils/period.js";

/**
 * JournalEntry: one balanced, immutable posting of the general ledger
 * (plans/general-ledger-phase2.md section 3).
 *
 * - Amounts are rupees with at most 2 decimals (whole paisa). They are
 *   compared as integer paisa, so float noise never decides a balance.
 * - A line belongs to a branch partition: branchId null = Head office. The
 *   entry must balance as a whole AND inside every partition (the posting
 *   service adds the "ho_account" lines that make this true).
 * - Immutable like SupplierLedger: a correction is a new entry that
 *   reverses the old one (`reversalOf`). An entry can be reversed once.
 * - No updatedAt. No bulkWrite / updateMany anywhere; insertMany is
 *   allowed (validation still runs per document), the repost script uses it.
 */

export const JOURNAL_SOURCE_TYPES = Object.freeze([
    "sale", "return", "customer_payment", "stock_in", "supplier_payment",
    "supplier_opening", "customer_opening", "adjustment", "transfer_send",
    "transfer_receive", "transfer_cancel", "expense", "salary", "day_close",
    "money_move", "opening", "manual_journal", "customer_writeoff",
]);

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const PAISA_EPSILON = 1e-6;

/** Whole paisa of a rupee amount, or null if it is not a whole-paisa number. */
export function toPaisa(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const scaled = value * 100;
    const rounded = Math.round(scaled);
    return Math.abs(scaled - rounded) > PAISA_EPSILON ? null : rounded;
}

/** Karachi "YYYY-MM" of an instant (the monthKey of an entry dated `date`). */
export const monthKeyOf = (date) => localDateString(date).slice(0, 7);

const lineSchema = new mongoose.Schema({
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account", required: true },
    // null = Head office partition.
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
}, { _id: false });

const journalEntrySchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    date: { type: Date, required: true },
    monthKey: { type: String, required: true, match: MONTH_KEY },
    sourceType: { type: String, required: true, enum: JOURNAL_SOURCE_TYPES },
    sourceId: { type: mongoose.Schema.Types.ObjectId, required: true },
    postingKey: { type: String, required: true, trim: true, maxlength: 120 },
    // Absent unless this entry reverses another one. Never null: the unique
    // partial index below indexes every document that has the field.
    reversalOf: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "JournalEntry",
        set: (v) => (v == null || v === "" ? undefined : v),
    },
    memo: { type: String, trim: true, maxlength: 200 },
    lines: { type: [lineSchema], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Idempotency: one entry per posting key per org. Its prefix also serves
// lookups like /^exp:<id>:/.
journalEntrySchema.index({ organizationId: 1, postingKey: 1 }, { unique: true });
// Trial balance scan.
journalEntrySchema.index({ organizationId: 1, date: 1 });
// Account ledger and Account.hasJournalLines; _id is the keyset tie-break.
journalEntrySchema.index({ organizationId: 1, "lines.accountId": 1, date: 1, _id: 1 });
// Live-entry and reversal lookup by source (ObjectIds are unique across
// collections, so no sourceType is needed).
journalEntrySchema.index({ organizationId: 1, sourceId: 1 });
// An entry can be reversed at most once, even in a race.
journalEntrySchema.index(
    { organizationId: 1, reversalOf: 1 },
    { unique: true, partialFilterExpression: { reversalOf: { $exists: true } } },
);

const bad = (msg) => new Error(`JournalEntry: ${msg}`);

journalEntrySchema.pre("validate", function checkEntry() {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);

    if (!(this.date instanceof Date) || Number.isNaN(this.date.getTime())) throw bad("date is invalid");
    if (this.monthKey !== monthKeyOf(this.date)) {
        throw bad(`monthKey ${this.monthKey} does not match the Karachi month of date (${monthKeyOf(this.date)})`);
    }

    // Validate amounts first, then drop lines that are zero on both sides.
    const kept = [];
    for (const line of this.lines) {
        const dr = toPaisa(line.debit ?? 0);
        const cr = toPaisa(line.credit ?? 0);
        if (dr === null || cr === null) throw bad("amounts must be whole paisa");
        if (dr < 0 || cr < 0) throw bad("amounts cannot be negative");
        if (dr === 0 && cr === 0) continue;
        if (dr > 0 && cr > 0) throw bad("a line must be either a debit or a credit, not both");
        kept.push({ line, dr, cr });
    }
    if (kept.length < 2) throw bad("an entry needs at least 2 lines");
    if (kept.length !== this.lines.length) this.lines = kept.map((k) => k.line);

    let total = 0;
    const partitions = new Map(); // branchId string | "head" -> net paisa (dr - cr)
    for (const { line, dr, cr } of kept) {
        const key = line.branchId ? String(line.branchId) : "head";
        partitions.set(key, (partitions.get(key) ?? 0) + dr - cr);
        total += dr - cr;
    }
    if (total !== 0) throw bad("debits and credits do not balance");
    for (const [key, net] of partitions) {
        if (net !== 0) throw bad(`debits and credits do not balance for branch ${key}`);
    }
});

const IMMUTABLE_ERROR = "JournalEntry records are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    journalEntrySchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    journalEntrySchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
journalEntrySchema.pre("save", function () {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
});

const JournalEntry = mongoose.model("JournalEntry", journalEntrySchema);
export default JournalEntry;
