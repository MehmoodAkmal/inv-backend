import crypto from "crypto";
import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import Organization from "../../Schemas/organization.js";
import { addDays, localMidnight, PeriodError, parseDateString, todayLocal } from "../../utils/period.js";
import { AppError } from "../../utils/transaction.js";
import { normalSide, PRESET_CHART } from "./chart.js";

/**
 * Ledger reports, read only (plans/general-ledger-phase2.md section 10):
 * trial balance, account ledger, entry detail, chart list.
 *
 * - Karachi days only (utils/period.js). "As of D" means entries with
 *   date < localMidnight(D + 1 day).
 * - Money is summed in integer paisa inside Mongo and returned in rupees.
 * - Every aggregate and find carries maxTimeMS so a slow query on a shared
 *   free cluster fails fast (503 REPORT_TOO_SLOW) instead of piling up.
 * - NO cache on purpose: a cached balance could be stale right after a
 *   posting (and on Vercel each instance has its own memory, so a posting on
 *   one instance could not clear another's cache). The owner would see a
 *   trial balance that disagrees with the day they just closed.
 * - Phase 4 snapshots do not exist yet: the trial balance scans every entry
 *   from go-live to asOf. Fine for the first weeks.
 */

export const REPORT_MAX_TIME_MS = 15000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

export const oid = (v) => new mongoose.Types.ObjectId(String(v));
export const rs = (paisa) => (paisa === 0 ? 0 : paisa / 100);
export const headKey = (b) => (b ? String(b) : null);

export const badRequest = (message, field) => new AppError(400, message, { code: "VALIDATION_ERROR", field });

/** Turns Mongo's "operation exceeded time limit" into a clear 503. */
export async function guarded(promise) {
    try {
        return await promise;
    } catch (err) {
        if (err?.code === 50 || err?.codeName === "MaxTimeMSExpired") {
            throw new AppError(503, "This report is taking too long. Try a shorter date range.", { code: "REPORT_TOO_SLOW" });
        }
        throw err;
    }
}

export function parseDay(value, label) {
    try {
        parseDateString(value, label);
    } catch (err) {
        if (err instanceof PeriodError) throw badRequest(err.message, label);
        throw err;
    }
    return value;
}

/** "all" | "head" | an active-or-not branch of this organization. */
export async function resolveBranchParam(organizationId, raw) {
    const branch = raw == null || raw === "" ? "all" : String(raw);
    if (branch === "all" || branch === "head") return { branch, branchId: null };
    if (!mongoose.isValidObjectId(branch)) throw badRequest("branch must be all, head or a branch id", "branch");
    const exists = await Branch.exists({ _id: branch, organizationId });
    if (!exists) throw new AppError(404, "Branch not found");
    return { branch, branchId: oid(branch) };
}

/**
 * null when the ledger has not started, `{ openingPending: true }` between the
 * two phases of Start (the opening entry is not written yet, so a report would
 * be wrong), else the ledger's { startedAt, startDate }.
 */
export async function ledgerOf(organizationId) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").maxTimeMS(REPORT_MAX_TIME_MS).lean();
    if (!org?.ledger?.startedAt) return null;
    if (org.ledger.openingPending === true) return { openingPending: true };
    return { startedAt: org.ledger.startedAt, startDate: org.ledger.startDate };
}

/** The body of a report when the ledger is not ready (not started, or Start unfinished); else null. */
export const notReady = (ledger) => {
    if (!ledger) return { started: false };
    if (ledger.openingPending) return { started: false, openingPending: true };
    return null;
};

// Early warning (phase 4 step 4.0): logs LEDGER_REPORT_SLOW above 2.5 s, before the 3 s trigger of plans/general-ledger-phase4.md.
export const SLOW_REPORT_MS = 2500;

/**
 * THE shared journal sum (the Phase 4 seam: only its insides change when
 * snapshots arrive). ONE aggregate over entries with scanFrom <= date < scanTo,
 * grouped by { account, branch partition }, with one Dr and one Cr sum per
 * bucket, in integer paisa. At most about 100 rows come back (accounts x
 * branches), whatever the size of the journal.
 *
 * buckets: [{ key, from, to }] (Dates, from inclusive, to exclusive; a null
 * side is open). Returns [{ accountId, branchId|null, <key>Dr, <key>Cr }].
 */
