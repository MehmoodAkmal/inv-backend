import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import StockTransfer from "../Schemas/stockTransfer.js";
import Expense from "../Schemas/expense.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Customer from "../Schemas/customer.js";
import MonthClose from "../Schemas/monthClose.js";
import {
    monthFractions, wholeMonthsIn, rangeOf, seriesBuckets, addMonthsToFirst,
} from "../utils/period.js";

/**
 * Shared building blocks for reports.
 *
 * Conventions:
 *  - Sales are net of returns: a return is subtracted in the period (and
 *    branch) in which it was recorded (SaleReturn.createdAt).
 *  - Cost of goods comes from Sale.items[].costPriceAtSale (FIFO lot cost at
 *    the time of sale) minus SaleReturn.totalCost.
 *  - Expenses are counted by Expense.date; salaries by the month they belong
 *    to (SalaryPayment.month). A period that covers only part of a month gets
 *    that share of the month's salaries (by days).
 *  - Money is rounded to 2 decimals.
 */

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const pct = (part, whole) => (whole ? r2((part / whole) * 100) : 0);
/** Growth from `before` to `now` in %, or null when there is nothing to compare with. */
export const growthPct = (now, before) => (before ? r2(((now - before) / Math.abs(before)) * 100) : null);

/** What a customer payment row adds to "collected" money: an undone payment takes it off again. */
export const COLLECTED_AMOUNT = Object.freeze({
    $cond: [{ $eq: ["$type", "payment_reversal"] }, { $multiply: ["$amount", -1] }, "$amount"],
});

export const toId = (id) => (id ? new mongoose.Types.ObjectId(String(id)) : null);
export const scope = (orgId, branchId) => (branchId ? { organizationId: orgId, branchId } : { organizationId: orgId });

// ── Returns helpers (used by the older /reports endpoints too) ─────────────
// Sale returns are netted out of every sales figure in the period in which
// the return was recorded (SaleReturn.createdAt), in the branch that took the
// goods back.

export const RETURN_GROUP_FIELDS = {
    count:        { $sum: 1 },
    amount:       { $sum: "$totalRefund" },
    cashAmount:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalRefund", 0] } },
    creditAmount: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalRefund", 0] } },
    cost:         { $sum: "$totalCost" },
    units:        { $sum: { $sum: "$items.quantity" } },
    // Cost of returned goods that did NOT go back on the shelf (damaged / expired).
    writtenOffCost: { $sum: { $ifNull: ["$writtenOffCost", 0] } },
};

export const emptyReturns = () => ({ count: 0, amount: 0, cashAmount: 0, creditAmount: 0, cost: 0, units: 0, writtenOffCost: 0 });

export function shapeReturns(r) {
    if (!r) return emptyReturns();
    return {
        count:        r.count ?? 0,
        amount:       r2(r.amount),
        cashAmount:   r2(r.cashAmount),
        creditAmount: r2(r.creditAmount),
        cost:         r2(r.cost),
        units:        r.units ?? 0,
        writtenOffCost: r2(r.writtenOffCost),
    };
}

/** Returns in `matchStage`, grouped by `groupId` (null = one total). Map key → shaped totals. */
export async function returnsBy(matchStage, groupId = null) {
    const rows = await SaleReturn.aggregate([
        { $match: matchStage },
        { $group: { _id: groupId, ...RETURN_GROUP_FIELDS } },
    ]);
    return new Map(rows.map((row) => [row._id === null ? "all" : String(row._id), shapeReturns(row)]));
}

export async function returnTotals(matchStage) {
    return (await returnsBy(matchStage)).get("all") ?? emptyReturns();
}

// ── Additive period totals ─────────────────────────────────────────────────
// Everything a business summary or P&L needs, as plain sums, so that months
// can be added up into quarters and years (closed months are stored this way).

const MONEY_FIELDS = [
    "salesBeforeReturns", "cashSalesBeforeReturns", "creditSalesBeforeReturns", "discount",
    "cogsBeforeReturns", "returnsAmount", "returnsCash", "returnsCredit", "returnsCost",
    "cashRefunds", "expenses", "salaries", "customerPayments", "stockLost", "stockFound",
];
const COUNT_FIELDS = ["saleCount", "unitsSold", "returnCount", "returnsUnits"];

export function emptyTotals() {
    const t = { expensesByCategory: {} };
    for (const f of [...MONEY_FIELDS, ...COUNT_FIELDS]) t[f] = 0;
    return t;
}

