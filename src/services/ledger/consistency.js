import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import Customer from "../../Schemas/customer.js";
import DayClose from "../../Schemas/dayClose.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import Organization from "../../Schemas/organization.js";
import StockBatch from "../../Schemas/stockBatch.js";
import StockTransfer from "../../Schemas/stockTransfer.js";
import Supplier from "../../Schemas/supplier.js";
import { ledgerDrawerBalance } from "./dayCloseHooks.js";

/**
 * The books against the business documents (plan section 11, `ledger:check`).
 * A library: the `ledger:check` script, the Start response and the Phase 3
 * Checks page (services/ledger/checks.js) all call these checks. Reads only.
 *
 * Checks (key, severity):
 *   balanced    error  every entry balances, in total and in every branch
 *                      partition; total debits = total credits. Derived from
 *                      the account nets (cheap); only a failure searches the
 *                      journal for the entries (max 20, 10 s)
 *   hoAccount   error  the Head office account nets to 0 business-wide
 *   partitions  error  every line's branch is a branch of this organization
 *                      and every account one of its accounts (Checks page only)
 *   ar          error  Customer dues per branch = the customers' balances
 *   ap          error  Supplier dues = the suppliers' balances
 *   inventory   error  Stock per branch within toleranceRs (default Rs 1) of
 *                      the stock lots' value; none at Head office
 *   transit     error  Stock in transit = the transfers still sent
 *   drawer      warn   each branch's drawer as of its last posted close =
 *                      what was left in it (late items make this differ; it
 *                      is information, not a failure of the books)
 * `ok` is true when every "error" check passes.
 *
 * checkLedger() runs CHECK_KEYS only (the Start response calls it, so nothing
 * slow belongs there). `partitions`, and the balance-sheet based `sheet` and
 * `branchSum` (checks.js), are for the Checks page.
 *
 * Every check object has: key, label, severity, ok, problems[] (raw text for
 * support), status "ok"|"fail"|"too_slow", tolerance {amount, unit}, books,
 * documents, difference (rupees), rows [{branchId|null, branchName, books,
 * documents, difference}], hint. Plus check specific extras (debit, credit,
 * balance, branches, branchesChecked) kept from the first version.
 *
 * Every query has maxTimeMS and allowDiskUse. A query that runs out of time
 * makes that check "too_slow" (it never throws), and the other checks still run.
 *
 * Money is compared in whole paisa.
 */

export const CHECK_KEYS = Object.freeze(["balanced", "hoAccount", "ar", "ap", "inventory", "transit", "drawer"]);

/** Longest a single query may run for the ledger:check script and Start. */
export const SCRIPT_MAX_TIME_MS = 20000;
/** The per-entry search that follows a failed `balanced`. */
const ENTRY_SEARCH_MS = 10000;
const ENTRY_SEARCH_LIMIT = 20;

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const paisa = (v) => Math.round((Number(v) || 0) * 100);
const rs = (p) => (p === 0 ? 0 : p / 100);
const headKey = (b) => (b ? String(b) : "head");
const branchIdOf = (key) => (key === "head" ? null : key);

export const isTimeout = (err) => err?.code === 50 || err?.codeName === "MaxTimeMSExpired" || err?.code === "REPORT_TOO_SLOW";

/** The error a query hook (tests) or the deadline throws: same shape as Mongo's. */
export const timeoutError = (message = "operation exceeded time limit") => Object.assign(new Error(message), { code: 50, codeName: "MaxTimeMSExpired" });

const TOLERANCE_ZERO = { amount: 0, unit: "rupees" };

/**
 * The check object. `problems` decides ok/status. books/documents are paisa
 * (converted here), `rows` are { branch: key|null, books, documents } in paisa.
 */
