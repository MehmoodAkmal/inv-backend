import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import Sale from "../../Schemas/sale.js";
import SaleReturn from "../../Schemas/saleReturn.js";
import SalaryPayment from "../../Schemas/salaryPayment.js";
import Expense from "../../Schemas/expense.js";
import CustomerWriteOff from "../../Schemas/customerWriteOff.js";
import { addDays, localMidnight, rangeOf, resolvePeriod, todayLocal } from "../../utils/period.js";
import { liveTotalsByBranch, loadPeriodTotals, sumTotals } from "../reportCore.js";
import { buildCheck } from "./consistency.js";
import { rawFigures, resolveQueryPeriod, sumMap } from "./profitLoss.js";
import { sumLines } from "./reports.js";
import { MANUAL_PL_KEYS } from "./manualPolicy.js";
import { expenseAccountKey } from "./rules.js";

/**
 * Checks, sections `period` and `sources` (plans/general-ledger-phase3.md
 * sections 4, 5.3, 5.4; step 3d). Read only, no writes anywhere.
 *
 * THE WINDOW. The chosen period (same query keys as the P&L) clamped to start
 * on the day AFTER the go-live date: everything before and on that day is in
 * the opening, so the books and the documents are not comparable there. An
 * empty window (the go-live day itself, or a period wholly before it) makes
 * every check of the section `skipped` with `reason: "too_early"`.
 *
 * THE SIZE GUARD. Before anything is loaded, the sales of the window are
 * counted (maxTimeMS). Over SALES_LIMIT the window narrows to the last 7 days,
 * then to the last day, and the response says `window.narrowed: true`.
 *
 * All money here is integer paisa until buildCheck turns it into rupees.
 */

export const SALES_LIMIT = 15000;

const oid = (v) => new mongoose.Types.ObjectId(String(v));
export const p100 = (v) => Math.round((Number(v) || 0) * 100);
export const rs = (paisa) => (paisa === 0 ? 0 : paisa / 100);
const bkey = (b) => (b ? String(b) : "head");
const minStr = (a, b) => (a < b ? a : b);
const maxStr = (a, b) => (a > b ? a : b);

// ── The window ────────────────────────────────────────────────────────────

/**
 * Nominal window of a request: the period clamped to the day after go-live.
 * Dates are Karachi "YYYY-MM-DD", `toDate` inclusive. Throws 400 (field) for
 * a bad period, date, startDate or endDate, like the P&L.
 */
export function nominalWindow({ query = {}, ledger }) {
    const period = resolveQueryPeriod(query);
    const earliest = addDays(ledger.startDate, 1);
    const fromDate = maxStr(period.startDate, earliest);
    const toDate = period.endDate;
    return windowOf({ fromDate, toDate, clamped: fromDate > period.startDate, period });
}

function windowOf({ fromDate, toDate, clamped = false, narrowed = false, period = null }) {
    const empty = fromDate > toDate;
    return {
        fromDate, toDate, clamped, narrowed, period, empty,
        from: localMidnight(fromDate),
        to: localMidnight(addDays(toDate, 1)),
    };
}

/** The `window` of the response. */
export const windowOut = (w) => ({
    from: w.fromDate, to: w.toDate,
    ...(w.narrowed ? { narrowed: true } : {}),
    ...(w.clamped ? { clamped: true } : {}),
});

/** The size guard (memoized in the context): the window the checks really use. */
export const scopeOf = (ctx) => ctx.once("scope", async () => {
    const w = ctx.window;
    if (w.empty) return w;
    const count = async (win) => Sale.countDocuments({ organizationId: oid(ctx.organizationId), createdAt: { $gte: win.from, $lt: win.to } })
        .maxTimeMS(await ctx.query("salesCount"));
    if ((await count(w)) <= ctx.salesLimit) return w;
    // Narrow: the last 7 days, then the last day (never past today: nothing exists later).
    const endExclusive = minStr(addDays(w.toDate, 1), addDays(todayLocal(), 1));
    const toDate = addDays(endExclusive, -1);
    let narrowed = w;
    for (const days of [7, 1]) {
        narrowed = windowOf({ fromDate: maxStr(addDays(endExclusive, -days), w.fromDate), toDate: maxStr(toDate, w.fromDate), clamped: w.clamped, narrowed: true, period: w.period });
        if (days === 1 || (await count(narrowed)) <= ctx.salesLimit) break;
    }
    return narrowed;
});

// ── Shared loads (each once per run) ──────────────────────────────────────

