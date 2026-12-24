import crypto from "crypto";
import mongoose from "mongoose";
import Customer from "../Schemas/customer.js";
import CustomerWriteOff from "../Schemas/customerWriteOff.js";
import JournalEntry from "../Schemas/journalEntry.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import User from "../Schemas/auth.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { localMidnight, addDays } from "../utils/period.js";
import { assertSameDetails, OWNER_VIEWER } from "../utils/requestKey.js";
import { incrementBalance } from "./saleService.js";
import { ensureAccount } from "./ledger/chart.js";
import { getLedger, ledgerEnabled, post, reverseBySource } from "./ledger/postingService.js";
import { customerWriteOffDraft } from "./ledger/rules.js";

/**
 * Customer write-off (bad debt), plans/customer-write-off.md.
 *
 * Create: one transaction = atomic balance decrement (same guard as a
 * payment), the CustomerWriteOff, the statement row (LedgerEntry "writeoff")
 * and the journal entry via post() (soft, like customer payments; repair is
 * ledger:repost-missing). Works when the ledger has not started: balance and
 * statement only.
 *
 * Reverse: one transaction = guarded active -> reversed flip, balance back,
 * statement row "writeoff_reversal" (dated now), and, when the ledger has
 * started, the journal reversal (strict: it must find exactly one live entry,
 * so a reversal can never leave AR out of step with the customers).
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const notFound = () => new AppError(404, "Write-off not found");

const fingerprintOf = ({ customerId, amount, reason }) => crypto.createHash("sha256")
    .update([String(customerId), Math.round(Number(amount) * 100), reason].join("|"))
    .digest("hex");

// ── Shaping ────────────────────────────────────────────────────────────────

export async function shapeWriteOffs(organizationId, docs) {
    if (docs.length === 0) return [];
    const userIds = new Set();
    for (const w of docs) for (const u of [w.createdBy, w.reversedBy]) if (u) userIds.add(String(u));
    const [users, entries] = await Promise.all([
        User.find({ organizationId, _id: { $in: [...userIds] } }).select("firstName lastName").lean(),
        JournalEntry.find({ organizationId, sourceId: { $in: docs.map((w) => w._id) } }).select("sourceId reversalOf").lean(),
    ]);
    const userOf = new Map(users.map((u) => [String(u._id), { id: String(u._id), name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() }]));
    const entryOf = new Map();
    const reversalOf = new Map();
    for (const e of entries) (e.reversalOf ? reversalOf : entryOf).set(String(e.sourceId), String(e._id));
    const person = (id) => userOf.get(String(id)) ?? { id: String(id), name: "" };
    return docs.map((w) => ({
        _id: String(w._id),
        customerId: String(w.customerId),
        customerName: w.customerName ?? "",
        branchId: String(w.branchId),
        amount: w.amount,
        reason: w.reason,
        balanceBefore: w.balanceBefore,
        balanceAfter: w.balanceAfter,
        status: w.status,
        createdBy: person(w.createdBy),
        createdAt: w.createdAt,
        reversedAt: w.reversedAt ?? null,
        reversedBy: w.reversedBy ? person(w.reversedBy) : null,
        reversalReason: w.reversalReason ?? null,
        entryId: entryOf.get(String(w._id)) ?? null,
        reversalEntryId: reversalOf.get(String(w._id)) ?? null,
    }));
}

const shapeOne = async (organizationId, doc) => (await shapeWriteOffs(organizationId, [doc]))[0];

const balanceOf = async (customerId, organizationId) => {
    const c = await Customer.findOne({ _id: customerId, organizationId }).select("currentBalance").lean();
    return round2(c?.currentBalance ?? 0);
};

// ── Create ─────────────────────────────────────────────────────────────────

async function replayOf(organizationId, idempotencyKey, fingerprint, session = null) {
    const existing = await CustomerWriteOff.findOne({ organizationId, idempotencyKey }).session(session).lean();
    if (!existing) return null;
    const { _id, amount, createdAt, fingerprint: hash } = existing;
    assertSameDetails({ hash: fingerprint, viewer: OWNER_VIEWER, label: "write-off", saved: { _id, amount, createdAt, hash } });
    return existing;
}

/** Returns { writeOff, currentBalance, replayed }. */
export async function createWriteOff({ organizationId, userId, customerId, input, idempotencyKey }) {
    if (!mongoose.isValidObjectId(customerId)) throw new AppError(404, "Customer not found");
    const amount = round2(input.amount);
    const reason = String(input.reason).trim();
    const fingerprint = fingerprintOf({ customerId, amount, reason });

    const replayResult = async (doc) => ({
        writeOff: await shapeOne(organizationId, doc), currentBalance: await balanceOf(doc.customerId, organizationId), replayed: true,
    });

    const early = await replayOf(organizationId, idempotencyKey, fingerprint);
    if (early) return replayResult(early);

    // The Bad debts account for a chart that predates it: created BEFORE the
    // transaction (no upsert inside it). Only when the books are on.
    if (ledgerEnabled() && await getLedger(null, organizationId)) await ensureAccount(organizationId, "bad_debts");

    let saved;
    try {
        saved = await runInTransaction(async (session) => {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint, session);
            if (replay) return { doc: replay, replayed: true };

            const customer = await Customer.findOne({ _id: customerId, organizationId }).session(session).lean();
            if (!customer) throw new AppError(404, "Customer not found");
            const current = round2(customer.currentBalance);
            if (!(current > 0)) {
                throw new AppError(400, "This customer owes nothing, so there is nothing to write off", { code: "BUSINESS_RULE", field: "amount" });
            }

            // Only succeeds if the balance still covers the amount at this moment.
            const newBalance = await incrementBalance(
                customerId, organizationId, -amount, session,
                { currentBalance: { $gte: amount - 0.001 } },
            );
            if (newBalance === null) {
                const fresh = await Customer.findOne({ _id: customerId, organizationId }).select("currentBalance").session(session).lean();
                throw new AppError(
                    400,
                    `The amount is more than the customer owes (balance: ${round2(fresh?.currentBalance).toFixed(2)})`,
                    { code: "BUSINESS_RULE", field: "amount" },
                );
            }

            const writeOff = new CustomerWriteOff({
                organizationId,
                customerId,
                customerName: customer.name,
                branchId: customer.branchId,
                amount,
                reason,
                balanceBefore: round2(newBalance + amount),
                balanceAfter: newBalance,
                idempotencyKey,
                fingerprint,
                createdBy: userId,
            });
            await writeOff.save({ session });

            await LedgerEntry.create([{
                organizationId,
                branchId: customer.branchId,
                customerId,
                type: "writeoff",
                amount,
                balanceAfter: newBalance,
                referenceWriteOffId: writeOff._id,
                note: reason,
                createdBy: userId,
            }], { session });

            // Dr Bad debts / Cr Customer dues. Same transaction, soft failure, repairable by repost.
            await post(session, organizationId, () => customerWriteOffDraft({ writeOff: writeOff.toObject(), userId }));

            return { doc: writeOff.toObject(), replayed: false, currentBalance: newBalance };
        });
    } catch (err) {
        // A concurrent request with the same key committed first: answer like a replay.
        if (err?.code === 11000 && /idempotencyKey/.test(String(err.message))) {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint);
            if (replay) return replayResult(replay);
        }
        // The loser of a race may fail the balance check before the duplicate key.
        if (err instanceof AppError && err.status === 400) {
            const replay = await replayOf(organizationId, idempotencyKey, fingerprint);
            if (replay) return replayResult(replay);
        }
        throw err;
    }
    if (saved.replayed) return replayResult(saved.doc);
    return { writeOff: await shapeOne(organizationId, saved.doc), currentBalance: saved.currentBalance, replayed: false };
}

