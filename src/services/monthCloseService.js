import Sale from "../Schemas/sale.js";
import Branch from "../Schemas/branch.js";
import MonthClose from "../Schemas/monthClose.js";
import { AppError, runInTransaction } from "../utils/transaction.js";
import {
    resolvePeriod, localDateString, businessTimeZone, seriesBuckets, rangeOf,
} from "../utils/period.js";
import {
    liveTotalsByBranch, liveSeriesByBranch, mergeSeries, seriesList, sumTotals, emptyTotals,
    summaryFrom, profitLossFrom, moneyOwedByBranch, isZeroTotals, prevMonthKey, nextMonthKey, r2,
} from "./reportCore.js";
import { allBranchIds } from "./branchService.js";

/**
 * Month close: freeze a month's figures so they never change afterwards.
 *
 * Rules for closing month M:
 *   - M has fully ended in business time;
 *   - M is not closed yet;
 *   - the month before M is closed, or M is the organization's first month
 *     with any sale (so months are closed in order, none skipped).
 * Closing writes one snapshot per branch (every active branch, plus any
 * inactive branch with figures that month) and one organization total, in
 * one transaction. Later corrections dated inside M (backdated expenses,
 * late salaries) do not change M's snapshot.
 */

const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August",
    "September", "October", "November", "December"];

const keyOf = (year, month) => `${year}-${String(month).padStart(2, "0")}`;
const labelOf = (key) => `${MONTHS_LONG[+key.slice(5, 7) - 1]} ${key.slice(0, 4)}`;
const monthPeriod = (key) => resolvePeriod({ period: "month", date: `${key}-01` });

/** Month of the first sale in any branch, closed ones too. Naming the branches lets the index give it without a sort. */
async function firstSaleMonth(orgId, session = null) {
    const first = await Sale.findOne({ organizationId: orgId, branchId: { $in: await allBranchIds(orgId, session) } }).sort({ createdAt: 1 }).select("createdAt")
        .session(session).lean();
    return first ? localDateString(first.createdAt, businessTimeZone()).slice(0, 7) : null;
}

async function isClosed(orgId, key, session = null) {
    return !!(await MonthClose.exists({ organizationId: orgId, monthKey: key, branchId: null }).session(session));
}

/**
 * Why month `key` cannot be closed now, or null when it can.
 * `firstSale`: the first sale month when the caller already knows it (null = no sales).
 */
async function blockReason(orgId, key, now, { session = null, firstSale } = {}) {
    if (monthPeriod(key).end > now) return `${labelOf(key)} has not ended yet`;
    if (await isClosed(orgId, key, session)) return `${labelOf(key)} is already closed`;
    const prev = prevMonthKey(key);
    if (await isClosed(orgId, prev, session)) return null;
    const first = firstSale === undefined ? await firstSaleMonth(orgId, session) : firstSale;
    if (!first) return "There are no sales yet, so there is no month to close";
    if (key === first) return null;
    if (key < first) return `${labelOf(key)} is before the first sale (${labelOf(first)}); start by closing ${labelOf(first)}`;
    return `Close ${labelOf(prev)} first — months are closed in order`;
}

/** Live figures of one month, per branch and total, ready to store. */
async function monthFigures(orgId, key) {
    const p = monthPeriod(key);
    const range = rangeOf(p.startDate, p.endExclusiveDate, p.timeZone);
    const buckets = seriesBuckets(p); // daily
    const [byBranch, seriesBy, owed] = await Promise.all([
        liveTotalsByBranch(orgId, null, range),
        liveSeriesByBranch(orgId, null, range, buckets.format, p.timeZone),
        moneyOwedByBranch(orgId, null),
    ]);
    const build = (totals, seriesMap, owedAmount) => ({
        totals,
        series: seriesList(buckets.keys, seriesMap ?? new Map())
            .filter((pt) => pt.netSales || pt.costOfGoods || pt.saleCount)
            .map(({ date, netSales, costOfGoods, saleCount }) => ({ date, netSales, costOfGoods, saleCount })),
        summary: summaryFrom(totals),
        profitLoss: profitLossFrom(totals),
        moneyOwedAtClose: r2(owedAmount ?? 0),
    });
    const total = sumTotals(byBranch);
    const owedTotal = [...owed.values()].reduce((s, o) => s + o.amount, 0);
    return {
        period: p,
        total: build(total, mergeSeries(seriesBy), owedTotal),
        branch: (id) => build(byBranch.get(id) ?? emptyTotals(), seriesBy.get(id), owed.get(id)?.amount),
        hasFigures: (id) => byBranch.has(id) && !isZeroTotals(byBranch.get(id)),
    };
}