const accountsOf = (ctx) => ctx.once("accountsFull", async () => {
    const ms = await ctx.query("accounts");
    const list = await Account.find({ organizationId: ctx.organizationId }).select("systemKey name nameUr code type group branchId").maxTimeMS(ms).lean();
    return new Map(list.map((a) => [String(a._id), a]));
});

/** The ledger lines of the window: [{ accountId, branchId|null, wDr, wCr }] in paisa. */
const linesOf = (ctx) => ctx.once("windowLines", async () => {
    const w = await scopeOf(ctx);
    const maxTimeMS = await ctx.query("lines");
    return sumLines({ organizationId: ctx.organizationId, scanFrom: w.from, scanTo: w.to, buckets: [{ key: "w", from: w.from, to: w.to }], maxTimeMS });
});

/** Entries of the window by source type: Map "sale" -> count (reversals left out). */
const entryCountsOf = (ctx) => ctx.once("entryCounts", async () => {
    const w = await scopeOf(ctx);
    const ms = await ctx.query("entryCounts");
    const rows = await JournalEntry.aggregate([
        { $match: { organizationId: oid(ctx.organizationId), date: { $gte: w.from, $lt: w.to } } },
        { $group: { _id: { t: "$sourceType", r: { $cond: [{ $ifNull: ["$reversalOf", false] }, true, false] } }, n: { $sum: 1 } } },
    ]).option({ maxTimeMS: ms }).allowDiskUse(true);
    const out = new Map();
    for (const r of rows) if (!r._id.r) out.set(r._id.t, (out.get(r._id.t) ?? 0) + r.n);
    return out;
});

/** The organization's branch ids: naming them lets Mongo use the { organizationId, branchId, createdAt|date } indexes. */
const branchIdsOf = async (ctx) => [...(await ctx.branches()).keys()].map(oid);

const nameOfBranch = (names, key) => (key === "head" ? "Head office" : (names.get(key) ?? key));
const rowFor = (names, key, books, documents) => ({
    branchId: key === "head" ? null : key, branchName: key === "head" ? null : (names.get(key) ?? null), books, documents,
});
const sortRows = (rows) => rows.sort((a, b) => (a.branchId === null ? -1 : 0) - (b.branchId === null ? -1 : 0)
    || String(a.branchName ?? "").localeCompare(String(b.branchName ?? "")));

/** Net debit - credit (paisa) per "systemKey-or-id|branch" over the window lines. */
function netByComponent(rows, accounts, pick) {
    const m = new Map();
    for (const r of rows) {
        const a = accounts.get(r.accountId);
        if (!a) continue;
        const comp = pick(a);
        if (!comp) continue;
        const k = `${comp}|${bkey(r.branchId)}`;
        m.set(k, (m.get(k) ?? 0) + r.wDr - r.wCr);
    }
    return m;
}

// ── salesDocs ─────────────────────────────────────────────────────────────

export const PERIOD_DEFS = {
    salesDocs: { key: "salesDocs", label: "Net sales and sale entries = the sale documents", severity: "error", hint: "support" },
    plRecon: { key: "plRecon", label: "Profit lines = the documents on the ledger's rules (cost of goods within Rs 1)", severity: "error", hint: "support" },
    plOld: { key: "plOld", label: "The books against the Reports page (with the bridge)", severity: "info", hint: "none" },
};

