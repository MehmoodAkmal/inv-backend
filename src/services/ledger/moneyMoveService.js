import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import MoneyMovement from "../../Schemas/moneyMovement.js";
import User from "../../Schemas/auth.js";
import { AppError, runInTransaction } from "../../utils/transaction.js";
import { fmtDay, localMidnight, todayLocal } from "../../utils/period.js";
import { assertSameDetails, OWNER_VIEWER } from "../../utils/requestKey.js";
import { closedDay } from "../dayLockService.js";
import { resolveMoveAccount } from "../moneyAccountService.js";
import { LedgerRuleError } from "./errors.js";
import { getLedger, insertEntry, ledgerEnabled, reverseBySource } from "./postingService.js";
import { moneyMoveDraft } from "./rules.js";

/**
 * Owner money moves (plans/general-ledger-phase5.md section 4.1): capital
 * introduced, drawings, and transfers between money accounts.
 *
 * A move and its journal entry are written in ONE transaction with
 * insertEntry (not post): a rule or validation error throws and rolls the
 * move back, so a move can never exist without its entry. For the same
 * reason create and reverse refuse (409) when the ledger is paused, not
 * started or still opening, instead of skipping silently.
 *
 * Errors use `day` (the request key) as the field of date problems, because
 * the create body names the date `day`.
 */

const NOON_MS = 12 * 3600 * 1000;
const oid = (v) => new mongoose.Types.ObjectId(String(v));

const gate = (ledger) => {
    if (!ledgerEnabled()) throw new AppError(409, "The books are paused, so money moves cannot be recorded right now", { code: "LEDGER_PAUSED" });
    if (!ledger) throw new AppError(409, "Start your books first, then you can record money moves", { code: "LEDGER_NOT_STARTED" });
    if (ledger.openingPending) throw new AppError(409, "The books are still starting. Try again in a minute", { code: "LEDGER_OPENING_PENDING" });
};

const fingerprintOf = ({ kind, day, amount, fromAccountId, toAccountId, note }) => crypto.createHash("sha256")
    .update([kind, day, Math.round(Number(amount) * 100), fromAccountId ?? "", toAccountId ?? "", note ?? ""].join("|"))
    .digest("hex");

/** now when the day is today, else 12:00 Karachi of that day (away from the midnight edge). */
export const dateOf = (day, now = new Date()) => (day === todayLocal(now) ? now : new Date(localMidnight(day).getTime() + NOON_MS));

/** A drawer move cannot touch a closed day of that drawer's branch, and there is no override. */
async function assertDrawersOpen({ organizationId, day, sides, session, field }) {
    const seen = new Set();
    for (const s of sides) {
        if (!s?.isDrawer || !s.branchId || seen.has(String(s.branchId))) continue;
        seen.add(String(s.branchId));
        const closed = await closedDay({ organizationId, branchId: s.branchId, date: day, session });
        if (!closed) continue;
        const branch = await Branch.findOne({ _id: s.branchId, organizationId }).select("name").session(session).lean();
        throw new AppError(
            409,
            `${fmtDay(day)} is already closed for the cash drawer of ${branch?.name ?? "this branch"}. Use a day that is still open, or record an opposite move today.`,
            {
                code: "DAY_CLOSED",
                ...(field ? { field } : {}),
                details: { day: { date: closed.date, status: closed.status, closeId: closed.closeId }, canOverride: false },
            },
        );
    }
}

const failed = (err, move) => {
    console.error("LEDGER_MOVE_FAILED", JSON.stringify({ moveId: move?._id ? String(move._id) : null, message: err.message }));
    return new AppError(500, "The money move could not be written to the books, so nothing was saved", { code: "LEDGER_MOVE_FAILED" });
};
const isLogicError = (err) => err instanceof LedgerRuleError || err?.name === "ValidationError" || /^(JournalEntry|MoneyMovement):/.test(String(err?.message));

// ── Shaping ────────────────────────────────────────────────────────────────

