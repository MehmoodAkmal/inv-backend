import mongoose from "mongoose";
import joi from "joi";
import Sale from "../Schemas/sale.js";
import Expense from "../Schemas/expense.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import Stock from "../Schemas/stock.js";
import Customer from "../Schemas/customer.js";
import Branch from "../Schemas/branch.js";
import Item from "../Schemas/item.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import SaleReturn from "../Schemas/saleReturn.js";
import { emptyReturns, returnsBy, returnTotals, stockLossByBranch } from "../services/reportCore.js";
import { todayTill } from "../services/dayCloseService.js";
import { canSeeCost } from "../utils/costVisibility.js";
import { addDays, businessTimeZone, localMidnight, todayLocal } from "../utils/period.js";
import { trimReport } from "../utils/features.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const fail = (res, status, message) =>
    res.status(status).json({ success: false, message });

const r2 = (n) => Math.round((n ?? 0) * 100) / 100;

// Parse ISO date string to start of day (00:00:00.000 UTC)
const dayStart = (iso) => new Date(`${iso}T00:00:00.000Z`);

// Parse ISO date string to end of day (23:59:59.999 UTC)
const dayEnd   = (iso) => new Date(`${iso}T23:59:59.999Z`);

// ── Date range validator (reused across endpoints) ─────────────────────────
const dateRangeSchema = joi.object({
    startDate: joi.date().iso().required(),
    endDate:   joi.date().iso().min(joi.ref("startDate")).required()
               .messages({ "date.min": "endDate must not be before startDate" }),
}).unknown(true); // allow other query params to pass through

// ── Sale P&L aggregation helper ────────────────────────────────────────────
// Returns { totalRevenue, totalCOGS, totalCashSales, totalCreditSales, saleCount }
async function salePnL(matchStage) {
    const result = await Sale.aggregate([
        { $match: matchStage },
        { $facet: {
            // Top-level revenue and payment-type breakdown (no unwind needed)
            summary: [
                { $group: {
                    _id: null,
                    totalRevenue:     { $sum: "$totalAmount" },
                    totalCashSales:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                    totalCreditSales: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                    saleCount:        { $sum: 1 },
                }},
            ],
            // COGS requires unwinding the items subdocument array
            cogs: [
                { $unwind: "$items" },
                { $group: {
                    _id: null,
                    totalCOGS: { $sum: { $multiply: ["$items.quantity", "$items.costPriceAtSale"] } },
                }},
            ],
        }},
    ]);

    const summary = result[0]?.summary[0] ?? {};
    const cogs    = result[0]?.cogs[0] ?? {};

    return {
        totalRevenue:     r2(summary.totalRevenue     ?? 0),
        totalCashSales:   r2(summary.totalCashSales   ?? 0),
        totalCreditSales: r2(summary.totalCreditSales ?? 0),
        saleCount:        summary.saleCount ?? 0,
        totalCOGS:        r2(cogs.totalCOGS ?? 0),
    };
}

// ── Returns aggregation helpers ────────────────────────────────────────────
// Shared with the period reports: services/reportCore.js (moved unchanged).
// Sale returns are netted out of every sales figure in the period in which
// the return was recorded (SaleReturn.createdAt), in the branch that took the
// goods back. Response fields keep their names (now net of returns); the
// return amounts are added alongside.

/** Sales P&L for a period with returns subtracted. */
async function netSalePnL(saleMatch, returnMatch) {
    const [pnl, returns] = await Promise.all([salePnL(saleMatch), returnTotals(returnMatch)]);
    return {
        totalRevenue:      r2(pnl.totalRevenue - returns.amount),
        totalCashSales:    r2(pnl.totalCashSales - returns.cashAmount),
        totalCreditSales:  r2(pnl.totalCreditSales - returns.creditAmount),
        saleCount:         pnl.saleCount,
        totalCOGS:         r2(pnl.totalCOGS - returns.cost),
        salesBeforeReturns: pnl.totalRevenue,
        cogsBeforeReturns:  pnl.totalCOGS,
        returns,
    };
}

/**
 * Stock lost / found in an inclusive [start, end] range (the old reports use
 * UTC day edges): one shared rule from reportCore. Returns
 * { total: {stockLost, stockFound}, byBranch: Map }.
 */
async function legacyStockLoss(orgId, branchId, start, end) {
    const byBranch = await stockLossByBranch(orgId, branchId, { start, end: new Date(end.getTime() + 1) });
    const total = { stockLost: 0, stockFound: 0 };
    for (const v of byBranch.values()) { total.stockLost += v.stockLost; total.stockFound += v.stockFound; }
    return { total: { stockLost: r2(total.stockLost), stockFound: r2(total.stockFound) }, byBranch };
}

