import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import ManualJournal from "../../Schemas/manualJournal.js";
import MonthClose from "../../Schemas/monthClose.js";
import User from "../../Schemas/auth.js";
import { AppError, runInTransaction } from "../../utils/transaction.js";
import { financialYearOf, todayLocal } from "../../utils/period.js";
import { assertSameDetails, OWNER_VIEWER } from "../../utils/requestKey.js";
import { ensureManualAccounts } from "./chart.js";
import { LedgerRuleError } from "./errors.js";
import {
    HEAD_ONLY_KEYS, controlledMessage, inactiveMessage, manualPolicy,
} from "./manualPolicy.js";
import { dateOf } from "./moneyMoveService.js";
import { getLedger, insertEntry, ledgerEnabled, reverseBySource } from "./postingService.js";
import { manualJournalDraft } from "./rules.js";
import { withUrdu } from "./reports.js";

/**
 * Owner manual journal entries (plans/general-ledger-phase6.md): a balanced,
 * multi-line correction or adjustment with no source document, a required
 * reason, no editing and a guarded reversal.
 *
 * A journal and its entry are written in ONE transaction with insertEntry
 * (not post): a rule or validation error throws and rolls the journal back,
 * so a ManualJournal never exists without its entry. For the same reason
 * create and reverse refuse (409) when the ledger is paused, not started or
 * still opening, instead of skipping silently.
 *
 * NO DAY_CLOSED CHECK, ON PURPOSE. Cash drawers are blocked here (manualPolicy:
 * drawer moves belong to Money moves and the day close), so a manual entry can
 * never change a drawer's day. Do not add a day-lock call later: it would
 * only refuse legitimate entries on days that no manual line can touch.
 *
 * Errors of a date use `day` (the request key); errors of a line use
 * `lines.<index>.<field>` (accountId or branchId).
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const paisa = (v) => Math.round((Number(v) || 0) * 100);
const rupees = (p) => p / 100;
const lineField = (i, field) => `lines.${i}.${field}`;

const gate = (ledger) => {
    if (!ledgerEnabled()) throw new AppError(409, "The books are paused, so manual entries cannot be recorded right now", { code: "LEDGER_PAUSED" });
    if (!ledger) throw new AppError(409, "Start your books first, then you can record manual entries", { code: "LEDGER_NOT_STARTED" });
    if (ledger.openingPending) throw new AppError(409, "The books are still starting. Try again in a minute", { code: "LEDGER_OPENING_PENDING" });
};

const failed = (err, journal) => {
    console.error("LEDGER_JOURNAL_FAILED", JSON.stringify({ journalId: journal?._id ? String(journal._id) : null, message: err.message }));
    return new AppError(500, "The manual entry could not be written to the books, so nothing was saved", { code: "LEDGER_JOURNAL_FAILED" });
};
const isLogicError = (err) => err instanceof LedgerRuleError || err?.name === "ValidationError" || /^(JournalEntry|ManualJournal):/.test(String(err?.message));

// ── Fingerprint and balance ────────────────────────────────────────────────

/** What the owner typed, in a fixed order (lines sorted), so the same body always gives the same hash. */
export function fingerprintOf({ day, reason, reference, lines }) {
    const rows = lines.map((l) => {
        const dr = paisa(l.debit);
        return `${l.accountId}|${l.branchId ?? ""}|${dr > 0 ? "d" : "c"}|${dr > 0 ? dr : paisa(l.credit)}`;
    }).sort();
    return crypto.createHash("sha256").update([day, reason.trim(), (reference ?? "").trim(), ...rows].join("\n")).digest("hex");
}

/** Throws JOURNAL_UNBALANCED (400) when total debit differs from total credit, in paisa. */
export function assertBalanced(lines) {
    let dr = 0;
    let cr = 0;
    for (const l of lines) { dr += paisa(l.debit); cr += paisa(l.credit); }
    if (dr !== cr) {
        const diff = dr - cr;
        throw new AppError(
            400,
            `Debit and credit must be equal. Debit is Rs ${rupees(dr)} and credit is Rs ${rupees(cr)}, a difference of Rs ${rupees(Math.abs(diff))}.`,
            { code: "JOURNAL_UNBALANCED", field: "lines", details: { details: { debit: rupees(dr), credit: rupees(cr), difference: rupees(diff) } } },
        );
    }
    return dr;
}