export async function sumLines({ organizationId, scanFrom, scanTo, buckets, accountIds = null, maxTimeMS = REPORT_MAX_TIME_MS }) {
    const paisa = (field) => ({ $round: [{ $multiply: [field, 100] }, 0] });
    const inBucket = ({ from, to }) => {
        const parts = [];
        if (from) parts.push({ $gte: ["$date", from] });
        if (to) parts.push({ $lt: ["$date", to] });
        return parts.length ? { $and: parts } : true;
    };
    const group = { _id: { a: "$lines.accountId", b: "$lines.branchId" } };
    for (const b of buckets) {
        group[`${b.key}Dr`] = { $sum: { $cond: [inBucket(b), paisa("$lines.debit"), 0] } };
        group[`${b.key}Cr`] = { $sum: { $cond: [inBucket(b), paisa("$lines.credit"), 0] } };
    }
    const date = {};
    if (scanFrom) date.$gte = scanFrom;
    if (scanTo) date.$lt = scanTo;
    const started = Date.now();
    const grouped = await guarded(JournalEntry.aggregate([
        { $match: { organizationId: oid(organizationId), ...(scanFrom || scanTo ? { date } : {}) } },
        { $unwind: "$lines" },
        ...(accountIds ? [{ $match: { "lines.accountId": { $in: accountIds.map(oid) } } }] : []),
        { $group: group },
    ]).option({ maxTimeMS }).allowDiskUse(true).exec());
    const ms = Date.now() - started;
    if (ms > SLOW_REPORT_MS) console.warn("LEDGER_REPORT_SLOW", { ms, rows: grouped.length });

    return grouped.map((g) => {
        const out = { accountId: String(g._id.a), branchId: headKey(g._id.b) };
        for (const b of buckets) { out[`${b.key}Dr`] = g[`${b.key}Dr`]; out[`${b.key}Cr`] = g[`${b.key}Cr`]; }
        return out;
    });
}

export const accountOut = (a) => ({
    id: String(a._id),
    code: a.code,
    systemKey: a.systemKey ?? null,
    name: a.name,
    nameUr: a.nameUr ?? null,
    type: a.type,
    group: a.group,
    ...(a.branchId !== undefined ? { branchId: headKey(a.branchId) } : {}),
});

// The Urdu names of the preset chart live in chart.js; Account docs store English only.
const URDU = new Map(PRESET_CHART.map((p) => [p.systemKey, p.nameUr]));
export const withUrdu = (a) => ({ ...a, nameUr: a.systemKey ? URDU.get(a.systemKey) ?? null : null });

// ── Trial balance ──────────────────────────────────────────────────────────