export function buildCheck(def, { problems = [], books = null, documents = null, rows = [], tolerance, hint, extra = {} }) {
    const failed = problems.length > 0;
    const diff = books === null || documents === null ? null : books - documents;
    return {
        key: def.key,
        label: typeof def.label === "function" ? def.label(tolerance) : def.label,
        severity: def.severity,
        ok: !failed,
        problems,
        status: failed ? "fail" : "ok",
        tolerance: tolerance ?? TOLERANCE_ZERO,
        books: books === null ? null : rs(books),
        documents: documents === null ? null : rs(documents),
        difference: diff === null ? null : rs(diff),
        rows: rows.map((r) => ({
            branchId: r.branchId ?? null,
            branchName: r.branchName ?? null,
            books: rs(r.books),
            documents: rs(r.documents),
            difference: rs(r.books - r.documents),
        })),
        hint: failed ? (hint ?? def.hint) : "none",
        ...extra,
    };
}

/** A check that could not finish in time. Never ok, never a failure of the books. */
export function tooSlowCheck(def, tolerance) {
    return {
        key: def.key,
        label: typeof def.label === "function" ? def.label(tolerance) : def.label,
        severity: def.severity,
        ok: false,
        problems: ["The check took too long and was stopped. Try again later."],
        status: "too_slow",
        tolerance: tolerance ?? TOLERANCE_ZERO,
        books: null,
        documents: null,
        difference: null,
        rows: [],
        hint: "support",
    };
}

/**
 * What the checks of one run share: the organization, branches and accounts,
 * and the account nets (each loaded once, on first use). `maxMs()` is the time
 * a query may take: maxTimeMS, or what is left before the deadline.
 * `beforeQuery(name)` is a hook for tests (throw timeoutError() to simulate).
 */
export function makeContext({ organizationId, session = null, ledger, toleranceRs = 1, maxTimeMS = SCRIPT_MAX_TIME_MS, deadline = null, beforeQuery = null }) {
    const memo = new Map();
    const once = (key, load) => {
        if (!memo.has(key)) memo.set(key, load());
        return memo.get(key);
    };
    const ctx = {
        organizationId, session, ledger, toleranceRs, memo,
        /** Time allowed for the next query; throws a timeout once the section deadline has passed. */
        maxMs() {
            const left = deadline === null ? maxTimeMS : Math.min(maxTimeMS, deadline - Date.now());
            if (left < 50) throw timeoutError("section deadline reached");
            return Math.floor(left);
        },
        async query(name) {
            if (beforeQuery) await beforeQuery(name);
            return ctx.maxMs();
        },
        once,
        accounts: () => once("accounts", async () => {
            const ms = await ctx.query("accounts");
            const list = await Account.find({ organizationId }).select("systemKey name branchId").session(session).maxTimeMS(ms).lean();
            return { list, keyOf: new Map(list.map((a) => [String(a._id), a.systemKey ?? a.name])) };
        }),
        branches: () => once("branches", async () => {
            const ms = await ctx.query("branches");
            const list = await Branch.find({ organizationId }).select("name").session(session).maxTimeMS(ms).lean();
            return new Map(list.map((b) => [String(b._id), b.name]));
        }),
        nets: () => once("nets", async () => accountNets(organizationId, session, await ctx.query("nets"))),
    };
    /** The net (debit - credit, paisa) of a system account, in one branch partition, or "all" of them. */
    ctx.netOf = async (systemKey, branch = "all") => {
        const { keyOf } = await ctx.accounts();
        const nets = await ctx.nets();
        return nets
            .filter((n) => keyOf.get(n.accountId) === systemKey && (branch === "all" || n.branch === headKey(branch)))
            .reduce((s, n) => s + n.net, 0);
    };
    return ctx;
}