// ── Reverse ────────────────────────────────────────────────────────────────

const alreadyReversed = () => new AppError(409, "This write-off was already reversed", { code: "WRITEOFF_REVERSED" });

/** Returns { writeOff, currentBalance }. */
export async function reverseWriteOff({ organizationId, userId, id, reason }) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const cleanReason = String(reason ?? "").trim();
    // The guarded $set skips the schema validators, so the service enforces the length.
    if (cleanReason.length < 3 || cleanReason.length > 300) {
        throw new AppError(400, "Give a reason (3 to 300 letters)", { code: "VALIDATION_ERROR", field: "reason" });
    }

    const out = await runInTransaction(async (session) => {
        const wo = await CustomerWriteOff.findOne({ _id: id, organizationId }).session(session).lean();
        if (!wo) throw notFound();
        if (wo.status === "reversed") throw alreadyReversed();

        // Ledger gates only when the books have started. Not started = balance and statement only.
        const ledger = await getLedger(session, organizationId);
        if (ledger) {
            if (!ledgerEnabled()) {
                throw new AppError(409, "The books are paused, so this write-off cannot be reversed right now", { code: "LEDGER_PAUSED" });
            }
            if (ledger.openingPending) {
                throw new AppError(409, "The books are still starting. Try again in a minute", { code: "LEDGER_OPENING_PENDING" });
            }
        }

        const now = new Date();
        const flip = await CustomerWriteOff.updateOne(
            { _id: wo._id, organizationId, status: "active" },
            { $set: { status: "reversed", reversedAt: now, reversedBy: userId, reversalReason: cleanReason } },
            { session },
        );
        if (flip.matchedCount !== 1) throw alreadyReversed();

        const newBalance = await incrementBalance(wo.customerId, organizationId, wo.amount, session);
        if (newBalance === null) throw new AppError(404, "Customer not found");

        await LedgerEntry.create([{
            organizationId,
            branchId: wo.branchId,
            customerId: wo.customerId,
            type: "writeoff_reversal",
            amount: wo.amount,
            balanceAfter: newBalance,
            referenceWriteOffId: wo._id,
            note: cleanReason,
            createdBy: userId,
        }], { session });

        if (ledger) {
            const r = await reverseBySource(session, organizationId, {
                sourceType: "customer_writeoff", sourceId: wo._id, userId, memo: `Write-off reversed: ${cleanReason}`,
            });
            if (r.reversed !== 1) {
                throw new AppError(
                    409,
                    "The books have no entry for this write-off (it was made before the books started, or it was never posted), so it cannot be reversed now",
                    { code: "WRITEOFF_ENTRY_MISSING" },
                );
            }
        }
        return { customerBalance: newBalance };
    });
    const writeOff = await getWriteOff({ organizationId, id });
    return { writeOff, currentBalance: out.customerBalance };
}

// ── Read ───────────────────────────────────────────────────────────────────

export async function getWriteOff({ organizationId, id }) {
    if (!mongoose.isValidObjectId(id)) throw notFound();
    const doc = await CustomerWriteOff.findOne({ _id: id, organizationId }).lean();
    if (!doc) throw notFound();
    return shapeOne(organizationId, doc);
}

/** Newest first. `from`/`to` are Karachi days (inclusive) on createdAt. */
export async function listWriteOffs({ organizationId, from, to, status, customerId, page = 1, limit = 50 }) {
    const filter = { organizationId: oid(organizationId) };
    if (from || to) {
        filter.createdAt = {
            ...(from ? { $gte: localMidnight(from) } : {}),
            ...(to ? { $lt: localMidnight(addDays(to, 1)) } : {}),
        };
    }
    if (status) filter.status = status;
    if (customerId) filter.customerId = oid(customerId);
    const [docs, total] = await Promise.all([
        CustomerWriteOff.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).maxTimeMS(15000).lean(),
        CustomerWriteOff.countDocuments(filter).maxTimeMS(15000),
    ]);
    return { items: await shapeWriteOffs(organizationId, docs), page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) };
}
