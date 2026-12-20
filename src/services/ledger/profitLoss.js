import Account from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import {
    PeriodError, periodJSON, previousPeriod, resolvePeriod, sameLastYear,
} from "../../utils/period.js";
import {
    REPORT_MAX_TIME_MS, accountOut, badRequest, ledgerOf, notReady, resolveBranchParam, rs, sumLines, withUrdu,
} from "./reports.js";

/**
 * Profit and loss from the journal (plans/general-ledger-phase3.md sections 3, 4, 7).
 *
 *   Sales - Discounts - Sales returns            = Net sales
 *   Net sales - Cost of goods sold               = Gross profit
 *   Gross profit + Other income - Expenses - Stock differences and Cash short/over = Net profit
 *
 * - Account semantics come from the 2b posting rules: a sale debits Discounts
 *   given with the discount; a return debits Sales returns GROSS and credits
 *   Discounts given with the discount share. So `discounts` (debit - credit) is
 *   net of the share given back, and `salesReturns` is gross. Net sales equals
 *   Sales.totalAmount minus SaleReturn.totalRefund of the old report.
 * - Every figure is a positive "amount of this line" (a deduction is shown as a
 *   positive number); `adjustments` can be negative (a gain). The identity is
 *   netProfit = netSales + sum(otherIncome) - cogs - expensesTotal - adjustmentsTotal.
 * - One journal pass (`sumLines`): `previous` comparison is adjacent so it is one
 *   scan with two buckets; `lastYear` is two scans. Integer paisa inside, rupees out.
 * - Scans start at max(period start, go-live). A period that starts before
 *   go-live is partial (the go-live day is partial too).
 * - Read only, owner only, no cache.
 */

const COMPARE_VALUES = ["previous", "lastYear", "none"];
const ADJUSTMENT_KEYS = new Set(["stock_differences", "cash_short_over"]);

const str = (value, field) => {
    if (value == null || value === "") return undefined;
    if (typeof value !== "string") throw badRequest(`${field} must be a single value`, field);
    return value;
};

/** PeriodError -> 400 VALIDATION_ERROR with the offending query field. */
export function resolveQueryPeriod(query) {
    try {
        return resolvePeriod({
            period: str(query.period, "period"),
            date: str(query.date, "date"),
            startDate: str(query.startDate, "startDate"),
            endDate: str(query.endDate, "endDate"),
        });
    } catch (err) {
        if (!(err instanceof PeriodError)) throw err;
        const m = err.message;
        const field = /^period must/.test(m) ? "period"
            : /^startDate/.test(m) ? "startDate"
            : /^endDate/.test(m) ? "endDate"
            : /^A custom period/.test(m) ? "endDate"
            : /^date/.test(m) ? "date" : "period";
        throw badRequest(m, field);
    }
}

const pct = (part, whole) => (whole ? Math.round((part / whole) * 10000) / 100 : 0);

/** Raw figures (integer paisa) of one bucket and one view. */
export function rawFigures({ rows, key, part, accounts }) {
    const inView = (r) => part === "all" || (part === "head" ? r.branchId === null : r.branchId === part);
    const net = new Map(); // accountId -> debit - credit
    for (const r of rows) {
        if (!inView(r)) continue;
        net.set(r.accountId, (net.get(r.accountId) ?? 0) + r[`${key}Dr`] - r[`${key}Cr`]);
    }
    const f = {
        sales: 0, discounts: 0, salesReturns: 0, cogs: 0,
        otherIncome: new Map(), expenses: new Map(), adjustments: new Map(),
    };
    for (const [accountId, n] of net) {
        const a = accounts.get(accountId);
        if (!a || n === 0) continue;
        if (a.type === "income") {
            if (a.systemKey === "sales") f.sales += -n;
            else if (a.systemKey === "discounts_given") f.discounts += n;
            else if (a.systemKey === "sales_returns") f.salesReturns += n;
            else f.otherIncome.set(accountId, -n);
        } else if (a.type === "expense") {
            if (a.systemKey === "cogs") f.cogs += n;
            else if (ADJUSTMENT_KEYS.has(a.systemKey)) f.adjustments.set(accountId, n);
            else f.expenses.set(accountId, n);
        }
    }
    return f;
}

export const sumMap = (m) => [...m.values()].reduce((s, v) => s + v, 0);

/** Turns raw paisa figures into the response shape; `other` is the raw figures of the sibling bucket (so both list the same accounts). */
function figuresOut(raw, other, accounts) {
    const list = (kind) => {
        const ids = new Set([...raw[kind].keys(), ...(other ? other[kind].keys() : [])]);
        return [...ids]
            .map((id) => {
                const a = accounts.get(id);
                return { account: accountOut({ ...withUrdu(a), branchId: a.branchId ?? null }), amount: rs(raw[kind].get(id) ?? 0), code: String(a.code ?? "") };
            })
            .sort((x, y) => x.code.localeCompare(y.code))
            .map(({ code, ...row }) => row);
    };
    const netSales = raw.sales - raw.discounts - raw.salesReturns;
    const grossProfit = netSales - raw.cogs;
    const otherIncomeTotal = sumMap(raw.otherIncome);
    const expensesTotal = sumMap(raw.expenses);
    const adjustmentsTotal = sumMap(raw.adjustments);
    const netProfit = netSales + otherIncomeTotal - raw.cogs - expensesTotal - adjustmentsTotal;
    return {
        sales: rs(raw.sales),
        discounts: rs(raw.discounts),
        salesReturns: rs(raw.salesReturns),
        netSales: rs(netSales),
        cogs: rs(raw.cogs),
        grossProfit: rs(grossProfit),
        grossMarginPct: pct(grossProfit, netSales),
        otherIncome: list("otherIncome"),
        expenses: list("expenses"),
        expensesTotal: rs(expensesTotal),
        adjustments: list("adjustments"),
        adjustmentsTotal: rs(adjustmentsTotal),
        netProfit: rs(netProfit),
        netMarginPct: pct(netProfit, netSales),
    };
}