/** Net debit per (account, branch partition) over the whole journal, in paisa. */
async function accountNets(organizationId, session, maxTimeMS = SCRIPT_MAX_TIME_MS) {
    const rows = await JournalEntry.aggregate([
        { $match: { organizationId: oid(organizationId) } },
        { $unwind: "$lines" },
        { $group: {
            _id: { a: "$lines.accountId", b: "$lines.branchId" },
            dr: { $sum: { $round: [{ $multiply: ["$lines.debit", 100] }, 0] } },
            cr: { $sum: { $round: [{ $multiply: ["$lines.credit", 100] }, 0] } },
        } },
    ]).option({ maxTimeMS }).allowDiskUse(true).session(session ?? null);
    return rows.map((r) => ({ accountId: String(r._id.a), branch: headKey(r._id.b), dr: r.dr, cr: r.cr, net: r.dr - r.cr }));
}

const rowOf = (branchNames, key, books, documents) => ({
    branchId: branchIdOf(key), branchName: key === "head" ? null : (branchNames.get(key) ?? null), books, documents,
});
const nameOf = (branchNames, key) => (key === "head" ? "Head office" : (branchNames.get(key) ?? key));

// ── The checks. Each takes the shared context and returns a check object. ──

const DEFS = {
    balanced: { key: "balanced", label: "Every entry balances (total and per branch)", severity: "error", hint: "support" },
    hoAccount: { key: "hoAccount", label: "Head office account nets to 0", severity: "error", hint: "support" },
    partitions: { key: "partitions", label: "Every line belongs to a branch and an account of this business", severity: "error", hint: "support" },
    ar: { key: "ar", label: "Customer dues = customers' balances", severity: "error", hint: "support" },
    ap: { key: "ap", label: "Supplier dues = suppliers' balances", severity: "error", hint: "support" },
    inventory: { key: "inventory", label: (tol) => `Stock = stock lots' value (Rs ${tol?.amount ?? 1} per branch)`, severity: "error", hint: "support" },
    transit: { key: "transit", label: "Stock in transit = transfers still sent", severity: "error", hint: "support" },
    drawer: { key: "drawer", label: "Cash drawer at the last close = cash left in it", severity: "warn", hint: "wait" },
};
export const CHECK_DEFS = DEFS;

async function balanced(ctx) {
    const branchNames = await ctx.branches();
    const nets = await ctx.nets();
    const problems = [];
    const byBranch = new Map(); // partition -> { dr, cr }
    for (const n of nets) {
        const cur = byBranch.get(n.branch) ?? { dr: 0, cr: 0 };
        cur.dr += n.dr;
        cur.cr += n.cr;
        byBranch.set(n.branch, cur);
    }
    const dr = nets.reduce((s, n) => s + n.dr, 0);
    const cr = nets.reduce((s, n) => s + n.cr, 0);
    const badBranches = [...byBranch].filter(([, v]) => v.dr !== v.cr);

    if (dr !== cr) problems.push(`total debits Rs ${rs(dr)} differ from total credits Rs ${rs(cr)}`);
    for (const [b, v] of badBranches) problems.push(`${nameOf(branchNames, b)}: debits Rs ${rs(v.dr)}, credits Rs ${rs(v.cr)}`);

    if (problems.length) {
        // Only now look for the entries, with a cap on how much and how long.
        try {
            const ms = Math.min(ENTRY_SEARCH_MS, await ctx.query("balanced.entries"));
            const bad = await JournalEntry.aggregate([
                { $match: { organizationId: oid(ctx.organizationId) } },
                { $unwind: "$lines" },
                { $group: {
                    _id: { e: "$_id", b: "$lines.branchId" },
                    net: { $sum: { $subtract: [
                        { $round: [{ $multiply: ["$lines.debit", 100] }, 0] },
                        { $round: [{ $multiply: ["$lines.credit", 100] }, 0] },
                    ] } },
                } },
                { $match: { net: { $ne: 0 } } },
                { $limit: ENTRY_SEARCH_LIMIT },
            ]).option({ maxTimeMS: ms }).allowDiskUse(true).session(ctx.session ?? null);
            for (const r of bad) problems.push(`entry ${r._id.e} is out of balance by Rs ${rs(r.net)} in ${r._id.b ? `branch ${r._id.b}` : "Head office"}`);
        } catch (err) {
            if (!isTimeout(err)) throw err;
            problems.push("the entries could not be listed in time");
        }
    }
    const rows = [...byBranch].map(([b, v]) => rowOf(branchNames, b, v.dr, v.cr)).sort((a, b) => String(a.branchName).localeCompare(String(b.branchName)));
    return buildCheck(DEFS.balanced, { problems, books: dr, documents: cr, rows, extra: { debit: rs(dr), credit: rs(cr) } });
}