/** a + b (new object). */
export function addTotals(a, b) {
    const t = emptyTotals();
    for (const f of [...MONEY_FIELDS, ...COUNT_FIELDS]) t[f] = (a?.[f] ?? 0) + (b?.[f] ?? 0);
    for (const src of [a?.expensesByCategory, b?.expensesByCategory]) {
        for (const [k, v] of Object.entries(src ?? {})) t.expensesByCategory[k] = (t.expensesByCategory[k] ?? 0) + v;
    }
    return t;
}

export function roundTotals(t) {
    const out = { ...t, expensesByCategory: {} };
    for (const f of MONEY_FIELDS) out[f] = r2(t[f]);
    for (const [k, v] of Object.entries(t.expensesByCategory ?? {})) out.expensesByCategory[k] = r2(v);
    return out;
}

const isZeroTotals = (t) => [...MONEY_FIELDS, ...COUNT_FIELDS].every((f) => !t[f]);

/**
 * Stock lost and found in a range, per branch: Map<branchId string, { stockLost, stockFound }>
 * (rupees, unrounded sums). ONE rule for every legacy report (same as the books' Stock differences):
 *   lost  = cost of applied stock adjustments that remove stock (FIFO costValue, by appliedAt,
 *           count corrections included) + the transfer shortfall (totalShortfallValue of a received
 *           transfer, by receivedAt, at the SENDING branch) + writtenOffCost of returns that did not
 *           go back on the shelf (by the return's createdAt)
 *   found = cost of applied adjustments that add stock.
 * range: { start, end (exclusive) }. branchId null = every branch.
 */
export async function stockLossByBranch(orgId, branchId, range, maxTimeMS = null) {
    const limit = (q) => (maxTimeMS ? q.option({ maxTimeMS }) : q);
    const base = scope(orgId, branchId);
    const cost = { $ifNull: ["$costValue", "$value"] };
    const [adjustments, transfers, writtenOff] = await Promise.all([
        limit(StockAdjustment.aggregate([
            { $match: { ...base, status: "applied", appliedAt: { $gte: range.start, $lt: range.end } } },
            { $group: {
                _id: "$branchId",
                lost:  { $sum: { $cond: [{ $lt: ["$quantityChange", 0] }, cost, 0] } },
                found: { $sum: { $cond: [{ $gt: ["$quantityChange", 0] }, cost, 0] } },
            }},
        ])),
        limit(StockTransfer.aggregate([
            { $match: {
                organizationId: orgId, ...(branchId ? { fromBranchId: branchId } : {}),
                status: "received", receivedAt: { $gte: range.start, $lt: range.end },
                totalShortfallValue: { $gt: 0 },
            } },
            { $group: { _id: "$fromBranchId", lost: { $sum: "$totalShortfallValue" } } },
        ])),
        limit(SaleReturn.aggregate([
            { $match: { ...base, createdAt: { $gte: range.start, $lt: range.end }, restocked: false } },
            { $group: { _id: "$branchId", lost: { $sum: { $ifNull: ["$writtenOffCost", 0] } } } },
        ])),
    ]);
    const out = new Map();
    const get = (b) => {
        const k = String(b);
        if (!out.has(k)) out.set(k, { stockLost: 0, stockFound: 0 });
        return out.get(k);
    };
    for (const a of adjustments) { const g = get(a._id); g.stockLost += a.lost; g.stockFound += a.found; }
    for (const t of transfers) get(t._id).stockLost += t.lost;
    for (const w of writtenOff) get(w._id).stockLost += w.lost;
    for (const [k, v] of out) out.set(k, { stockLost: r2(v.stockLost), stockFound: r2(v.stockFound) });
    return out;
}

/**
 * Live totals for a range, per branch.
 * range: { start, end (exclusive), startDate, endExclusiveDate } (see period.js)
 * Returns Map<branchId string, totals>.
 */