export async function trialBalance({ organizationId, asOf, branch: branchParam }) {
    const day = asOf ? parseDay(asOf, "asOf") : todayLocal();
    const { branch, branchId } = await resolveBranchParam(organizationId, branchParam);

    const ledger = await ledgerOf(organizationId);
    const waiting = notReady(ledger);
    if (waiting) return waiting;
    if (day < ledger.startDate) return { started: true, beforeStart: true, startDate: ledger.startDate, asOf: day };

    const end = localMidnight(addDays(day, 1));
    const summed = await sumLines({
        organizationId, scanFrom: ledger.startedAt, scanTo: end, buckets: [{ key: "all", from: null, to: null }],
    });
    const partition = branch === "all" ? null : (branch === "head" ? "head" : String(branchId));
    const perAccount = new Map();
    for (const r of summed) {
        if (partition === "head" ? r.branchId !== null : (partition !== null && r.branchId !== partition)) continue;
        perAccount.set(r.accountId, (perAccount.get(r.accountId) ?? 0) + r.allDr - r.allCr);
    }
    const accounts = perAccount.size
        ? await Account.find({ _id: { $in: [...perAccount.keys()] }, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean()
        : [];

    let hoNet = 0;
    const rows = [];
    for (const account of accounts) {
        const net = perAccount.get(String(account._id));
        if (account.systemKey === "ho_account") {
            hoNet += net;
            if (branch === "all") continue; // hidden in the All view; its net must be 0
        }
        if (net === 0) continue;
        const a = withUrdu(account);
        const side = normalSide(a);
        rows.push({
            account: accountOut({ ...a, branchId: account.branchId ?? null }),
            debit: rs(Math.max(net, 0)),
            credit: rs(Math.max(-net, 0)),
            normalSide: side,
            balance: rs(side === "debit" ? net : -net),
        });
    }
    rows.sort((x, y) => String(x.account.code).localeCompare(String(y.account.code)));

    const paisa = (v) => Math.round(v * 100);
    const debit = rs(rows.reduce((s, r) => s + paisa(r.debit), 0));
    const credit = rs(rows.reduce((s, r) => s + paisa(r.credit), 0));
    const hoAccountNet = branch === "all" ? rs(hoNet) : null;
    const balanced = debit === credit && (branch !== "all" || hoNet === 0);

    return {
        started: true,
        beforeStart: false,
        startDate: ledger.startDate,
        asOf: day,
        branch,
        rows,
        totals: { debit, credit },
        hoAccountNet,
        balanced,
    };
}

// ── Chart list ─────────────────────────────────────────────────────────────

export async function listAccounts({ organizationId }) {
    const [accounts, branches] = await Promise.all([
        Account.find({ organizationId }).sort({ code: 1 }).maxTimeMS(REPORT_MAX_TIME_MS).lean(),
        Branch.find({ organizationId }).select("name").maxTimeMS(REPORT_MAX_TIME_MS).lean(),
    ]);
    const names = new Map(branches.map((b) => [String(b._id), b.name]));
    return accounts.map((a) => ({
        ...accountOut(withUrdu(a)),
        isMoney: !!a.isMoney,
        branchId: headKey(a.branchId),
        branchName: a.branchId ? names.get(String(a.branchId)) ?? null : null,
        isActive: a.isActive !== false,
    }));
}

// ── Account ledger ─────────────────────────────────────────────────────────
//
// Running balance and paging: the response carries `nextCursor`, an HMAC
// signed token with {date, _id of the last entry, running balance after it,
// opening, closing} and the query it belongs to. Page 1 runs ONE aggregate
// over the account's entries up to `to` (the multikey index
// {org, lines.accountId, date, _id}) that gives opening and closing at once;
// every later page is just an index range read of `limit` entries and starts
// from the cursor's balance. So the cost per page is bounded by `limit`,
// whatever the size of the journal, and the balance is continuous by
// construction. The token is signed, so a changed cursor is refused.

const secret = () => process.env.ACCESS_SECRET || "ledger-cursor";
const sign = (payload) => crypto.createHmac("sha256", secret()).update(payload).digest("base64url").slice(0, 22);

function encodeCursor(data) {
    const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
    return `${payload}.${sign(payload)}`;
}

function decodeCursor(token, query) {
    const [payload, sig] = String(token).split(".");
    const ok = payload && sig && sig.length === 22 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(payload)));
    let data = null;
    if (ok) {
        try { data = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { data = null; }
    }
    if (!data || data.q !== query || !mongoose.isValidObjectId(data.i) || !Number.isFinite(data.d)) {
        throw badRequest("This page link is not valid any more. Reload the report.", "after");
    }
    return data;
}

export function clampLimit(raw) {
    const n = raw == null || raw === "" ? DEFAULT_LIMIT : Number(raw);
    if (!Number.isInteger(n) || n < 1) throw badRequest("limit must be a whole number of 1 or more", "limit");
    return Math.min(n, MAX_LIMIT);
}

export async function accountLines({ organizationId, accountId, from, to, branch: branchParam, limit: rawLimit, after }) {
    if (!mongoose.isValidObjectId(accountId)) throw new AppError(404, "Account not found");
    const limit = clampLimit(rawLimit);
    const today = todayLocal();
    const fromDay = from ? parseDay(from, "from") : `${today.slice(0, 7)}-01`;
    const toDay = to ? parseDay(to, "to") : today;
    if (fromDay > toDay) throw badRequest("from must not be after to", "from");
    const { branch, branchId } = await resolveBranchParam(organizationId, branchParam);

    const account = await Account.findOne({ _id: accountId, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean();
    if (!account) throw new AppError(404, "Account not found");
    const ledger = await ledgerOf(organizationId);
    const waiting = notReady(ledger);
    if (waiting) return waiting;

    const fromStart = localMidnight(fromDay);
    const toEnd = localMidnight(addDays(toDay, 1));
    const side = normalSide(account);
    const sign1 = side === "debit" ? 1 : -1;
    const aid = oid(accountId);
    const lineMatch = { "lines.accountId": aid, ...(branch === "all" ? {} : { "lines.branchId": branch === "head" ? null : branchId }) };
    const query = [accountId, fromDay, toDay, branch].join("|");

    let opening; let closing; let running; let cursor = null;
    if (after) {
        cursor = decodeCursor(after, query);
        opening = cursor.o; closing = cursor.c; running = cursor.b;
    } else {
        const [totals] = await guarded(JournalEntry.aggregate([
            { $match: { organizationId: oid(organizationId), "lines.accountId": aid, date: { $gte: ledger.startedAt, $lt: toEnd } } },
            { $unwind: "$lines" },
            { $match: lineMatch },
            { $group: {
                _id: null,
                openNet: { $sum: { $cond: [{ $lt: ["$date", fromStart] }, { $subtract: [
                    { $round: [{ $multiply: ["$lines.debit", 100] }, 0] },
                    { $round: [{ $multiply: ["$lines.credit", 100] }, 0] },
                ] }, 0] } },
                rangeNet: { $sum: { $cond: [{ $lt: ["$date", fromStart] }, 0, { $subtract: [
                    { $round: [{ $multiply: ["$lines.debit", 100] }, 0] },
                    { $round: [{ $multiply: ["$lines.credit", 100] }, 0] },
                ] }] } },
            } },
        ]).option({ maxTimeMS: REPORT_MAX_TIME_MS }).exec());
        opening = sign1 * (totals?.openNet ?? 0);
        closing = opening + sign1 * (totals?.rangeNet ?? 0);
        running = opening;
    }

    const filter = {
        organizationId: oid(organizationId),
        ...(branch === "all" ? { "lines.accountId": aid } : { lines: { $elemMatch: { accountId: aid, branchId: branch === "head" ? null : branchId } } }),
        date: { $gte: fromStart, $lt: toEnd },
    };
    if (cursor) {
        const d = new Date(cursor.d);
        filter.$or = [{ date: { $gt: d } }, { date: d, _id: { $gt: oid(cursor.i) } }];
        // Keep the lower bound of the range as an AND, not replaced by $or.
    }
    const entries = await guarded(JournalEntry.find(filter)
        .select("date memo sourceType sourceId postingKey lines")
        .sort({ date: 1, _id: 1 })
        .limit(limit + 1)
        .maxTimeMS(REPORT_MAX_TIME_MS)
        .lean());

    const page = entries.slice(0, limit);
    const rows = [];
    let lastRunning = running;
    for (const e of page) {
        let dr = 0; let cr = 0; let rowBranch;
        for (const l of e.lines) {
            if (String(l.accountId) !== accountId) continue;
            if (branch !== "all" && (headKey(l.branchId) !== (branch === "head" ? null : String(branchId)))) continue;
            dr += Math.round(l.debit * 100); cr += Math.round(l.credit * 100);
            rowBranch = rowBranch === undefined ? headKey(l.branchId) : (rowBranch === headKey(l.branchId) ? rowBranch : "mixed");
        }
        lastRunning += sign1 * (dr - cr);
        rows.push({
            entryId: String(e._id),
            date: e.date,
            memo: e.memo ?? "",
            sourceType: e.sourceType,
            sourceId: String(e.sourceId),
            branchId: rowBranch === "mixed" ? null : rowBranch ?? null,
            debit: rs(dr),
            credit: rs(cr),
            runningBalance: rs(lastRunning),
        });
    }
    const hasMore = entries.length > limit;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
        ? encodeCursor({ d: new Date(last.date).getTime(), i: String(last._id), b: lastRunning, o: opening, c: closing, q: query })
        : null;

    return {
        started: true,
        account: accountOut(withUrdu({ ...account, branchId: account.branchId ?? null })),
        normalSide: side,
        from: fromDay,
        to: toDay,
        branch,
        opening: rs(opening),
        rows,
        closing: rs(closing),
        nextCursor,
    };
}

// ── One entry ──────────────────────────────────────────────────────────────

export async function entryDetail({ organizationId, entryId }) {
    if (!mongoose.isValidObjectId(entryId)) throw new AppError(404, "Entry not found");
    const entry = await JournalEntry.findOne({ _id: entryId, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean();
    if (!entry) throw new AppError(404, "Entry not found");

    const [accounts, branches, reversal] = await Promise.all([
        Account.find({ _id: { $in: entry.lines.map((l) => l.accountId) }, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean(),
        Branch.find({ organizationId }).select("name").maxTimeMS(REPORT_MAX_TIME_MS).lean(),
        JournalEntry.findOne({ organizationId, reversalOf: entry._id }).select("_id").maxTimeMS(REPORT_MAX_TIME_MS).lean(),
    ]);
    const byId = new Map(accounts.map((a) => [String(a._id), a]));
    const branchName = new Map(branches.map((b) => [String(b._id), b.name]));

    const lines = entry.lines.map((l) => {
        const a = byId.get(String(l.accountId));
        return {
            account: a ? accountOut(withUrdu(a)) : { id: String(l.accountId), name: "(removed account)" },
            branchId: headKey(l.branchId),
            branchName: l.branchId ? branchName.get(String(l.branchId)) ?? null : null,
            debit: l.debit,
            credit: l.credit,
        };
    });
    return {
        id: String(entry._id),
        date: entry.date,
        monthKey: entry.monthKey,
        memo: entry.memo ?? "",
        sourceType: entry.sourceType,
        sourceId: String(entry.sourceId),
        postingKey: entry.postingKey,
        reversalOf: entry.reversalOf ? String(entry.reversalOf) : null,
        reversedBy: reversal ? String(reversal._id) : null,
        createdAt: entry.createdAt,
        lines,
        totals: {
            debit: rs(lines.reduce((s, l) => s + Math.round(l.debit * 100), 0)),
            credit: rs(lines.reduce((s, l) => s + Math.round(l.credit * 100), 0)),
        },
    };
}