async function hoAccount(ctx) {
    const branchNames = await ctx.branches();
    const { keyOf } = await ctx.accounts();
    const nets = (await ctx.nets()).filter((n) => keyOf.get(n.accountId) === "ho_account");
    const total = nets.reduce((s, n) => s + n.net, 0);
    const rows = nets.filter((n) => n.net !== 0).map((n) => rowOf(branchNames, n.branch, n.net, 0));
    return buildCheck(DEFS.hoAccount, {
        problems: total === 0 ? [] : [`Head office account is Rs ${rs(total)}, it should be 0`],
        books: total, documents: 0, rows, extra: { balance: rs(total) },
    });
}

/** Every line's branch is a branch of this organization and every account one of its accounts. */
async function partitions(ctx) {
    const branchNames = await ctx.branches();
    const { keyOf } = await ctx.accounts();
    const nets = await ctx.nets();
    const problems = [];
    const rows = [];
    const touched = (list) => Math.max(list.reduce((s, n) => s + n.dr, 0), list.reduce((s, n) => s + n.cr, 0));

    const unknownBranch = new Map();
    const unknownAccount = new Map();
    for (const n of nets) {
        if (n.branch !== "head" && !branchNames.has(n.branch)) unknownBranch.set(n.branch, [...(unknownBranch.get(n.branch) ?? []), n]);
        if (!keyOf.has(n.accountId)) unknownAccount.set(n.accountId, [...(unknownAccount.get(n.accountId) ?? []), n]);
    }
    for (const [b, list] of unknownBranch) {
        problems.push(`lines on branch ${b}, which is not a branch of this business (Rs ${rs(touched(list))}, ${list.length} account(s))`);
        rows.push({ branchId: b, branchName: null, books: touched(list), documents: 0 });
    }
    for (const [a, list] of unknownAccount) {
        problems.push(`lines on account ${a}, which is not an account of this business (Rs ${rs(touched(list))})`);
    }
    const all = [...unknownBranch.values(), ...unknownAccount.values()].flat();
    const seen = new Set();
    const unique = all.filter((n) => { const k = `${n.accountId}|${n.branch}`; if (seen.has(k)) return false; seen.add(k); return true; });
    return buildCheck(DEFS.partitions, { problems, books: touched(unique), documents: 0, rows });
}

async function ar(ctx) {
    const branchNames = await ctx.branches();
    const { keyOf } = await ctx.accounts();
    const nets = await ctx.nets();
    const ms = await ctx.query("customers");
    const found = await Customer.aggregate([
        { $match: { organizationId: oid(ctx.organizationId) } },
        { $group: { _id: "$branchId", sum: { $sum: "$currentBalance" } } },
    ]).option({ maxTimeMS: ms }).allowDiskUse(true).session(ctx.session ?? null);
    const customers = new Map(found.map((r) => [headKey(r._id), paisa(r.sum)]));
    const branches = new Set([...customers.keys(), ...nets.filter((n) => keyOf.get(n.accountId) === "ar").map((n) => n.branch)]);
    const problems = [];
    const rows = [];
    for (const b of branches) {
        const books = await ctx.netOf("ar", branchIdOf(b));
        const real = customers.get(b) ?? 0;
        rows.push(rowOf(branchNames, b, books, real));
        if (books !== real) problems.push(`Customer dues of ${b}: books Rs ${rs(books)}, customers Rs ${rs(real)}`);
    }
    return buildCheck(DEFS.ar, {
        problems, books: await ctx.netOf("ar"), documents: [...customers.values()].reduce((s, v) => s + v, 0), rows,
    });
}