// ── Shaping ────────────────────────────────────────────────────────────────

export async function shapeJournals(organizationId, docs) {
    if (docs.length === 0) return [];
    const accountIds = new Set();
    const branchIds = new Set();
    const userIds = new Set();
    for (const j of docs) {
        for (const l of j.lines) {
            accountIds.add(String(l.accountId));
            if (l.branchId) branchIds.add(String(l.branchId));
        }
        for (const u of [j.createdBy, j.reversedBy]) if (u) userIds.add(String(u));
    }
    const [accounts, branches, users, entries] = await Promise.all([
        Account.find({ organizationId, _id: { $in: [...accountIds] } }).select("code name systemKey type group").lean(),
        Branch.find({ organizationId, _id: { $in: [...branchIds] } }).select("name").lean(),
        User.find({ organizationId, _id: { $in: [...userIds] } }).select("firstName lastName").lean(),
        JournalEntry.find({ organizationId, sourceId: { $in: docs.map((j) => j._id) } }).select("sourceId reversalOf").lean(),
    ]);
    const accountOf = new Map(accounts.map((a) => [String(a._id), withUrdu(a)]));
    const branchName = new Map(branches.map((b) => [String(b._id), b.name]));
    const userOf = new Map(users.map((u) => [String(u._id), { id: String(u._id), name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() }]));
    const entryOf = new Map();
    const reversalOf = new Map();
    for (const e of entries) (e.reversalOf ? reversalOf : entryOf).set(String(e.sourceId), String(e._id));

    return docs.map((j) => ({
        _id: String(j._id),
        day: j.day,
        date: j.date,
        reason: j.reason,
        reference: j.reference ?? "",
        totalAmount: j.totalAmount,
        status: j.status,
        lines: j.lines.map((l) => {
            const a = accountOf.get(String(l.accountId));
            return {
                accountId: String(l.accountId),
                code: a?.code ?? null,
                name: a?.name ?? null,
                nameUr: a?.nameUr ?? null,
                systemKey: a?.systemKey ?? null,
                branchId: l.branchId ? String(l.branchId) : null,
                branchName: l.branchId ? (branchName.get(String(l.branchId)) ?? null) : null,
                debit: l.debit ?? 0,
                credit: l.credit ?? 0,
            };
        }),
        createdBy: userOf.get(String(j.createdBy)) ?? { id: String(j.createdBy), name: "" },
        createdAt: j.createdAt,
        reversedAt: j.reversedAt ?? null,
        reversedBy: j.reversedBy ? (userOf.get(String(j.reversedBy)) ?? { id: String(j.reversedBy), name: "" }) : null,
        reversalReason: j.reversalReason ?? null,
        entryId: entryOf.get(String(j._id)) ?? null,
        reversalEntryId: reversalOf.get(String(j._id)) ?? null,
    }));
}

const shapeOne = async (organizationId, doc) => (await shapeJournals(organizationId, [doc]))[0];

/** Backdating warnings (not errors): an earlier July year, and a month the owner already closed. */
export async function warningsFor(organizationId, day, now = new Date()) {
    const warnings = [];
    if (day < financialYearOf(todayLocal(now)).startDate) warnings.push({ code: "PRIOR_FY" });
    if (await MonthClose.exists({ organizationId, monthKey: day.slice(0, 7) })) warnings.push({ code: "MONTH_CLOSED" });
    return warnings;
}

// ── Postable accounts ──────────────────────────────────────────────────────

const TYPE_ORDER = ["asset", "liability", "equity", "income", "expense"];

/**
 * Accounts a line may use, sorted by type then code. The 7 manual-journal
 * accounts are created here on first use (idempotent, race-safe). Not started:
 * an empty list and nothing is created.
 */