async function salesDocs(ctx) {
    const w = await scopeOf(ctx);
    const names = await ctx.branches();
    const accounts = await accountsOf(ctx);
    const lines = await linesOf(ctx);
    const O = oid(ctx.organizationId);
    const createdAt = { $gte: w.from, $lt: w.to };
    const branchId = { $in: await branchIdsOf(ctx) };

    const sales = await Sale.aggregate([
        { $match: { organizationId: O, branchId, createdAt } },
        { $group: { _id: "$branchId", total: { $sum: "$totalAmount" }, n: { $sum: 1 } } },
    ]).option({ maxTimeMS: await ctx.query("salesDocs.sales") });
    const returns = await SaleReturn.aggregate([
        { $match: { organizationId: O, branchId, createdAt } },
        { $group: { _id: "$branchId", total: { $sum: "$totalRefund" }, n: { $sum: 1 } } },
    ]).option({ maxTimeMS: await ctx.query("salesDocs.returns") });
    const entryCounts = await entryCountsOf(ctx);

    // Books: sales - discounts - returns, per branch partition.
    const books = new Map();
    const net = netByComponent(lines, accounts, (a) => (["sales", "discounts_given", "sales_returns"].includes(a.systemKey) ? a.systemKey : null));
    for (const [k, v] of net) {
        // Sales is credit-normal and the discount and returns accounts are debit-normal: net sales = -(sum of the three nets).
        const b = k.split("|")[1];
        books.set(b, (books.get(b) ?? 0) - v);
    }
    const docs = new Map();
    for (const s of sales) docs.set(bkey(s._id), (docs.get(bkey(s._id)) ?? 0) + p100(s.total));
    for (const r of returns) docs.set(bkey(r._id), (docs.get(bkey(r._id)) ?? 0) - p100(r.total));

    const problems = [];
    const rows = [];
    for (const b of new Set([...books.keys(), ...docs.keys()])) {
        const bk = books.get(b) ?? 0;
        const dc = docs.get(b) ?? 0;
        if (bk === 0 && dc === 0) continue;
        rows.push(rowFor(names, b, bk, dc));
        if (bk !== dc) problems.push(`Net sales of ${nameOfBranch(names, b)}: books Rs ${rs(bk)}, sales documents Rs ${rs(dc)}`);
    }

    const saleDocs = sales.reduce((s, r) => s + r.n, 0);
    const returnDocs = returns.reduce((s, r) => s + r.n, 0);
    const saleEntries = entryCounts.get("sale") ?? 0;
    const returnEntries = entryCounts.get("return") ?? 0;
    if (saleEntries !== saleDocs) problems.push(`${saleEntries} sale entries for ${saleDocs} sales`);
    if (returnEntries !== returnDocs) problems.push(`${returnEntries} return entries for ${returnDocs} returns`);
    // Fewer entries than documents is what `ledger:repost-missing` fixes; anything else needs a look.
    const repost = (saleEntries < saleDocs || returnEntries < returnDocs) && saleEntries <= saleDocs && returnEntries <= returnDocs;

    return buildCheck(PERIOD_DEFS.salesDocs, {
        problems, rows: sortRows(rows),
        books: [...books.values()].reduce((s, v) => s + v, 0), documents: [...docs.values()].reduce((s, v) => s + v, 0),
        hint: repost ? "repost" : "support",
        extra: { counts: { saleEntries, sales: saleDocs, returnEntries, returns: returnDocs } },
    });
}

// ── plRecon ───────────────────────────────────────────────────────────────

const COGS_TOLERANCE = 100; // paisa