export async function shapeMoves(organizationId, docs) {
    if (docs.length === 0) return [];
    const accountIds = new Set();
    const branchIds = new Set();
    const userIds = new Set();
    for (const m of docs) {
        for (const a of [m.fromAccountId, m.toAccountId]) if (a) accountIds.add(String(a));
        for (const b of [m.fromBranchId, m.toBranchId]) if (b) branchIds.add(String(b));
        for (const u of [m.createdBy, m.reversedBy]) if (u) userIds.add(String(u));
    }
    const [accounts, branches, users, entries] = await Promise.all([
        Account.find({ organizationId, _id: { $in: [...accountIds] } }).select("name moneyKind systemKey").lean(),
        Branch.find({ organizationId, _id: { $in: [...branchIds] } }).select("name").lean(),
        User.find({ organizationId, _id: { $in: [...userIds] } }).select("firstName lastName").lean(),
        JournalEntry.find({ organizationId, sourceId: { $in: docs.map((m) => m._id) } }).select("sourceId reversalOf").lean(),
    ]);
    const accountOf = new Map(accounts.map((a) => [String(a._id), a]));
    const branchName = new Map(branches.map((b) => [String(b._id), b.name]));
    const userOf = new Map(users.map((u) => [String(u._id), { id: String(u._id), name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() }]));
    const entryOf = new Map();
    const reversalOf = new Map();
    for (const e of entries) (e.reversalOf ? reversalOf : entryOf).set(String(e.sourceId), String(e._id));

    const side = (accountId, branchId) => {
        if (!accountId) return null;
        const a = accountOf.get(String(accountId));
        return {
            accountId: String(accountId),
            name: a?.name ?? null,
            moneyKind: a?.moneyKind ?? null,
            isDrawer: typeof a?.systemKey === "string" && a.systemKey.startsWith("drawer:"),
            branchId: branchId ? String(branchId) : null,
            branchName: branchId ? (branchName.get(String(branchId)) ?? null) : null,
        };
    };
    return docs.map((m) => ({
        _id: String(m._id),
        kind: m.kind,
        day: m.day,
        date: m.date,
        amount: m.amount,
        from: side(m.fromAccountId, m.fromBranchId),
        to: side(m.toAccountId, m.toBranchId),
        note: m.note ?? "",
        status: m.status,
        createdBy: userOf.get(String(m.createdBy)) ?? { id: String(m.createdBy), name: "" },
        createdAt: m.createdAt,
        reversedAt: m.reversedAt ?? null,
        reversedBy: m.reversedBy ? (userOf.get(String(m.reversedBy)) ?? { id: String(m.reversedBy), name: "" }) : null,
        reversalReason: m.reversalReason ?? null,
        entryId: entryOf.get(String(m._id)) ?? null,
        reversalEntryId: reversalOf.get(String(m._id)) ?? null,
    }));
}

const shapeOne = async (organizationId, doc) => (await shapeMoves(organizationId, [doc]))[0];

// ── Create ─────────────────────────────────────────────────────────────────

async function replayOf(organizationId, idempotencyKey, fingerprint, session = null) {
    const existing = await MoneyMovement.findOne({ organizationId, idempotencyKey }).session(session).lean();
    if (!existing) return null;
    const { _id, amount, createdAt, fingerprint: hash } = existing;
    assertSameDetails({ hash: fingerprint, viewer: OWNER_VIEWER, label: "money move", saved: { _id, amount, createdAt, hash } });
    return existing;
}