export async function listPostableAccounts({ organizationId }) {
    const ledger = await getLedger(null, organizationId);
    if (!ledger) return [];
    await ensureManualAccounts(organizationId);
    const [rows, branches] = await Promise.all([
        Account.find({ organizationId, isActive: { $ne: false } }).lean(),
        Branch.find({ organizationId }).select("name").lean(),
    ]);
    const names = new Map(branches.map((b) => [String(b._id), b.name]));
    return rows
        .filter((a) => manualPolicy(a).ok)
        .map((a) => withUrdu(a))
        .sort((x, y) => TYPE_ORDER.indexOf(x.type) - TYPE_ORDER.indexOf(y.type) || String(x.code).localeCompare(String(y.code)))
        .map((a) => ({
            accountId: String(a._id),
            code: a.code,
            name: a.name,
            nameUr: a.nameUr ?? null,
            systemKey: a.systemKey ?? null,
            type: a.type,
            group: a.group,
            isMoney: a.isMoney === true,
            moneyKind: a.moneyKind ?? null,
            branchId: a.branchId ? String(a.branchId) : null,
            branchName: a.branchId ? (names.get(String(a.branchId)) ?? null) : null,
            branchFixed: a.isMoney === true,
            headOnly: HEAD_ONLY_KEYS.includes(a.systemKey),
        }));
}

// ── Create ─────────────────────────────────────────────────────────────────

async function replayOf(organizationId, idempotencyKey, fingerprint, session = null) {
    const existing = await ManualJournal.findOne({ organizationId, idempotencyKey }).session(session).lean();
    if (!existing) return null;
    const { _id, totalAmount: amount, createdAt, fingerprint: hash } = existing;
    assertSameDetails({ hash: fingerprint, viewer: OWNER_VIEWER, label: "manual entry", saved: { _id, amount, createdAt, hash } });
    return existing;
}

/** Policy and branch rules for every line. Returns the lines to store (branch decided here, never trusted from the body). */
async function resolveLines({ organizationId, lines, session }) {
    const ids = [...new Set(lines.map((l) => String(l.accountId)))];
    const typedBranches = [...new Set(lines.map((l) => l.branchId).filter(Boolean).map(String))];
    const [accounts, branches] = await Promise.all([
        Account.find({ organizationId, _id: { $in: ids } }).session(session).lean(),
        typedBranches.length
            ? Branch.find({ organizationId, _id: { $in: typedBranches } }).select("isActive").session(session).lean()
            : [],
    ]);
    const accountOf = new Map(accounts.map((a) => [String(a._id), a]));
    const branchOf = new Map(branches.map((b) => [String(b._id), b]));

    const bad = (i, field, message, reason) => new AppError(400, message, {
        code: "BUSINESS_RULE", field: lineField(i, field), ...(reason ? { details: { details: { reason, index: i } } } : {}),
    });
    return lines.map((l, i) => {
        const account = accountOf.get(String(l.accountId));
        const verdict = manualPolicy(account);
        if (!verdict.ok) {
            const message = verdict.reason === "NOT_FOUND" ? "This account was not found"
                : verdict.reason === "INACTIVE" ? inactiveMessage(account) : controlledMessage(account);
            throw bad(i, "accountId", message, verdict.reason);
        }
        const typed = l.branchId ? String(l.branchId) : null;
        let branchId;
        if (account.isMoney) {
            // A money account sits in its own branch (or Head office): derived, a different typed branch is refused.
            branchId = account.branchId ? String(account.branchId) : null;
            if (typed && typed !== branchId) throw bad(i, "branchId", "This money account belongs to another branch. Leave the branch as it is.");
        } else if (HEAD_ONLY_KEYS.includes(account.systemKey)) {
            if (typed) throw bad(i, "accountId", `"${account.name}" is kept at Head office. Leave the branch empty.`, "HEAD_ONLY");
            branchId = null;
        } else if (typed) {
            const b = branchOf.get(typed);
            if (!b) throw bad(i, "branchId", "Branch not found");
            if (b.isActive === false) throw bad(i, "branchId", "This branch is turned off");
            branchId = typed;
        } else {
            branchId = null;
        }
        return { accountId: account._id, branchId, debit: rupees(paisa(l.debit)), credit: rupees(paisa(l.credit)) };
    });
}