// ── Expense aggregation helper ─────────────────────────────────────────────
async function totalExpensesAgg(matchStage) {
    const result = await Expense.aggregate([
        { $match: matchStage },
        { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    return r2(result[0]?.total ?? 0);
}

// ── Salary aggregation helper ──────────────────────────────────────────────
// SalaryPayment uses `paidOn` (Date) field for date filtering.
async function totalSalariesAgg(matchStage) {
    const result = await SalaryPayment.aggregate([
        { $match: matchStage },
        { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    return r2(result[0]?.total ?? 0);
}

// ── Outstanding credit helper ──────────────────────────────────────────────
async function outstandingCredit(filter) {
    const result = await Customer.aggregate([
        { $match: { ...filter, currentBalance: { $gt: 0 }, isActive: true } },
        { $group: { _id: null, total: { $sum: "$currentBalance" } } },
    ]);
    return r2(result[0]?.total ?? 0);
}

// ── 1. getProfitLoss ───────────────────────────────────────────────────────
// GET /reports/profit-loss — admin, manager
export const getProfitLoss = async (req, res) => {
    try {
        const { error, value } = dateRangeSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { organizationId, role } = req.user;
        const orgId = new mongoose.Types.ObjectId(organizationId);

        // Branch scoping: manager and cashier always get their own branch
        // (a branchId in the query is ignored for them)
        let branchId = null;
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = new mongoose.Types.ObjectId(req.allowedBranchId);
        } else if (req.query.branchId) {
            branchId = new mongoose.Types.ObjectId(req.query.branchId);
        }

        const start = dayStart(value.startDate.toISOString().slice(0, 10));
        const end   = dayEnd(value.endDate.toISOString().slice(0, 10));

        // Build match stages — branchId optional
        const baseMatch = branchId
            ? { organizationId: orgId, branchId }
            : { organizationId: orgId };

        const saleMatcher    = { ...baseMatch, createdAt: { $gte: start, $lte: end } };
        const returnMatcher  = { ...baseMatch, createdAt: { $gte: start, $lte: end } };
        const expenseMatcher = { ...baseMatch, date:      { $gte: start, $lte: end } };
        const salaryMatcher  = { ...baseMatch, paidOn:    { $gte: start, $lte: end } };
        const creditFilter   = branchId
            ? { organizationId: orgId, branchId }
            : { organizationId: orgId };

        // Run all aggregations in parallel
        const [pnl, totalExpenses, totalSalaries, totalOutstandingCredit, stockLoss] = await Promise.all([
            netSalePnL(saleMatcher, returnMatcher),
            totalExpensesAgg(expenseMatcher),
            totalSalariesAgg(salaryMatcher),
            outstandingCredit(creditFilter),
            legacyStockLoss(orgId, branchId, start, end),
        ]);
        const { stockLost, stockFound } = stockLoss.total;

        const grossProfit = r2(pnl.totalRevenue - pnl.totalCOGS);
        const netProfit   = r2(grossProfit - totalExpenses - totalSalaries - stockLost + stockFound);

        return res.status(200).json({
            success: true,
            message: "Profit & loss report generated",
            data: {
                branchId:             branchId ?? null,
                startDate:            value.startDate,
                endDate:              value.endDate,
                // Revenue (net of returns recorded in the period)
                totalRevenue:         pnl.totalRevenue,
                totalCashSales:       pnl.totalCashSales,
                totalCreditSales:     pnl.totalCreditSales,
                saleCount:            pnl.saleCount,
                // Cost
                totalCOGS:            pnl.totalCOGS,
                grossProfit,
                // Operating costs
                totalExpenses,
                totalSalaries,
                // Stock lost (adjustments out, transfer shortage, written-off returns) and found
                stockLost,
                stockFound,
                // Net
                netProfit,
                // Returns in the period (already subtracted above)
                salesBeforeReturns:   pnl.salesBeforeReturns,
                cogsBeforeReturns:    pnl.cogsBeforeReturns,
                totalReturns:         pnl.returns.amount,
                returns:              pnl.returns,
                // Snapshot — not period-filtered
                ...(req.disabledFeatures?.includes("udhaar") ? {} : { totalOutstandingCredit }),
            },
        });
    } catch (err) {
        console.error("getProfitLoss error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 2. getBranchComparison ─────────────────────────────────────────────────
// GET /reports/branch-comparison — admin only
export const getBranchComparison = async (req, res) => {
    try {
        const { error, value } = dateRangeSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { organizationId } = req.user;
        const orgId = new mongoose.Types.ObjectId(organizationId);

        const start = dayStart(value.startDate.toISOString().slice(0, 10));
        const end   = dayEnd(value.endDate.toISOString().slice(0, 10));

        // ── Sales per branch ──────────────────────────────────────────────
        const salesByBranch = await Sale.aggregate([
            { $match: { organizationId: orgId, createdAt: { $gte: start, $lte: end } } },
            { $facet: {
                summary: [
                    { $group: {
                        _id:              "$branchId",
                        totalRevenue:     { $sum: "$totalAmount" },
                        totalCashSales:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                        totalCreditSales: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                        saleCount:        { $sum: 1 },
                    }},
                ],
                cogs: [
                    { $unwind: "$items" },
                    { $group: {
                        _id:       "$branchId",
                        totalCOGS: { $sum: { $multiply: ["$items.quantity", "$items.costPriceAtSale"] } },
                    }},
                ],
            }},
        ]);

        // ── Returns per branch ────────────────────────────────────────────
        const returnsByBranch = await returnsBy(
            { organizationId: orgId, createdAt: { $gte: start, $lte: end } },
            "$branchId"
        );

        // ── Expenses per branch ───────────────────────────────────────────
        const expensesByBranch = await Expense.aggregate([
            { $match: { organizationId: orgId, date: { $gte: start, $lte: end } } },
            { $group: { _id: "$branchId", totalExpenses: { $sum: "$amount" } } },
        ]);

        // ── Salaries per branch ───────────────────────────────────────────
        const salariesByBranch = await SalaryPayment.aggregate([
            { $match: { organizationId: orgId, paidOn: { $gte: start, $lte: end } } },
            { $group: { _id: "$branchId", totalSalaries: { $sum: "$amount" } } },
        ]);

        // ── Stock lost / found per branch ─────────────────────────────────
        const stockLossMap = (await legacyStockLoss(orgId, null, start, end)).byBranch;

        // ── All branches for this org ─────────────────────────────────────
        const branches = await Branch.find({ organizationId: orgId }).lean();

        // ── Merge into one object per branch ──────────────────────────────
        const summaryMap  = Object.fromEntries((salesByBranch[0]?.summary  ?? []).map((r) => [r._id.toString(), r]));
        const cogsMap     = Object.fromEntries((salesByBranch[0]?.cogs     ?? []).map((r) => [r._id.toString(), r]));
        const expenseMap  = Object.fromEntries(expensesByBranch.map((r) => [r._id.toString(), r]));
        const salaryMap   = Object.fromEntries(salariesByBranch.map((r) => [r._id.toString(), r]));

        const rows = branches.map((branch) => {
            const key           = branch._id.toString();
            const s             = summaryMap[key]  ?? {};
            const c             = cogsMap[key]     ?? {};
            const e             = expenseMap[key]  ?? {};
            const sal           = salaryMap[key]   ?? {};
            const ret           = returnsByBranch.get(key) ?? emptyReturns();
            const totalRevenue  = r2((s.totalRevenue ?? 0) - ret.amount);
            const totalCOGS     = r2((c.totalCOGS    ?? 0) - ret.cost);
            const grossProfit   = r2(totalRevenue - totalCOGS);
            const totalExpenses = r2(e.totalExpenses ?? 0);
            const totalSalaries = r2(sal.totalSalaries ?? 0);
            const loss          = stockLossMap.get(key) ?? { stockLost: 0, stockFound: 0 };
            const netProfit     = r2(grossProfit - totalExpenses - totalSalaries - loss.stockLost + loss.stockFound);

            return {
                branchId:         branch._id,
                branchName:       branch.name,
                totalRevenue,
                totalCashSales:   r2((s.totalCashSales   ?? 0) - ret.cashAmount),
                totalCreditSales: r2((s.totalCreditSales ?? 0) - ret.creditAmount),
                saleCount:        s.saleCount ?? 0,
                totalCOGS,
                grossProfit,
                totalExpenses,
                totalSalaries,
                stockLost:        loss.stockLost,
                stockFound:       loss.stockFound,
                netProfit,
                totalReturns:     ret.amount,
                returns:          ret,
            };
        });

        // Sort by netProfit descending
        rows.sort((a, b) => b.netProfit - a.netProfit);
        if (req.disabledFeatures?.includes("profitReports")) {
            rows.sort((a, b) => b.totalRevenue - a.totalRevenue);
            for (const row of rows) {
                delete row.netProfit;
                delete row.grossProfit;
            }
        }

        return res.status(200).json({
            success: true,
            message: "Branch comparison report generated",
            data: {
                startDate: value.startDate,
                endDate:   value.endDate,
                branches:  rows,
            },
        });
    } catch (err) {
        console.error("getBranchComparison error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getLowStockAlert ────────────────────────────────────────────────────
// GET /reports/low-stock — admin, manager
export const getLowStockAlert = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const orgId = new mongoose.Types.ObjectId(organizationId);

        // Manager and cashier: own branch only (query branchId ignored)
        let branchFilter = {};
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchFilter = { branchId: new mongoose.Types.ObjectId(req.allowedBranchId) };
        } else if (req.query.branchId) {
            branchFilter = { branchId: new mongoose.Types.ObjectId(req.query.branchId) };
        }

        // Single aggregation: $lookup Item and $lookup Branch, filter in pipeline
        // — avoids N+1 queries entirely
        const alerts = await Stock.aggregate([
            { $match: { organizationId: orgId, ...branchFilter } },

            // Join Item to get reorderLevel
            { $lookup: {
                from:         "items",
                localField:   "itemId",
                foreignField: "_id",
                as:           "item",
            }},
            { $unwind: "$item" },

            // Only keep stock where quantity <= reorderLevel and item is active
            { $match: {
                "item.isActive": true,
                $expr: { $lte: ["$quantity", "$item.reorderLevel"] },
            }},

            // Join Branch for name
            { $lookup: {
                from:         "branches",
                localField:   "branchId",
                foreignField: "_id",
                as:           "branch",
            }},
            { $unwind: { path: "$branch", preserveNullAndEmptyArrays: true } },

            // Project only what the frontend needs
            { $project: {
                _id:             0,
                itemId:          "$item._id",
                itemName:        "$item.name",
                sku:             "$item.sku",
                unit:            "$item.unit",
                branchId:        1,
                branchName:      "$branch.name",
                currentQuantity: "$quantity",
                reorderLevel:    "$item.reorderLevel",
            }},

            { $sort: { currentQuantity: 1 } }, // most critical (lowest qty) first
        ]);

        return res.status(200).json({
            success: true,
            message: "Low stock alerts fetched",
            data:    alerts,
        });
    } catch (err) {
        console.error("getLowStockAlert error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 4. getDashboardSummary ─────────────────────────────────────────────────
// GET /reports/dashboard-summary — admin, manager, cashier
export const getDashboardSummary = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const orgId = new mongoose.Types.ObjectId(organizationId);

        // Branch scoping
        let branchId = null;
        if (role === "manager" || role === "cashier") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = new mongoose.Types.ObjectId(req.allowedBranchId);
        } else if (req.query.branchId) {
            branchId = new mongoose.Types.ObjectId(req.query.branchId);
        }

        const baseMatch = branchId
            ? { organizationId: orgId, branchId }
            : { organizationId: orgId };

        // Days are cut at local midnight in the business time zone
        // (utils/period.js), not UTC: a sale at 20:30 UTC is the next day in
        // Karachi. All ranges are [start, end) with an exclusive end.
        const tz         = businessTimeZone();
        const todayStr   = todayLocal();
        const todayStart = localMidnight(todayStr, tz);
        const todayEnd   = localMidnight(addDays(todayStr, 1), tz); // exclusive

        // This month (local) up to the end of today
        const monthStart = localMidnight(`${todayStr.slice(0, 7)}-01`, tz);
        const monthEnd   = todayEnd;

        // Run all summary queries in parallel — no P&L unwind needed, just counts/sums
        const [todaySalesAgg, monthSalesAgg, lowStockCount, outstandingTotal] = await Promise.all([
            // Today's sales
            Sale.aggregate([
                { $match: { ...baseMatch, createdAt: { $gte: todayStart, $lt: todayEnd } } },
                { $group: {
                    _id:          null,
                    count:        { $sum: 1 },
                    totalAmount:  { $sum: "$totalAmount" },
                    cashAmount:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                    creditAmount: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                }},
            ]),

            // This month's sales
            Sale.aggregate([
                { $match: { ...baseMatch, createdAt: { $gte: monthStart, $lt: monthEnd } } },
                { $group: {
                    _id:         null,
                    count:       { $sum: 1 },
                    totalAmount: { $sum: "$totalAmount" },
                }},
            ]),

            // Low stock count — stock docs where quantity <= reorderLevel (via lookup)
            Stock.aggregate([
                { $match: { organizationId: orgId, ...(branchId ? { branchId } : {}) } },
                { $lookup: { from: "items", localField: "itemId", foreignField: "_id", as: "item" } },
                { $unwind: "$item" },
                { $match: { "item.isActive": true, $expr: { $lte: ["$quantity", "$item.reorderLevel"] } } },
                { $count: "total" },
            ]),

            // Outstanding credit total
            Customer.aggregate([
                { $match: { ...baseMatch, currentBalance: { $gt: 0 }, isActive: true } },
                { $group: { _id: null, total: { $sum: "$currentBalance" } } },
            ]),
        ]);

        // Yesterday (local)
        const yStr           = addDays(todayStr, -1);
        const yesterdayStart = localMidnight(yStr, tz);
        const yesterdayEnd   = todayStart; // exclusive

        // First day of the 7-day trend (today + 6 prior local days)
        const trendStartStr = addDays(todayStr, -6);
        const trendStart    = localMidnight(trendStartStr, tz);
        const localDay = (field) => ({ $dateToString: { format: "%Y-%m-%d", date: field, timezone: tz } });

        // 7-day daily trend (today + 6 prior days)
        const [yesterdaySalesAgg, sevenDayAgg] = await Promise.all([
            Sale.aggregate([
                { $match: { ...baseMatch, createdAt: { $gte: yesterdayStart, $lt: yesterdayEnd } } },
                { $group: {
                    _id:          null,
                    count:        { $sum: 1 },
                    totalAmount:  { $sum: "$totalAmount" },
                    cashAmount:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                    creditAmount: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                }},
            ]),
            Sale.aggregate([
                { $match: { ...baseMatch, createdAt: { $gte: trendStart, $lt: todayEnd } } },
                { $group: {
                    _id: localDay("$createdAt"),
                    total:  { $sum: "$totalAmount" },
                    cash:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                    credit: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                    count:  { $sum: 1 },
                }},
                { $sort: { "_id": 1 } },
            ]),
        ]);

        // Returns recorded in the same windows (netted out below)
        const [todayReturns, yesterdayReturns, monthReturns, trendReturns] = await Promise.all([
            returnTotals({ ...baseMatch, createdAt: { $gte: todayStart, $lt: todayEnd } }),
            returnTotals({ ...baseMatch, createdAt: { $gte: yesterdayStart, $lt: yesterdayEnd } }),
            returnTotals({ ...baseMatch, createdAt: { $gte: monthStart, $lt: monthEnd } }),
            returnsBy(
                { ...baseMatch, createdAt: { $gte: trendStart, $lt: todayEnd } },
                localDay("$createdAt")
            ),
        ]);

        // Fill all 7 days (including days with zero sales)
        const trendMap = Object.fromEntries(sevenDayAgg.map((d) => [d._id, d]));
        const trend = Array.from({ length: 7 }, (_, i) => {
            const key = addDays(trendStartStr, i);
            const d   = new Date(`${key}T12:00:00.000Z`); // only for the weekday label
            const day = trendMap[key] ?? {};
            const ret = trendReturns.get(key) ?? emptyReturns();
            return {
                date:    key,
                label:   d.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
                total:   r2((day.total  ?? 0) - ret.amount),
                cash:    r2((day.cash   ?? 0) - ret.cashAmount),
                credit:  r2((day.credit ?? 0) - ret.creditAmount),
                count:   day.count ?? 0,
                returns: ret.amount,
            };
        });

        const today     = todaySalesAgg[0]  ?? {};
        // A6: the till uses the same maths as Close the day (expectedCash).
        const till = await todayTill({ organizationId, branchIds: branchId ? [String(branchId)] : null });
        const yesterdayData = yesterdaySalesAgg[0] ?? {};
        const month     = monthSalesAgg[0]  ?? {};
        // Item 8: the cost of returned goods is purchase cost; without cost rights
        // (a cashier) the returns blocks keep count, amounts and units only.
        const seeCost = await canSeeCost(req);
        const dashReturns = (r) => {
            if (seeCost) return r;
            const { cost, writtenOffCost, ...rest } = r; // eslint-disable-line no-unused-vars
            return rest;
        };

        return res.status(200).json({
            success: true,
            message: "Dashboard summary fetched",
            data: {
                branchId: branchId ?? null,
                // Amounts are net of returns recorded in the same window.
                today: {
                    saleCount:        today.count        ?? 0,
                    totalAmount:      r2((today.totalAmount  ?? 0) - todayReturns.amount),
                    cashSales:        r2((today.cashAmount   ?? 0) - todayReturns.cashAmount),
                    creditSales:      r2((today.creditAmount ?? 0) - todayReturns.creditAmount),
                    returns:          dashReturns(todayReturns),
                    till: {
                        salesToday:           r2((today.totalAmount ?? 0) - todayReturns.amount),
                        cashInDrawerNow:      till.cashInDrawerNow,
                        otherAccounts:        till.otherAccounts,
                        owedFromToday:        till.owedFromToday,
                        cashSalesInDrawer:    till.cashSalesInDrawer,
                        customerPaymentsCash: till.customerPaymentsCash,
                    },
                },
                yesterday: {
                    saleCount:        yesterdayData.count        ?? 0,
                    totalAmount:      r2((yesterdayData.totalAmount  ?? 0) - yesterdayReturns.amount),
                    cashSales:        r2((yesterdayData.cashAmount   ?? 0) - yesterdayReturns.cashAmount),
                    creditSales:      r2((yesterdayData.creditAmount ?? 0) - yesterdayReturns.creditAmount),
                    returns:          dashReturns(yesterdayReturns),
                },
                thisMonth: {
                    saleCount:   month.count       ?? 0,
                    totalAmount: r2((month.totalAmount ?? 0) - monthReturns.amount),
                    returns:     dashReturns(monthReturns),
                },
                trend7Days:            trend,
                lowStockItemCount:      lowStockCount[0]?.total  ?? 0,
                ...(req.disabledFeatures?.includes("udhaar")
                    ? {}
                    : { outstandingCreditTotal: r2(outstandingTotal[0]?.total ?? 0) }),
            },
        });
    } catch (err) {
        console.error("getDashboardSummary error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 5. getComprehensiveReport ─────────────────────────────────────────────
// GET /reports/comprehensive — admin only
export const getComprehensiveReport = async (req, res) => {
    try {
        if (req.user.role !== "admin") {
            return fail(res, 403, "Access denied. Only administrators can generate executive reports.");
        }

        const { organizationId } = req.user;
        const orgId = new mongoose.Types.ObjectId(organizationId);

        const {
            interval = "monthly", // "daily" | "monthly" | "6months" | "annually" | "custom"
            date,
            month,
            year,
            half,
            startDate,
            endDate,
            branchId,
        } = req.query;

        // 1. Resolve date range
        let start, end, periodLabel;
        const now = new Date();

        if (interval === "daily") {
            const dStr = date ? String(date).slice(0, 10) : now.toISOString().slice(0, 10);
            start = dayStart(dStr);
            end   = dayEnd(dStr);
            periodLabel = `Daily (${dStr})`;
        } else if (interval === "monthly") {
            const y = year ? parseInt(year, 10) : now.getUTCFullYear();
            const m = month ? parseInt(month, 10) : (now.getUTCMonth() + 1);
            const padM = String(m).padStart(2, "0");
            const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
            start = new Date(`${y}-${padM}-01T00:00:00.000Z`);
            end   = new Date(`${y}-${padM}-${String(lastDay).padStart(2, "0")}T23:59:59.999Z`);
            const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
            periodLabel = `Monthly (${monthNames[m - 1]} ${y})`;
        } else if (interval === "6months") {
            const y = year ? parseInt(year, 10) : now.getUTCFullYear();
            const h = half ? String(half).toUpperCase() : (now.getUTCMonth() < 6 ? "H1" : "H2");
            if (h === "H1") {
                start = new Date(`${y}-01-01T00:00:00.000Z`);
                end   = new Date(`${y}-06-30T23:59:59.999Z`);
                periodLabel = `6 Months (H1 Jan–Jun ${y})`;
            } else if (h === "H2") {
                start = new Date(`${y}-07-01T00:00:00.000Z`);
                end   = new Date(`${y}-12-31T23:59:59.999Z`);
                periodLabel = `6 Months (H2 Jul–Dec ${y})`;
            } else {
                const sixMonthsAgo = new Date(now);
                sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 6);
                start = new Date(`${sixMonthsAgo.toISOString().slice(0, 10)}T00:00:00.000Z`);
                end   = new Date(`${now.toISOString().slice(0, 10)}T23:59:59.999Z`);
                periodLabel = `Last 6 Months (Rolling)`;
            }
        } else if (interval === "annually") {
            const y = year ? parseInt(year, 10) : now.getUTCFullYear();
            start = new Date(`${y}-01-01T00:00:00.000Z`);
            end   = new Date(`${y}-12-31T23:59:59.999Z`);
            periodLabel = `Annual (${y})`;
        } else if (interval === "custom") {
            if (!startDate || !endDate) {
                return fail(res, 400, "startDate and endDate are required for custom interval");
            }
            const sStr = String(startDate).slice(0, 10);
            const eStr = String(endDate).slice(0, 10);
            start = dayStart(sStr);
            end   = dayEnd(eStr);
            if (end < start) {
                return fail(res, 400, "endDate cannot be before startDate");
            }
            periodLabel = `Custom (${sStr} to ${eStr})`;
        } else {
            return fail(res, 400, "Invalid interval. Allowed: daily, monthly, 6months, annually, custom");
        }

        // 2. Resolve branch scoping
        let targetBranchId = null;
        let branchInfo = null;
        if (branchId && branchId !== "all" && branchId !== "null" && branchId !== "undefined") {
            if (!mongoose.Types.ObjectId.isValid(branchId)) {
                return fail(res, 400, "Invalid branch ID");
            }
            targetBranchId = new mongoose.Types.ObjectId(branchId);
            branchInfo = await Branch.findOne({ _id: targetBranchId, organizationId: orgId, isActive: true }).lean();
            if (!branchInfo) {
                return fail(res, 400, "Branch not found or inactive");
            }
        }

        // Base match objects
        const baseMatch = targetBranchId
            ? { organizationId: orgId, branchId: targetBranchId }
            : { organizationId: orgId };

        const saleMatch     = { ...baseMatch, createdAt: { $gte: start, $lte: end } };
        const returnMatch   = { ...baseMatch, createdAt: { $gte: start, $lte: end } };
        const expenseMatch  = { ...baseMatch, date:      { $gte: start, $lte: end } };
        const salaryMatch   = { ...baseMatch, paidOn:    { $gte: start, $lte: end } };
        const ledgerMatch   = { ...baseMatch, createdAt: { $gte: start, $lte: end } };
        const stockMatch    = { ...baseMatch };
        const customerMatch = { ...baseMatch, isActive: true };

        // Determine timeline grouping format
        const diffDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24));
        const groupFormat = diffDays <= 45 ? "%Y-%m-%d" : "%Y-%m";

        // 3. Parallel database queries
        const [
            salesAgg,
            categorySalesAgg,
            expensesAgg,
            salariesAgg,
            stockValuationAgg,
            receivablesAgg,
            ledgerAgg,
            salesTimelineAgg,
            expenseTimelineAgg,
            branchList,
            branchSalesAgg,
            branchExpensesAgg,
            branchSalariesAgg,
            periodReturns,
            returnsByItemAgg,
            returnsByCategoryAgg,
            returnsTimeline,
            returnsByBranch,
            stockLoss,
        ] = await Promise.all([
            // Sales Summary, COGS & Top 5 items
            Sale.aggregate([
                { $match: saleMatch },
                { $facet: {
                    summary: [
                        { $group: {
                            _id: null,
                            totalRevenue:     { $sum: "$totalAmount" },
                            totalCashSales:   { $sum: { $cond: [{ $eq: ["$paymentType", "cash"] }, "$totalAmount", 0] } },
                            totalCreditSales: { $sum: { $cond: [{ $eq: ["$paymentType", "credit"] }, "$totalAmount", 0] } },
                            totalDiscount:    { $sum: "$discount" },
                            saleCount:        { $sum: 1 },
                        }},
                    ],
                    cogs: [
                        { $unwind: "$items" },
                        { $group: {
                            _id: null,
                            totalCOGS:      { $sum: { $multiply: ["$items.quantity", "$items.costPriceAtSale"] } },
                            totalUnitsSold: { $sum: "$items.quantity" },
                        }},
                    ],
                    // Per-item totals; returns are netted and the top 5 picked below.
                    topItems: [
                        { $unwind: "$items" },
                        { $group: {
                            _id: "$items.itemId",
                            quantitySold:     { $sum: "$items.quantity" },
                            revenueGenerated: { $sum: "$items.lineTotal" },
                        }},
                    ],
                }},
            ]),

            // Category breakdown
            Sale.aggregate([
                { $match: saleMatch },
                { $unwind: "$items" },
                { $lookup: {
                    from: "items",
                    localField: "items.itemId",
                    foreignField: "_id",
                    as: "itemDoc",
                }},
                { $unwind: { path: "$itemDoc", preserveNullAndEmptyArrays: true } },
                { $lookup: {
                    from: "categories",
                    localField: "itemDoc.categoryId",
                    foreignField: "_id",
                    as: "catDoc",
                }},
                { $unwind: { path: "$catDoc", preserveNullAndEmptyArrays: true } },
                { $group: {
                    _id: { $ifNull: ["$catDoc.name", "Uncategorized"] },
                    revenue: { $sum: "$items.lineTotal" },
                    units:   { $sum: "$items.quantity" },
                }},
                { $sort: { revenue: -1 } },
            ]),

            // Expenses breakdown by category
            Expense.aggregate([
                { $match: expenseMatch },
                { $group: {
                    _id: "$category",
                    total: { $sum: "$amount" },
                    count: { $sum: 1 },
                }},
                { $sort: { total: -1 } },
            ]),

            // Salaries total
            SalaryPayment.aggregate([
                { $match: salaryMatch },
                { $group: {
                    _id: null,
                    total: { $sum: "$amount" },
                    count: { $sum: 1 },
                }},
            ]),

            // Stock valuation & count
            Stock.aggregate([
                { $match: stockMatch },
                { $lookup: {
                    from: "items",
                    localField: "itemId",
                    foreignField: "_id",
                    as: "itemDoc",
                }},
                { $unwind: { path: "$itemDoc", preserveNullAndEmptyArrays: true } },
                { $group: {
                    _id: null,
                    stockValueAtCost:   { $sum: { $multiply: ["$quantity", { $ifNull: ["$itemDoc.costPrice", 0] }] } },
                    stockValueAtRetail: { $sum: { $multiply: ["$quantity", { $ifNull: ["$itemDoc.sellingPrice", 0] }] } },
                    totalQuantity:      { $sum: "$quantity" },
                    skuCount:           { $sum: 1 },
                    lowStockCount: {
                        $sum: {
                            $cond: [
                                { $lte: ["$quantity", { $ifNull: ["$itemDoc.reorderLevel", 5] }] },
                                1,
                                0
                            ]
                        }
                    },
                }},
            ]),

            // Total outstanding customer debt
            Customer.aggregate([
                { $match: { ...customerMatch, currentBalance: { $gt: 0 } } },
                { $group: {
                    _id: null,
                    totalDebt:   { $sum: "$currentBalance" },
                    debtorCount: { $sum: 1 },
                }},
            ]),

            // Ledger movements during period
            LedgerEntry.aggregate([
                { $match: ledgerMatch },
                { $group: {
                    _id: "$type",
                    totalAmount: { $sum: "$amount" },
                    entryCount:  { $sum: 1 },
                }},
            ]),

            // Sales timeline for charting
            Sale.aggregate([
                { $match: saleMatch },
                { $group: {
                    _id: { $dateToString: { format: groupFormat, date: "$createdAt", timezone: "UTC" } },
                    revenue: { $sum: "$totalAmount" },
                    count:   { $sum: 1 },
                }},
                { $sort: { _id: 1 } },
            ]),

            // Expense timeline for charting
            Expense.aggregate([
                { $match: expenseMatch },
                { $group: {
                    _id: { $dateToString: { format: groupFormat, date: "$date", timezone: "UTC" } },
                    expenses: { $sum: "$amount" },
                }},
                { $sort: { _id: 1 } },
            ]),

            // All branches (for multi-branch comparison in overall mode)
            Branch.find({ organizationId: orgId, isActive: true }).select("name code address").lean(),

            // Branch sales (if overall mode)
            !targetBranchId
                ? Sale.aggregate([
                    { $match: { organizationId: orgId, createdAt: { $gte: start, $lte: end } } },
                    { $facet: {
                        summary: [
                            { $group: {
                                _id: "$branchId",
                                revenue:   { $sum: "$totalAmount" },
                                saleCount: { $sum: 1 },
                            }},
                        ],
                        cogs: [
                            { $unwind: "$items" },
                            { $group: {
                                _id: "$branchId",
                                totalCOGS: { $sum: { $multiply: ["$items.quantity", "$items.costPriceAtSale"] } },
                            }},
                        ],
                    }},
                ])
                : Promise.resolve([]),

            // Branch expenses (if overall mode)
            !targetBranchId
                ? Expense.aggregate([
                    { $match: { organizationId: orgId, date: { $gte: start, $lte: end } } },
                    { $group: { _id: "$branchId", expenses: { $sum: "$amount" } } },
                ])
                : Promise.resolve([]),

            // Branch salaries (if overall mode)
            !targetBranchId
                ? SalaryPayment.aggregate([
                    { $match: { organizationId: orgId, paidOn: { $gte: start, $lte: end } } },
                    { $group: { _id: "$branchId", salaries: { $sum: "$amount" } } },
                ])
                : Promise.resolve([]),

            // ── Returns in the period (netted out of the sales figures) ──
            returnTotals(returnMatch),

            SaleReturn.aggregate([
                { $match: returnMatch },
                { $unwind: "$items" },
                { $group: {
                    _id: "$items.itemId",
                    quantity: { $sum: "$items.quantity" },
                    revenue:  { $sum: "$items.grossAmount" },
                }},
            ]),

            SaleReturn.aggregate([
                { $match: returnMatch },
                { $unwind: "$items" },
                { $lookup: { from: "items", localField: "items.itemId", foreignField: "_id", as: "itemDoc" } },
                { $unwind: { path: "$itemDoc", preserveNullAndEmptyArrays: true } },
                { $lookup: { from: "categories", localField: "itemDoc.categoryId", foreignField: "_id", as: "catDoc" } },
                { $unwind: { path: "$catDoc", preserveNullAndEmptyArrays: true } },
                { $group: {
                    _id: { $ifNull: ["$catDoc.name", "Uncategorized"] },
                    revenue: { $sum: "$items.grossAmount" },
                    units:   { $sum: "$items.quantity" },
                }},
            ]),

            returnsBy(returnMatch, { $dateToString: { format: groupFormat, date: "$createdAt", timezone: "UTC" } }),

            !targetBranchId
                ? returnsBy({ organizationId: orgId, createdAt: { $gte: start, $lte: end } }, "$branchId")
                : Promise.resolve(new Map()),

            // Stock lost / found (one shared rule, see reportCore.stockLossByBranch)
            legacyStockLoss(orgId, targetBranchId, start, end),
        ]);
        const { stockLost, stockFound } = stockLoss.total;

        // 4. Synthesize financial metrics
        const saleSummary = salesAgg[0]?.summary[0] ?? {};
        const saleCOGS    = salesAgg[0]?.cogs[0] ?? {};

        // Top items, net of returned quantities and revenue
        const returnedByItem = new Map(returnsByItemAgg.map((r) => [String(r._id), r]));
        const netItems = (salesAgg[0]?.topItems ?? []).map((t) => {
            const ret = returnedByItem.get(String(t._id)) ?? {};
            return {
                itemId: t._id,
                quantitySold: t.quantitySold - (ret.quantity ?? 0),
                revenueGenerated: r2(t.revenueGenerated - (ret.revenue ?? 0)),
            };
        }).sort((a, b) => b.revenueGenerated - a.revenueGenerated).slice(0, 5);
        const topItemDocs = await Item.find({ _id: { $in: netItems.map((t) => t.itemId) } })
            .select("name sku unit").lean();
        const topItemMap = new Map(topItemDocs.map((d) => [d._id.toString(), d]));
        const topItems = netItems.map((t) => {
            const doc = topItemMap.get(String(t.itemId));
            return {
                _id: t.itemId,
                itemId: t.itemId,
                name: doc?.name ?? "Unknown Item",
                sku:  doc?.sku ?? "—",
                unit: doc?.unit ?? "pcs",
                quantitySold: t.quantitySold,
                revenueGenerated: t.revenueGenerated,
            };
        });

        // Sales figures are net of returns recorded in the period.
        const totalRevenue       = r2((saleSummary.totalRevenue ?? 0) - periodReturns.amount);
        const totalCashSales     = r2((saleSummary.totalCashSales ?? 0) - periodReturns.cashAmount);
        const totalCreditSales   = r2((saleSummary.totalCreditSales ?? 0) - periodReturns.creditAmount);
        const totalDiscount      = r2(saleSummary.totalDiscount ?? 0);
        const saleCount          = saleSummary.saleCount ?? 0;
        const totalUnitsSold     = (saleCOGS.totalUnitsSold ?? 0) - periodReturns.units;
        const totalCOGS          = r2((saleCOGS.totalCOGS ?? 0) - periodReturns.cost);
        const averageTicketSize  = saleCount > 0 ? r2(totalRevenue / saleCount) : 0;

        const grossProfit        = r2(totalRevenue - totalCOGS);
        const grossMarginPct     = totalRevenue > 0 ? r2((grossProfit / totalRevenue) * 100) : 0;

        const totalExpenses      = r2(expensesAgg.reduce((sum, e) => sum + (e.total || 0), 0));
        const totalSalaries      = r2(salariesAgg[0]?.total ?? 0);
        const totalOperatingCost = r2(totalExpenses + totalSalaries);

        const netProfit          = r2(grossProfit - totalOperatingCost - stockLost + stockFound);
        const netMarginPct       = totalRevenue > 0 ? r2((netProfit / totalRevenue) * 100) : 0;

        // Inventory snapshot
        const stockData = stockValuationAgg[0] ?? {};
        const inventory = {
            stockValueAtCost:   r2(stockData.stockValueAtCost ?? 0),
            stockValueAtRetail: r2(stockData.stockValueAtRetail ?? 0),
            potentialProfit:    r2((stockData.stockValueAtRetail ?? 0) - (stockData.stockValueAtCost ?? 0)),
            totalUnits:         stockData.totalQuantity ?? 0,
            skuCount:           stockData.skuCount ?? 0,
            lowStockCount:      stockData.lowStockCount ?? 0,
        };

        // Receivables snapshot
        const ledgerMap = Object.fromEntries(ledgerAgg.map((l) => [l._id, l]));
        const receivables = {
            totalOutstandingDebt:  r2(receivablesAgg[0]?.totalDebt ?? 0),
            debtorCount:           receivablesAgg[0]?.debtorCount ?? 0,
            creditIssuedInPeriod:  r2(ledgerMap["sale"]?.totalAmount ?? 0),
            debtCollectedInPeriod: r2(ledgerMap["payment"]?.totalAmount ?? 0),
            returnsCreditedInPeriod: r2(ledgerMap["return"]?.totalAmount ?? 0),
        };

        // Category breakdown (net of returns)
        const returnedByCategory = new Map(returnsByCategoryAgg.map((r) => [r._id, r]));
        const categoryBreakdown = categorySalesAgg.map((c) => {
            const ret = returnedByCategory.get(c._id) ?? {};
            const revenue = r2(c.revenue - (ret.revenue ?? 0));
            return {
                name: c._id,
                revenue,
                units: c.units - (ret.units ?? 0),
                percentage: totalRevenue > 0 ? r2((revenue / totalRevenue) * 100) : 0,
            };
        }).sort((a, b) => b.revenue - a.revenue);

        // Expense category breakdown
        const expenseBreakdown = expensesAgg.map((e) => ({
            category: e._id || "General",
            amount: r2(e.total),
            count: e.count,
            percentage: totalExpenses > 0 ? r2((e.total / totalExpenses) * 100) : 0,
        }));

        // Timeline merged trend
        const dateKeySet = new Set([
            ...salesTimelineAgg.map((s) => s._id),
            ...expenseTimelineAgg.map((e) => e._id),
            ...returnsTimeline.keys(),
        ]);
        const sortedDateKeys = Array.from(dateKeySet).sort();
        const salesMap = Object.fromEntries(salesTimelineAgg.map((s) => [s._id, s.revenue]));
        const expMap   = Object.fromEntries(expenseTimelineAgg.map((e) => [e._id, e.expenses]));

        const timelineTrend = sortedDateKeys.map((key) => {
            const rev = r2((salesMap[key] ?? 0) - (returnsTimeline.get(key)?.amount ?? 0));
            const exp = r2(expMap[key] ?? 0);
            return {
                date: key,
                revenue: rev,
                expenses: exp,
                netProfit: r2(rev - exp),
            };
        });

        // Branch breakdown (if Overall mode)
        let branchBreakdown = null;
        if (!targetBranchId && branchList.length > 0) {
            const bSumMap  = Object.fromEntries((branchSalesAgg[0]?.summary ?? []).map((s) => [s._id.toString(), s]));
            const bCogsMap = Object.fromEntries((branchSalesAgg[0]?.cogs ?? []).map((c) => [c._id.toString(), c]));
            const bExpMap  = Object.fromEntries(branchExpensesAgg.map((e) => [e._id.toString(), e.expenses]));
            const bSalMap  = Object.fromEntries(branchSalariesAgg.map((s) => [s._id.toString(), s.salaries]));

            branchBreakdown = branchList.map((branch) => {
                const bId   = branch._id.toString();
                const s     = bSumMap[bId] ?? {};
                const c     = bCogsMap[bId] ?? {};
                const bRet  = returnsByBranch.get(bId) ?? emptyReturns();
                const bRev  = r2((s.revenue ?? 0) - bRet.amount);
                const bCogs = r2((c.totalCOGS ?? 0) - bRet.cost);
                const bGross = r2(bRev - bCogs);
                const bExp  = r2(bExpMap[bId] ?? 0);
                const bSal  = r2(bSalMap[bId] ?? 0);
                const bLoss = stockLoss.byBranch.get(bId) ?? { stockLost: 0, stockFound: 0 };
                const bNet  = r2(bGross - bExp - bSal - bLoss.stockLost + bLoss.stockFound);
                return {
                    branchId:        bId,
                    name:            branch.name,
                    code:            branch.code || "—",
                    revenue:         bRev,
                    cogs:            bCogs,
                    grossProfit:     bGross,
                    expenses:        bExp,
                    salaries:        bSal,
                    stockLost:       bLoss.stockLost,
                    stockFound:      bLoss.stockFound,
                    netProfit:       bNet,
                    saleCount:       s.saleCount ?? 0,
                    returns:         bRet.amount,
                    contributionPct: totalRevenue > 0 ? r2((bRev / totalRevenue) * 100) : 0,
                };
            });
        }

        return res.status(200).json({
            success: true,
            message: "Comprehensive executive report generated successfully",
            data: trimReport({
                meta: {
                    interval,
                    periodLabel,
                    startDate: start,
                    endDate: end,
                    generatedAt: new Date(),
                    scope: targetBranchId ? "single_branch" : "overall_business",
                    branch: branchInfo ? { id: branchInfo._id, name: branchInfo.name, code: branchInfo.code } : null,
                },
                financials: {
                    totalRevenue,
                    totalCOGS,
                    grossProfit,
                    grossMarginPct,
                    totalExpenses,
                    totalSalaries,
                    totalOperatingCost,
                    stockLost,
                    stockFound,
                    netProfit,
                    netMarginPct,
                    totalReturns:       periodReturns.amount,
                    salesBeforeReturns: r2(saleSummary.totalRevenue ?? 0),
                },
                sales: {
                    saleCount,
                    totalUnitsSold,
                    averageTicketSize,
                    totalCashSales,
                    totalCreditSales,
                    totalDiscount,
                    returns:        periodReturns,
                    cashSalesPct: totalRevenue > 0 ? r2((totalCashSales / totalRevenue) * 100) : 0,
                    creditSalesPct: totalRevenue > 0 ? r2((totalCreditSales / totalRevenue) * 100) : 0,
                },
                inventory,
                receivables,
                topItems,
                categoryBreakdown,
                expenseBreakdown,
                timelineTrend,
                branchBreakdown,
            }, req.disabledFeatures),
        });
    } catch (err) {
        console.error("getComprehensiveReport error:", err);
        return fail(res, 500, "An unexpected error occurred while generating report");
    }
};