export async function liveTotalsByBranch(orgId, branchId, range, maxTimeMS = null) {
    // Optional time limit for every query (the Checks page); absent = as before.
    const limit = (q) => (maxTimeMS ? q.option({ maxTimeMS }) : q);
    const base = scope(orgId, branchId);
    const createdAt = { $gte: range.start, $lt: range.end };
    const months = monthFractions(range.startDate, range.endExclusiveDate);
    const fraction = new Map(months.map((m) => [m.key, m.fraction]));

    const [sales, returns, expenses, salaries, payments, stockLoss] = await Promise.all([
        limit(Sale.aggregate([
            { $match: { ...base, createdAt } },
            { $group: {
                _id: "$branchId",
                saleCount:                { $sum: 1 },
                salesBeforeReturns:       { $sum: "$totalAmount" },
                cashSalesBeforeReturns:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                creditSalesBeforeReturns: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                discount:                 { $sum: { $ifNull: ["$discount", 0] } },
                cogsBeforeReturns: { $sum: { $sum: { $map: {
                    input: "$items", as: "i",
                    in: { $multiply: ["$$i.quantity", "$$i.costPriceAtSale"] },
                } } } },
                unitsSold: { $sum: { $sum: "$items.quantity" } },
            }},
        ])),
        limit(SaleReturn.aggregate([
            { $match: { ...base, createdAt } },
            { $group: {
                _id: "$branchId",
                returnCount:   { $sum: 1 },
                returnsAmount: { $sum: "$totalRefund" },
                returnsCash:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalRefund", 0] } },
                returnsCredit: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalRefund", 0] } },
                returnsCost:   { $sum: "$totalCost" },
                returnsUnits:  { $sum: { $sum: "$items.quantity" } },
                cashRefunds:   { $sum: { $ifNull: ["$cashRefund", 0] } },
            }},
        ])),
        limit(Expense.aggregate([
            { $match: { ...base, date: { $gte: range.start, $lt: range.end } } },
            { $group: { _id: { b: "$branchId", c: "$category" }, amount: { $sum: "$amount" } } },
        ])),
        months.length
            ? limit(SalaryPayment.aggregate([
                { $match: { ...base, month: { $in: months.map((m) => m.key) } } },
                { $group: { _id: { b: "$branchId", m: "$month" }, amount: { $sum: "$amount" } } },
            ]))
            : [],
        limit(LedgerEntry.aggregate([
            { $match: { ...base, type: { $in: ["payment", "payment_reversal"] }, createdAt } },
            // A payment undone counts against the day it was undone.
            { $group: { _id: "$branchId", amount: { $sum: COLLECTED_AMOUNT } } },
        ])),
        stockLossByBranch(orgId, branchId, range, maxTimeMS),
    ]);

    const map = new Map();
    const get = (b) => {
        const k = String(b);
        if (!map.has(k)) map.set(k, emptyTotals());
        return map.get(k);
    };
    for (const s of sales) Object.assign(get(s._id), {
        saleCount: s.saleCount, salesBeforeReturns: s.salesBeforeReturns,
        cashSalesBeforeReturns: s.cashSalesBeforeReturns, creditSalesBeforeReturns: s.creditSalesBeforeReturns,
        discount: s.discount, cogsBeforeReturns: s.cogsBeforeReturns, unitsSold: s.unitsSold,
    });
    for (const r of returns) Object.assign(get(r._id), {
        returnCount: r.returnCount, returnsAmount: r.returnsAmount, returnsCash: r.returnsCash,
        returnsCredit: r.returnsCredit, returnsCost: r.returnsCost, returnsUnits: r.returnsUnits,
        cashRefunds: r.cashRefunds,
    });
    for (const e of expenses) {
        const t = get(e._id.b);
        t.expenses += e.amount;
        t.expensesByCategory[e._id.c] = (t.expensesByCategory[e._id.c] ?? 0) + e.amount;
    }
    for (const s of salaries) get(s._id.b).salaries += s.amount * (fraction.get(s._id.m) ?? 0);
    for (const p of payments) get(p._id).customerPayments = p.amount;
    for (const [b, l] of stockLoss) Object.assign(get(b), l);

    for (const [k, t] of map) map.set(k, roundTotals(t));
    return map;
}

/** Sum a Map<branch, totals> into one totals object. */
export function sumTotals(byBranch) {
    let t = emptyTotals();
    for (const v of byBranch.values()) t = addTotals(t, v);
    return roundTotals(t);
}

/**
 * Live chart points for a range: Map<branchId, Map<bucketKey, point>>,
 * point = { netSales, costOfGoods, saleCount }. Buckets are local days or
 * months ($dateToString in the business time zone).
 */
export async function liveSeriesByBranch(orgId, branchId, range, format, timeZone) {
    const base = scope(orgId, branchId);
    const createdAt = { $gte: range.start, $lt: range.end };
    const key = { $dateToString: { format, date: "$createdAt", timezone: timeZone } };

    const [sales, returns] = await Promise.all([
        Sale.aggregate([
            { $match: { ...base, createdAt } },
            { $group: {
                _id: { b: "$branchId", k: key },
                sales: { $sum: "$totalAmount" },
                cost: { $sum: { $sum: { $map: {
                    input: "$items", as: "i", in: { $multiply: ["$$i.quantity", "$$i.costPriceAtSale"] },
                } } } },
                count: { $sum: 1 },
            }},
        ]),
        SaleReturn.aggregate([
            { $match: { ...base, createdAt } },
            { $group: { _id: { b: "$branchId", k: key }, amount: { $sum: "$totalRefund" }, cost: { $sum: "$totalCost" } } },
        ]),
    ]);

    const out = new Map();
    const point = (b, k) => {
        const bk = String(b);
        if (!out.has(bk)) out.set(bk, new Map());
        const m = out.get(bk);
        if (!m.has(k)) m.set(k, { netSales: 0, costOfGoods: 0, saleCount: 0 });
        return m.get(k);
    };
    for (const s of sales) {
        const p = point(s._id.b, s._id.k);
        p.netSales += s.sales;
        p.costOfGoods += s.cost;
        p.saleCount += s.count;
    }
    for (const r of returns) {
        const p = point(r._id.b, r._id.k);
        p.netSales -= r.amount;
        p.costOfGoods -= r.cost;
    }
    return out;
}