async function plRecon(ctx) {
    const w = await scopeOf(ctx);
    const names = await ctx.branches();
    const accounts = await accountsOf(ctx);
    const lines = await linesOf(ctx);
    const O = oid(ctx.organizationId);
    const createdAt = { $gte: w.from, $lt: w.to };
    const branchId = { $in: await branchIdsOf(ctx) };

    // Books: cost of goods and every expense account except 5200 / 5300 (stock differences, cash short/over have no document)
    // and the manual-journal profit accounts (bank charges, depreciation, other adjustments: no document either).
    const noDocument = new Set(["stock_differences", "cash_short_over", ...MANUAL_PL_KEYS]);
    const books = netByComponent(lines, accounts, (a) => {
        if (a.systemKey === "cogs") return "cogs";
        if (a.type === "expense" && !noDocument.has(a.systemKey)) return a.systemKey ?? `account:${a._id}`;
        return null;
    });

    // Documents, on the ledger's rules.
    const docs = new Map();
    const add = (comp, b, v) => { if (v) docs.set(`${comp}|${b}`, (docs.get(`${comp}|${b}`) ?? 0) + v); };
    const sales = await Sale.aggregate([
        { $match: { organizationId: O, branchId, createdAt } },
        { $group: { _id: "$branchId", cogs: { $sum: { $sum: { $map: {
            input: "$items", as: "i", in: { $round: [{ $multiply: ["$$i.quantity", "$$i.costPriceAtSale"] }, 2] },
        } } } } } },
    ]).option({ maxTimeMS: await ctx.query("plRecon.sales") });
    for (const s of sales) add("cogs", bkey(s._id), p100(s.cogs));
    const returns = await SaleReturn.aggregate([
        { $match: { organizationId: O, branchId, createdAt } },
        { $group: { _id: "$branchId", cost: { $sum: "$totalCost" } } },
    ]).option({ maxTimeMS: await ctx.query("plRecon.returns") });
    for (const r of returns) add("cogs", bkey(r._id), -p100(r.cost));
    // An expense made before go-live never had an entry, even if it was later given a date inside the window.
    const expenses = await Expense.aggregate([
        { $match: { organizationId: O, branchId, date: createdAt, createdAt: { $gte: ctx.ledger.startedAt } } },
        { $group: { _id: { b: "$branchId", c: "$category" }, amount: { $sum: "$amount" } } },
    ]).option({ maxTimeMS: await ctx.query("plRecon.expenses") });
    for (const e of expenses) add(expenseAccountKey(e._id.c), bkey(e._id.b), p100(e.amount));
    // Salary payouts: non-legacy, paid in the window (and after go-live).
    const salary = await SalaryPayment.aggregate([
        { $match: { organizationId: O, "payments.paidAt": createdAt } },
        { $unwind: "$payments" },
        { $match: { "payments.paidAt": { $gte: new Date(Math.max(w.from.getTime(), ctx.ledger.startedAt.getTime())), $lt: w.to }, "payments.legacy": { $ne: true } } },
        { $group: { _id: { $ifNull: ["$payments.branchId", "$branchId"] }, amount: { $sum: "$payments.amount" } } },
    ]).option({ maxTimeMS: await ctx.query("plRecon.salary") });
    for (const s of salary) add("expense:salary", bkey(s._id), p100(s.amount));
    // Bad debts: ACTIVE write-offs of the window made after go-live. A reversed one nets 0 in the books
    // (its reversal has the original date), so it stays out of the documents too.
    const writeOffs = await CustomerWriteOff.aggregate([
        { $match: { organizationId: O, status: "active", createdAt: { $gte: new Date(Math.max(w.from.getTime(), ctx.ledger.startedAt.getTime())), $lt: w.to } } },
        { $group: { _id: "$branchId", amount: { $sum: "$amount" } } },
    ]).option({ maxTimeMS: await ctx.query("plRecon.writeOffs") });
    for (const x of writeOffs) add("bad_debts", bkey(x._id), p100(x.amount));

    const problems = [];
    const byComp = new Map(); // component -> { books, documents }
    for (const k of new Set([...books.keys(), ...docs.keys()])) {
        const [comp, b] = k.split("|");
        const bk = books.get(k) ?? 0;
        const dc = docs.get(k) ?? 0;
        const row = byComp.get(comp) ?? { books: 0, documents: 0 };
        row.books += bk;
        row.documents += dc;
        byComp.set(comp, row);
        const tolerance = comp === "cogs" ? COGS_TOLERANCE : 0;
        if (Math.abs(bk - dc) > tolerance) {
            problems.push(`${comp} of ${nameOfBranch(names, b)}: books Rs ${rs(bk)}, documents Rs ${rs(dc)}`);
        }
    }
    // One row per component (All branches): branchName is the account code, like branchSum's labels.
    const rows = [...byComp].filter(([, v]) => v.books !== 0 || v.documents !== 0)
        .sort(([a], [b]) => (a === "cogs" ? -1 : b === "cogs" ? 1 : a.localeCompare(b)))
        .map(([comp, v]) => ({ branchId: null, branchName: comp, ...v }));
    return buildCheck(PERIOD_DEFS.plRecon, {
        problems, rows,
        books: rows.reduce((s, r) => s + r.books, 0), documents: rows.reduce((s, r) => s + r.documents, 0),
        tolerance: { amount: 1, unit: "rupees" },
    });
}

// ── plOld (the bridge) ────────────────────────────────────────────────────

// Eight parts; manualJournal (Phase 6b) and badDebts (customer write-off) sit before unexplained, which stays last.
// Additive shape: the first six codes keep their order; badDebts is the new 7th row of the list.
export const BRIDGE_CODES = Object.freeze(["salaryBasis", "stockDifferences", "cashShortOver", "cogsRounding", "frozenMonths", "manualJournal", "badDebts", "unexplained"]);

/** The ledger's figures of one view (paisa). */
function ledgerFigures(rows, accounts, part) {
    const f = rawFigures({ rows, key: "w", part, accounts });
    const sumBy = (map, test) => [...map].filter(([id]) => test(accounts.get(id))).reduce((s, [, v]) => s + v, 0);
    const salaries = sumBy(f.expenses, (a) => a?.systemKey === "expense:salary");
    const rawExpenses = sumMap(f.expenses) - salaries;
    const stockDiff = sumBy(f.adjustments, (a) => a?.systemKey === "stock_differences");
    const cashShort = sumMap(f.adjustments) - stockDiff;
    const rawOther = sumMap(f.otherIncome);
    // Manual journal profit lines have no document: they are taken out of expenses / other income
    // and shown as their own bridge part, so `unexplained` stays 0. `net` still uses the raw totals.
    const isManual = (a) => MANUAL_PL_KEYS.includes(a?.systemKey);
    const manualExp = sumBy(f.expenses, isManual);
    const manualInc = sumBy(f.otherIncome, isManual);
    // Bad debts (write-offs) are not in the Reports page: their own bridge part, so `unexplained` stays 0.
    const badDebts = sumBy(f.expenses, (a) => a?.systemKey === "bad_debts");
    const netSales = f.sales - f.discounts - f.salesReturns;
    return {
        netSales, cogs: f.cogs, expenses: rawExpenses - manualExp - badDebts, badDebts, salaries, stockDiff, cashShort, other: rawOther - manualInc,
        manualExp, manualInc,
        net: netSales + rawOther - f.cogs - rawExpenses - salaries - stockDiff - cashShort,
    };
}