export async function profitLoss({ organizationId, query = {} }) {
    const period = resolveQueryPeriod(query);
    const compareRaw = str(query.compare, "compare") ?? "previous";
    if (!COMPARE_VALUES.includes(compareRaw)) throw badRequest(`compare must be one of: ${COMPARE_VALUES.join(", ")}`, "compare");
    const { branch, branchId } = await resolveBranchParam(organizationId, query.branch);

    const ledger = await ledgerOf(organizationId);
    const waiting = notReady(ledger);
    if (waiting) return waiting;
    // The whole period is before the go-live day.
    if (period.endDate < ledger.startDate) {
        return { started: true, beforeStart: true, startDate: ledger.startDate, period: periodJSON(period) };
    }

    const goLive = ledger.startedAt;
    const clampFrom = (p) => (p.start > goLive ? p.start : goLive);
    const partialOf = (p) => p.start < goLive;
    const compareTo = compareRaw === "previous" ? previousPeriod(period) : compareRaw === "lastYear" ? sameLastYear(period) : null;
    const compareBefore = !!compareTo && compareTo.endDate < ledger.startDate;
    const compareUsed = !!compareTo && !compareBefore;

    // One scan for the current period and an adjacent previous one; two for last year.
    let rowsCur;
    let rowsCmp;
    if (compareUsed && compareRaw === "previous") {
        rowsCur = await sumLines({
            organizationId, scanFrom: clampFrom(compareTo), scanTo: period.end,
            buckets: [{ key: "cur", from: period.start, to: period.end }, { key: "prev", from: compareTo.start, to: compareTo.end }],
        });
        rowsCmp = rowsCur;
    } else {
        const calls = [sumLines({
            organizationId, scanFrom: clampFrom(period), scanTo: period.end, buckets: [{ key: "cur", from: period.start, to: period.end }],
        })];
        if (compareUsed) {
            calls.push(sumLines({
                organizationId, scanFrom: clampFrom(compareTo), scanTo: compareTo.end,
                buckets: [{ key: "prev", from: compareTo.start, to: compareTo.end }],
            }));
        }
        [rowsCur, rowsCmp] = await Promise.all(calls);
    }

    const allRows = rowsCmp && rowsCmp !== rowsCur ? [...rowsCur, ...rowsCmp] : rowsCur;
    const [accountList, branches] = await Promise.all([
        allRows.length
            ? Account.find({ _id: { $in: [...new Set(allRows.map((r) => r.accountId))] }, organizationId }).maxTimeMS(REPORT_MAX_TIME_MS).lean()
            : [],
        Branch.find({ organizationId }).select("name isActive").maxTimeMS(REPORT_MAX_TIME_MS).lean(),
    ]);
    const accounts = new Map(accountList.map((a) => [String(a._id), a]));

    const part = branch === "all" ? "all" : (branch === "head" ? "head" : String(branchId));
    const curRaw = rawFigures({ rows: rowsCur, key: "cur", part, accounts });
    const cmpRaw = compareUsed ? rawFigures({ rows: rowsCmp, key: "prev", part, accounts }) : null;
    const current = figuresOut(curRaw, cmpRaw, accounts);
    const compare = cmpRaw ? figuresOut(cmpRaw, curRaw, accounts) : null;

    let byBranch = null;
    if (branch === "all") {
        const hasRows = (id) => rowsCur.some((r) => r.branchId === id);
        const entries = [{ id: null, part: "head", name: null }];
        for (const b of branches) {
            const id = String(b._id);
            if (b.isActive === false && !hasRows(id)) continue;
            entries.push({ id, part: id, name: b.name });
        }
        byBranch = entries.map((e) => {
            const f = figuresOut(rawFigures({ rows: rowsCur, key: "cur", part: e.part, accounts }), null, accounts);
            return { branchId: e.id, name: e.name, netSales: f.netSales, grossProfit: f.grossProfit, netProfit: f.netProfit };
        });
    }

    return {
        started: true,
        beforeStart: false,
        startDate: ledger.startDate,
        period: periodJSON(period),
        effectiveFrom: partialOf(period) ? ledger.startDate : period.startDate,
        partial: partialOf(period),
        branch,
        branchName: branchId ? branches.find((b) => String(b._id) === String(branchId))?.name ?? null : null,
        generatedAt: new Date().toISOString(),
        current,
        compareTo: periodJSON(compareTo),
        compareNote: compareBefore ? "beforeStart" : null,
        compare,
        comparePartial: compareUsed ? partialOf(compareTo) : false,
        byBranch,
    };
}