function addPoint(map, key, p) {
    const cur = map.get(key) ?? { netSales: 0, costOfGoods: 0, saleCount: 0 };
    map.set(key, {
        netSales: cur.netSales + (p.netSales ?? 0),
        costOfGoods: cur.costOfGoods + (p.costOfGoods ?? 0),
        saleCount: cur.saleCount + (p.saleCount ?? 0),
    });
}

/** Flatten Map<branch, Map<key, point>> into Map<key, point> (all branches). */
export function mergeSeries(byBranch) {
    const out = new Map();
    for (const m of byBranch.values()) for (const [k, p] of m) addPoint(out, k, p);
    return out;
}

/** Points list for every bucket key (zero-filled), with gross profit. */
export function seriesList(keys, map) {
    return keys.map((k) => {
        const p = map.get(k) ?? { netSales: 0, costOfGoods: 0, saleCount: 0 };
        const netSales = r2(p.netSales);
        const costOfGoods = r2(p.costOfGoods);
        return { date: k, netSales, costOfGoods, grossProfit: r2(netSales - costOfGoods), saleCount: p.saleCount };
    });
}

// ── Derived figures ────────────────────────────────────────────────────────

/** Business-summary figures from additive totals. */
export function summaryFrom(t) {
    const netSales = r2(t.salesBeforeReturns - t.returnsAmount);
    const costOfGoods = r2(t.cogsBeforeReturns - t.returnsCost);
    const grossProfit = r2(netSales - costOfGoods);
    const stockLost = r2(t.stockLost ?? 0);
    const stockFound = r2(t.stockFound ?? 0);
    const netProfit = r2(grossProfit - t.expenses - t.salaries - stockLost + stockFound);
    return {
        netSales,
        salesBeforeReturns: r2(t.salesBeforeReturns),
        saleCount: t.saleCount,
        averageSale: t.saleCount ? r2(netSales / t.saleCount) : 0,
        unitsSold: t.unitsSold - t.returnsUnits,
        cashSales: r2(t.cashSalesBeforeReturns - t.returnsCash),
        creditSales: r2(t.creditSalesBeforeReturns - t.returnsCredit),
        discount: r2(t.discount),
        costOfGoods,
        grossProfit,
        grossMarginPct: pct(grossProfit, netSales),
        expenses: r2(t.expenses),
        salaries: r2(t.salaries),
        stockLost,
        stockFound,
        netProfit,
        netMarginPct: pct(netProfit, netSales),
        cashCollected: r2(t.cashSalesBeforeReturns + t.customerPayments - t.cashRefunds),
        cashCollectedDetail: {
            cashSales: r2(t.cashSalesBeforeReturns),
            customerPayments: r2(t.customerPayments),
            cashRefunds: r2(t.cashRefunds),
        },
        returns: {
            count: t.returnCount,
            amount: r2(t.returnsAmount),
            cost: r2(t.returnsCost),
            units: t.returnsUnits,
        },
    };
}

/** Profit & loss figures from additive totals. */
export function profitLossFrom(t) {
    const s = summaryFrom(t);
    return {
        revenue: s.salesBeforeReturns,
        returns: s.returns.amount,
        netSales: s.netSales,
        costOfGoods: s.costOfGoods,
        grossProfit: s.grossProfit,
        grossMarginPct: s.grossMarginPct,
        expensesByCategory: Object.entries(t.expensesByCategory ?? {})
            .map(([category, amount]) => ({ category, amount: r2(amount) }))
            .filter((e) => e.amount !== 0)
            .sort((a, b) => b.amount - a.amount),
        expenses: s.expenses,
        salaries: s.salaries,
        stockLost: s.stockLost,
        stockFound: s.stockFound,
        netProfit: s.netProfit,
        netMarginPct: s.netMarginPct,
    };
}