/** What the Reports page figures say (paisa), from reportCore totals. */
function reportFigures(t) {
    const netSales = p100(t.salesBeforeReturns) - p100(t.returnsAmount);
    const cogs = p100(t.cogsBeforeReturns) - p100(t.returnsCost);
    const expenses = p100(t.expenses);
    const salaries = p100(t.salaries);
    // Stock lost less stock found (adjustments, transfer shortage, written-off returns); a closed
    // month's snapshot has none, so it reads 0 there and the frozenMonths part absorbs the gap.
    const stockNet = p100(t.stockLost) - p100(t.stockFound);
    return { netSales, cogs, expenses, salaries, stockNet, net: netSales - cogs - expenses - salaries - stockNet };
}

async function plOld(ctx) {
    const w = await scopeOf(ctx);
    const names = await ctx.branches();
    const accounts = await accountsOf(ctx);
    const lines = await linesOf(ctx);
    const O = oid(ctx.organizationId);
    const toExclusive = addDays(w.toDate, 1);

    // V: the same documents, live, as the Reports page computes them. O: what the Reports page shows (closed months frozen).
    const msLive = await ctx.query("plOld.live");
    const live = await liveTotalsByBranch(O, null, rangeOf(w.fromDate, toExclusive), msLive);
    const V = reportFigures(sumTotals(live));
    const shown = await loadPeriodTotals({
        orgId: O, branchId: null, period: resolvePeriod({ period: "custom", startDate: w.fromDate, endDate: w.toDate }),
        useClosed: true, withSeries: false, maxTimeMS: await ctx.query("plOld.reports"),
    });
    const R = reportFigures(shown.total);
    const L = ledgerFigures(lines, accounts, "all");

    // Net profit L - R = (L - V) + (V - R); every part is its effect on the profit (Books minus Reports).
    const bridge = [
        { code: "salaryBasis", amount: -(L.salaries - V.salaries) },
        { code: "stockDifferences", amount: -(L.stockDiff - V.stockNet) },
        { code: "cashShortOver", amount: -L.cashShort },
        { code: "cogsRounding", amount: -(L.cogs - V.cogs) },
        { code: "frozenMonths", amount: V.net - R.net },
        { code: "manualJournal", amount: L.manualInc - L.manualExp },
        { code: "badDebts", amount: -L.badDebts },
        { code: "unexplained", amount: (L.netSales - V.netSales) - (L.expenses - V.expenses) + L.other },
    ];
    const unexplained = bridge.find((b) => b.code === "unexplained").amount;
    const total = L.net - R.net;
    // The parts add up by construction; a slip here is a bug, never data.
    if (bridge.reduce((s, b) => s + b.amount, 0) !== total) throw new Error("plOld bridge does not add up");
    const blame = Math.abs(unexplained) > 100;

    // Per branch: the ledger's net profit against the Reports page's.
    const reportsByBranch = new Map([...shown.byBranch].map(([id, t]) => [id, reportFigures(t).net]));
    const keys = new Set(["head", ...names.keys(), ...lines.map((r) => bkey(r.branchId)), ...reportsByBranch.keys()]);
    const rows = sortRows([...keys].map((k) => rowFor(names, k, ledgerFigures(lines, accounts, k).net, k === "head" ? 0 : (reportsByBranch.get(k) ?? 0)))
        .filter((r) => r.books !== 0 || r.documents !== 0));

    const def = { ...PERIOD_DEFS.plOld, severity: blame ? "warn" : "info", hint: blame ? "support" : "none" };
    return buildCheck(def, {
        problems: blame ? [`The books and the Reports page differ by Rs ${rs(unexplained)} that nothing above explains (net sales and expenses)`] : [],
        books: L.net, documents: R.net, rows,
        tolerance: { amount: 1, unit: "rupees" },
        extra: {
            bridge: bridge.map((b) => ({ code: b.code, amount: rs(b.amount) })),
            reports: { source: shown.source, closedMonths: shown.closedMonths },
        },
    });
}

export const PERIOD_RUNNERS = Object.freeze({ salesDocs, plRecon, plOld });
export const PERIOD_KEYS = Object.freeze(["salesDocs", "plRecon", "plOld"]);