/** Returns { move, replayed }. */
export async function createMove({ organizationId, userId, input, idempotencyKey, now = new Date() }) {
    const fingerprint = fingerprintOf({ ...input, note: input.note ?? "" });
    const note = (input.note ?? "").trim();

    let saved;
    try {
        saved = await runInTransaction(async (session) => {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint, session);
            if (replay) return { doc: replay, replayed: true };

            const ledger = await getLedger(session, organizationId);
            gate(ledger);

            if (input.day < ledger.startDate) {
                throw new AppError(400, "This date is before your books started", { code: "VALIDATION_ERROR", field: "day" });
            }
            if (input.day > todayLocal(now)) {
                throw new AppError(400, "The date cannot be after today", { code: "VALIDATION_ERROR", field: "day" });
            }

            const from = input.fromAccountId
                ? await resolveMoveAccount({ organizationId, accountId: input.fromAccountId, field: "fromAccountId", session }) : null;
            const to = input.toAccountId
                ? await resolveMoveAccount({ organizationId, accountId: input.toAccountId, field: "toAccountId", session }) : null;

            await assertDrawersOpen({ organizationId, day: input.day, sides: [from, to], session, field: "day" });

            const move = new MoneyMovement({
                organizationId,
                kind: input.kind,
                amount: input.amount,
                day: input.day,
                date: dateOf(input.day, now),
                fromAccountId: from?.accountId ?? null,
                fromBranchId: from?.branchId ?? null,
                toAccountId: to?.accountId ?? null,
                toBranchId: to?.branchId ?? null,
                ...(note ? { note } : {}),
                idempotencyKey,
                fingerprint,
                createdBy: userId,
            });
            try {
                await move.save({ session });
                await insertEntry(session, organizationId, moneyMoveDraft({ move: move.toObject(), userId }), ledger);
            } catch (err) {
                if (isLogicError(err)) throw failed(err, move);
                throw err;
            }
            return { doc: move.toObject(), replayed: false };
        });
    } catch (err) {
        // A concurrent request with the same key committed first: answer like a replay.
        if (err?.code === 11000 && /idempotencyKey/.test(String(err.message))) {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint);
            if (replay) return { move: await shapeOne(organizationId, replay), replayed: true };
        }
        throw err;
    }
    return { move: await shapeOne(organizationId, saved.doc), replayed: saved.replayed };
}

// ── Reverse ────────────────────────────────────────────────────────────────

const alreadyReversed = () => new AppError(409, "This money move was already reversed", { code: "MOVE_REVERSED" });

export async function reverseMove({ organizationId, userId, id, reason }) {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, "Money move not found");
    await runInTransaction(async (session) => {
        const ledger = await getLedger(session, organizationId);
        gate(ledger);

        const move = await MoneyMovement.findOne({ _id: id, organizationId }).session(session).lean();
        if (!move) throw new AppError(404, "Money move not found");
        if (move.status === "reversed") throw alreadyReversed();

        const sides = [];
        for (const [accountId, branchId] of [[move.fromAccountId, move.fromBranchId], [move.toAccountId, move.toBranchId]]) {
            if (!accountId) continue;
            const a = await Account.findOne({ _id: accountId, organizationId }).select("systemKey").session(session).lean();
            sides.push({ isDrawer: typeof a?.systemKey === "string" && a.systemKey.startsWith("drawer:"), branchId });
        }
        await assertDrawersOpen({ organizationId, day: move.day, sides, session, field: null });

        const flip = await MoneyMovement.updateOne(
            { _id: move._id, organizationId, status: "active" },
            { $set: { status: "reversed", reversedAt: new Date(), reversedBy: userId, reversalReason: reason } },
            { session },
        );
        if (flip.matchedCount !== 1) throw alreadyReversed();

        const out = await reverseBySource(session, organizationId, {
            sourceType: "money_move", sourceId: move._id, userId, memo: `Reversed: ${reason}`,
        });
        if (out.reversed !== 1) {
            throw new AppError(409, "The books have no entry for this money move. Ask support to repair the books, then try again", { code: "LEDGER_ENTRY_MISSING" });
        }
    });
    return getMove({ organizationId, id });
}

// ── Read ───────────────────────────────────────────────────────────────────

export async function getMove({ organizationId, id }) {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, "Money move not found");
    const doc = await MoneyMovement.findOne({ _id: id, organizationId }).lean();
    if (!doc) throw new AppError(404, "Money move not found");
    return shapeOne(organizationId, doc);
}

export async function listMoves({ organizationId, from, to, kind, accountId, status, page = 1, limit = 50 }) {
    const filter = { organizationId: oid(organizationId) };
    if (from || to) filter.day = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    if (kind) filter.kind = kind;
    if (status) filter.status = status;
    if (accountId) filter.$or = [{ fromAccountId: oid(accountId) }, { toAccountId: oid(accountId) }];
    const [docs, total] = await Promise.all([
        MoneyMovement.find(filter).sort({ day: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).maxTimeMS(15000).lean(),
        MoneyMovement.countDocuments(filter).maxTimeMS(15000),
    ]);
    return { items: await shapeMoves(organizationId, docs), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) };
}