/** Returns { journal, replayed }. `journal.warnings` lists PRIOR_FY / MONTH_CLOSED. */
export async function createJournal({ organizationId, userId, input, idempotencyKey, now = new Date() }) {
    const reason = input.reason.trim();
    const reference = (input.reference ?? "").trim();
    const total = assertBalanced(input.lines);
    const fingerprint = fingerprintOf({ day: input.day, reason, reference, lines: input.lines });

    let saved;
    try {
        saved = await runInTransaction(async (session) => {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint, session);
            if (replay) return { doc: replay, replayed: true };

            const ledger = await getLedger(session, organizationId);
            gate(ledger);

            if (input.day < ledger.startDate) {
                throw new AppError(400, "This date is before your books started. Fix a wrong opening figure with a correction dated on or after the start day.", { code: "VALIDATION_ERROR", field: "day" });
            }
            if (input.day > todayLocal(now)) {
                throw new AppError(400, "The date cannot be after today", { code: "VALIDATION_ERROR", field: "day" });
            }

            const lines = await resolveLines({ organizationId, lines: input.lines, session });
            const journal = new ManualJournal({
                organizationId,
                day: input.day,
                date: dateOf(input.day, now),
                reason,
                ...(reference ? { reference } : {}),
                lines,
                totalAmount: rupees(total),
                idempotencyKey,
                fingerprint,
                createdBy: userId,
            });
            try {
                await journal.save({ session });
                await insertEntry(session, organizationId, manualJournalDraft({ journal: journal.toObject(), userId }), ledger);
            } catch (err) {
                if (isLogicError(err)) throw failed(err, journal);
                throw err;
            }
            return { doc: journal.toObject(), replayed: false };
        });
    } catch (err) {
        // A concurrent request with the same key committed first: answer like a replay.
        if (err?.code === 11000 && /idempotencyKey/.test(String(err.message))) {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint);
            if (replay) saved = { doc: replay, replayed: true };
            else throw err;
        } else {
            throw err;
        }
    }
    const journal = await shapeOne(organizationId, saved.doc);
    return { journal: { ...journal, warnings: await warningsFor(organizationId, saved.doc.day, now) }, replayed: saved.replayed };
}

// ── Reverse ────────────────────────────────────────────────────────────────

const alreadyReversed = () => new AppError(409, "This manual entry was already reversed", { code: "JOURNAL_REVERSED" });

/**
 * Reverses the books entry on the SAME date and month as the original (it
 * changes history, not today), so no backdating warning is given here.
 */
export async function reverseJournal({ organizationId, userId, id, reason }) {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, "Manual entry not found");
    await runInTransaction(async (session) => {
        const ledger = await getLedger(session, organizationId);
        gate(ledger);

        const journal = await ManualJournal.findOne({ _id: id, organizationId }).session(session).lean();
        if (!journal) throw new AppError(404, "Manual entry not found");
        if (journal.status === "reversed") throw alreadyReversed();

        const flip = await ManualJournal.updateOne(
            { _id: journal._id, organizationId, status: "active" },
            { $set: { status: "reversed", reversedAt: new Date(), reversedBy: userId, reversalReason: reason } },
            { session },
        );
        if (flip.matchedCount !== 1) throw alreadyReversed();

        const out = await reverseBySource(session, organizationId, {
            sourceType: "manual_journal", sourceId: journal._id, userId, memo: `Reversed: ${reason}`,
        });
        if (out.reversed !== 1) {
            throw new AppError(409, "The books have no entry for this manual entry. Ask support to repair the books, then try again", { code: "LEDGER_ENTRY_MISSING" });
        }
    });
    return getJournal({ organizationId, id });
}

// ── Read ───────────────────────────────────────────────────────────────────

export async function getJournal({ organizationId, id }) {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, "Manual entry not found");
    const doc = await ManualJournal.findOne({ _id: id, organizationId }).lean();
    if (!doc) throw new AppError(404, "Manual entry not found");
    return shapeOne(organizationId, doc);
}

export async function listJournals({ organizationId, from, to, accountId, status, page = 1, limit = 50 }) {
    const filter = { organizationId: oid(organizationId) };
    if (from || to) filter.day = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    if (status) filter.status = status;
    if (accountId) filter["lines.accountId"] = oid(accountId);
    const [docs, total] = await Promise.all([
        ManualJournal.find(filter).sort({ day: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).maxTimeMS(15000).lean(),
        ManualJournal.countDocuments(filter).maxTimeMS(15000),
    ]);
    return { items: await shapeJournals(organizationId, docs), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) };
}