async function ap(ctx) {
    const ms = await ctx.query("suppliers");
    const [row] = await Supplier.aggregate([
        { $match: { organizationId: oid(ctx.organizationId) } },
        { $group: { _id: null, sum: { $sum: "$currentBalance" } } },
    ]).option({ maxTimeMS: ms }).allowDiskUse(true).session(ctx.session ?? null);
    const documents = paisa(row?.sum ?? 0);
    const books = -(await ctx.netOf("ap"));
    return buildCheck(DEFS.ap, {
        problems: books === documents ? [] : [`Supplier dues: books Rs ${rs(books)}, suppliers Rs ${rs(documents)}`],
        books, documents, rows: [{ branchId: null, branchName: null, books, documents }],
    });
}

async function inventory(ctx) {
    const branchNames = await ctx.branches();
    const { keyOf } = await ctx.accounts();
    const nets = await ctx.nets();
    const ms = await ctx.query("stockBatches");
    const found = await StockBatch.aggregate([
        { $match: { organizationId: oid(ctx.organizationId), remainingQuantity: { $gt: 0 } } },
        { $group: { _id: "$branchId", value: { $sum: { $multiply: ["$remainingQuantity", "$costPrice"] } } } },
    ]).option({ maxTimeMS: ms }).allowDiskUse(true).session(ctx.session ?? null);
    const lots = new Map(found.map((r) => [headKey(r._id), paisa(r.value)]));
    const branches = new Set([...lots.keys(), ...nets.filter((n) => keyOf.get(n.accountId) === "inventory").map((n) => n.branch)]);
    const tolerance = Math.round(ctx.toleranceRs * 100);
    const problems = [];
    const perBranch = [];
    const rows = [];
    for (const b of branches) {
        const books = await ctx.netOf("inventory", branchIdOf(b));
        const real = lots.get(b) ?? 0;
        perBranch.push({ branchId: branchIdOf(b), books: rs(books), lots: rs(real) });
        rows.push(rowOf(branchNames, b, books, real));
        if (Math.abs(books - real) > tolerance) problems.push(`Stock of ${b}: books Rs ${rs(books)}, stock lots Rs ${rs(real)}`);
    }
    return buildCheck(DEFS.inventory, {
        problems, books: await ctx.netOf("inventory"), documents: [...lots.values()].reduce((s, v) => s + v, 0), rows,
        tolerance: { amount: ctx.toleranceRs, unit: "rupees" }, extra: { branches: perBranch },
    });
}

async function transit(ctx) {
    const branchNames = await ctx.branches();
    const { keyOf } = await ctx.accounts();
    const nets = await ctx.nets();
    const ms = await ctx.query("transfers");
    const found = await StockTransfer.aggregate([
        { $match: { organizationId: oid(ctx.organizationId), status: "sent" } },
        { $group: { _id: "$fromBranchId", sum: { $sum: "$totalValue" } } },
    ]).option({ maxTimeMS: ms }).allowDiskUse(true).session(ctx.session ?? null);
    const sent = new Map(found.map((r) => [headKey(r._id), paisa(r.sum)]));
    const documents = [...sent.values()].reduce((s, v) => s + v, 0);
    const books = await ctx.netOf("stock_in_transit");
    const partitionsSeen = new Set([...sent.keys(), ...nets.filter((n) => keyOf.get(n.accountId) === "stock_in_transit").map((n) => n.branch)]);
    const problems = [];
    const rows = [];
    for (const b of partitionsSeen) {
        const bookBranch = await ctx.netOf("stock_in_transit", branchIdOf(b));
        rows.push(rowOf(branchNames, b, bookBranch, sent.get(b) ?? 0));
    }
    if (books !== documents) problems.push(`Stock in transit: books Rs ${rs(books)}, transfers Rs ${rs(documents)}`);
    for (const r of rows) {
        if (books === documents && r.books !== r.documents) {
            problems.push(`Stock in transit of ${r.branchId ?? "head"}: books Rs ${rs(r.books)}, transfers Rs ${rs(r.documents)}`);
        }
    }
    return buildCheck(DEFS.transit, { problems, books, documents, rows });
}