export async function closeMonth({ orgId, userId, year, month, now = new Date() }) {
    const key = keyOf(year, month);
    const reason = await blockReason(orgId, key, now);
    if (reason) throw new AppError(reason.includes("already closed") ? 409 : 400, reason);

    const figures = await monthFigures(orgId, key);
    const branches = await Branch.find({ organizationId: orgId }).select("isActive").lean();
    const branchIds = branches
        .filter((b) => b.isActive || figures.hasFigures(String(b._id)))
        .map((b) => b._id);

    const closedAt = new Date();
    const docs = [
        { organizationId: orgId, year, month, monthKey: key, branchId: null, figures: figures.total, closedBy: userId, closedAt },
        ...branchIds.map((b) => ({
            organizationId: orgId, year, month, monthKey: key, branchId: b,
            figures: figures.branch(String(b)), closedBy: userId, closedAt,
        })),
    ];

    try {
        await runInTransaction(async (session) => {
            // Re-check inside the transaction (another owner may have closed meanwhile).
            const again = await blockReason(orgId, key, now, { session });
            if (again) throw new AppError(again.includes("already closed") ? 409 : 400, again);
            await MonthClose.create(docs, { session, ordered: true });
        });
    } catch (err) {
        if (err?.code === 11000) throw new AppError(409, `${labelOf(key)} is already closed`);
        throw err;
    }

    return {
        year, month, key, label: labelOf(key),
        closedAt,
        branchCount: branchIds.length,
        summary: figures.total.summary,
        profitLoss: figures.total.profitLoss,
    };
}

export async function listClosedMonths(orgId) {
    const rows = await MonthClose.find({ organizationId: orgId, branchId: null })
        .sort({ monthKey: -1 })
        .populate("closedBy", "firstName lastName")
        .lean();
    return rows.map((r) => ({
        year: r.year,
        month: r.month,
        key: r.monthKey,
        label: labelOf(r.monthKey),
        closedAt: r.closedAt,
        closedBy: r.closedBy ? { id: r.closedBy._id, name: `${r.closedBy.firstName ?? ""} ${r.closedBy.lastName ?? ""}`.trim() } : null,
        netSales: r.figures?.summary?.netSales ?? 0,
        grossProfit: r.figures?.summary?.grossProfit ?? 0,
        netProfit: r.figures?.summary?.netProfit ?? 0,
    }));
}

/** Which month can be closed next, and whether it can be closed now. */
export async function monthCloseStatus(orgId, now = new Date()) {
    const last = await MonthClose.findOne({ organizationId: orgId, branchId: null }).sort({ monthKey: -1 }).lean();
    const firstSale = await firstSaleMonth(orgId);
    const nextKey = last ? nextMonthKey(last.monthKey) : firstSale;

    let next = null;
    if (nextKey) {
        const reason = await blockReason(orgId, nextKey, now, { firstSale });
        const p = monthPeriod(nextKey);
        next = {
            year: +nextKey.slice(0, 4),
            month: +nextKey.slice(5, 7),
            key: nextKey,
            label: labelOf(nextKey),
            canClose: !reason,
            reason,
            endsAt: p.end,
        };
    }
    return {
        lastClosed: last ? { key: last.monthKey, label: labelOf(last.monthKey), closedAt: last.closedAt } : null,
        firstSaleMonth: firstSale,
        nextToClose: next,
        timeZone: businessTimeZone(),
    };
}