/** What customers owe right now (snapshot), per customer branch. Map<branchId, amount>. */
export async function moneyOwedByBranch(orgId, branchId) {
    const rows = await Customer.aggregate([
        { $match: { ...scope(orgId, branchId), currentBalance: { $gt: 0 } } },
        { $group: { _id: "$branchId", total: { $sum: "$currentBalance" }, customers: { $sum: 1 } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), { amount: r2(r.total), customers: r.customers }]));
}

// ── Closed-or-live loader ──────────────────────────────────────────────────

/**
 * Totals for a period, using closed-month snapshots where possible.
 *
 * Whole calendar months inside the period that the organization has closed
 * are read from MonthClose; everything else is calculated live.
 *   source "closed" — the period is made only of closed whole months
 *   source "mixed"  — some closed months, the rest live
 *   source "live"   — nothing closed (or useClosed false)
 *
 * Returns { source, closedMonths, total, byBranch: Map, series: Map<key, point>, buckets }.
 * byBranch is filled for every branch with figures (only `branchId` when given).
 */
export async function loadPeriodTotals({ orgId, branchId = null, period, useClosed = true, withSeries = true, maxTimeMS = null }) {
    const buckets = seriesBuckets(period);
    const months = useClosed ? wholeMonthsIn(period) : [];

    let snapshots = [];
    if (months.length) {
        const q = MonthClose.find({
            organizationId: orgId,
            monthKey: { $in: months.map((m) => m.key) },
        });
        snapshots = await (maxTimeMS ? q.maxTimeMS(maxTimeMS) : q).lean();
    }
    const totalDocs = new Map(snapshots.filter((s) => !s.branchId).map((s) => [s.monthKey, s]));
    const closed = months.filter((m) => totalDocs.has(m.key));
    const closedKeys = new Set(closed.map((m) => m.key));

    // Open ranges: the period minus the closed months (closing is sequential,
    // so these are at most a head and a tail, but any gaps are handled).
    const openRanges = [];
    let cursor = period.startDate;
    for (const m of closed) {
        if (cursor < m.startDate) openRanges.push([cursor, m.startDate]);
        cursor = m.endExclusiveDate;
    }
    if (cursor < period.endExclusiveDate) openRanges.push([cursor, period.endExclusiveDate]);

    const byBranch = new Map();
    const series = new Map();
    const addBranch = (k, t) => byBranch.set(k, roundTotals(addTotals(byBranch.get(k), t)));
    let total = emptyTotals();

    // Live part
    for (const [s, e] of openRanges) {
        const range = rangeOf(s, e, period.timeZone);
        const [live, liveSeries] = await Promise.all([
            liveTotalsByBranch(orgId, branchId, range, maxTimeMS),
            withSeries ? liveSeriesByBranch(orgId, branchId, range, buckets.format, period.timeZone) : new Map(),
        ]);
        for (const [k, t] of live) {
            addBranch(k, t);
            total = addTotals(total, t);
        }
        for (const [k, p] of mergeSeries(liveSeries)) addPoint(series, k, p);
    }

    // Closed part. The total uses the organization-wide snapshot (or, in a
    // branch view, that branch's snapshot); a branch with no snapshot for a
    // closed month had no figures and was inactive when it was closed.
    for (const snap of snapshots) {
        if (!closedKeys.has(snap.monthKey)) continue;
        const isTotal = !snap.branchId;
        const forThisView = branchId ? String(snap.branchId) === String(branchId) : isTotal;
        if (!isTotal && (!branchId || forThisView)) addBranch(String(snap.branchId), snap.figures.totals);
        if (!forThisView) continue;
        total = addTotals(total, snap.figures.totals);
        if (!withSeries) continue;
        if (buckets.unit === "day") {
            for (const p of snap.figures.series ?? []) addPoint(series, p.date, p);
        } else {
            const s = summaryFrom(snap.figures.totals);
            addPoint(series, snap.monthKey, { netSales: s.netSales, costOfGoods: s.costOfGoods, saleCount: s.saleCount });
        }
    }

    let source = "live";
    if (closed.length) source = openRanges.length ? "mixed" : "closed";

    return {
        source,
        closedMonths: closed.map((m) => m.key),
        total: roundTotals(total),
        byBranch,
        series,
        buckets,
    };
}

/** "YYYY-MM" of the month after `key`. */
export const nextMonthKey = (key) => addMonthsToFirst(`${key}-01`, 1).slice(0, 7);
/** "YYYY-MM" of the month before `key`. */
export const prevMonthKey = (key) => addMonthsToFirst(`${key}-01`, -1).slice(0, 7);

export { isZeroTotals };