async function drawer(ctx) {
    const branchNames = await ctx.branches();
    let ms = await ctx.query("dayCloseEntries");
    const posted = await JournalEntry.find({ organizationId: ctx.organizationId, sourceType: "day_close", reversalOf: { $exists: false } })
        .select("sourceId").session(ctx.session).maxTimeMS(ms).lean();
    ms = await ctx.query("dayCloses");
    const closes = posted.length
        ? await DayClose.find({ _id: { $in: posted.map((p) => p.sourceId) }, organizationId: ctx.organizationId })
            .select("branchId closedAt leftInDrawer countedCash").session(ctx.session).maxTimeMS(ms).lean()
        : [];
    const latest = new Map();
    for (const c of closes) {
        const k = String(c.branchId);
        if (!latest.has(k) || new Date(c.closedAt) > new Date(latest.get(k).closedAt)) latest.set(k, c);
    }
    const problems = [];
    const rows = [];
    for (const [branchId, c] of latest) {
        const expected = paisa(c.leftInDrawer ?? c.countedCash);
        const books = paisa(await ledgerDrawerBalance(ctx.session, ctx.organizationId, branchId, {
            from: ctx.ledger.startedAt, asOf: new Date(c.closedAt), maxTimeMS: await ctx.query("drawer"),
        }));
        rows.push(rowOf(branchNames, branchId, books, expected));
        if (books !== expected) problems.push(`Cash drawer of ${branchId} at its last close: books Rs ${rs(books)}, left in the drawer Rs ${rs(expected)}`);
    }
    return buildCheck(DEFS.drawer, {
        problems, books: rows.reduce((s, r) => s + r.books, 0), documents: rows.reduce((s, r) => s + r.documents, 0), rows,
        extra: { branchesChecked: latest.size },
    });
}

/** The checks that read the journal and documents only (no balance sheet). In run order. */
export const CHECK_RUNNERS = Object.freeze({ balanced, hoAccount, partitions, ar, ap, inventory, transit, drawer });

/**
 * Runs `keys` (in the order given) against the context. A timeout makes that
 * check "too_slow"; any other error is thrown.
 */
export async function runChecks(ctx, keys, runners = CHECK_RUNNERS, defs = DEFS) {
    const checks = [];
    for (const key of keys) {
        try {
            checks.push(await runners[key](ctx));
        } catch (err) {
            if (!isTimeout(err)) throw err;
            checks.push(tooSlowCheck(defs[key], key === "inventory" ? { amount: ctx.toleranceRs, unit: "rupees" } : undefined));
        }
    }
    return checks;
}

export async function checkLedger({ organizationId, session = null, toleranceRs = 1, only = null, maxTimeMS = SCRIPT_MAX_TIME_MS, beforeQuery = null } = {}) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").session(session).maxTimeMS(maxTimeMS).lean();
    if (!org?.ledger?.startedAt) return { ok: true, started: false, checks: [] };
    const wanted = new Set(only ?? CHECK_KEYS);
    const keys = Object.keys(CHECK_RUNNERS).filter((k) => wanted.has(k));

    const ctx = makeContext({ organizationId, session, ledger: org.ledger, toleranceRs, maxTimeMS, beforeQuery });
    const checks = await runChecks(ctx, keys);

    return {
        ok: checks.every((c) => c.severity !== "error" || c.ok),
        started: true,
        startedAt: org.ledger.startedAt,
        checks,
    };
}
