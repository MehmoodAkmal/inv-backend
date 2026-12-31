import express from "express";
import {
    getProfitLoss,
    getBranchComparison,
    getLowStockAlert,
    getDashboardSummary,
    getComprehensiveReport,
} from "../controller/reportController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";
import joi from "joi";
import { queryDate } from "../utils/controllerHelpers.js";
import {
    getBusinessSummary,
    getBranchPerformance,
    getPeriodProfitLoss,
    getStockReport,
    getProductSales,
    getCustomerDues,
    postMonthClose,
    getClosedMonths,
    getMonthCloseStatus,
    getSupplierDues,
    getHomeBalances,
} from "../controller/periodReportController.js";

// ── Date range validator middleware ────────────────────────────────────────
// Used on the two endpoints that require startDate + endDate.
// The controllers read the text themselves: a plain day and a full time mean
// different things (see dayRange in utils/controllerHelpers.js).
const dateRangeSchema = joi.object({
    startDate: queryDate().required(),
    endDate:   queryDate().min(joi.ref("startDate")).required()
               .messages({ "date.min": "endDate must not be before startDate" }),
}).unknown(true); // pass through other query params (branchId, etc.)

const validateDateRange = (req, res, next) => {
    const { error } = dateRangeSchema.validate(req.query);
    if (error) {
        return res.status(400).json({ success: false, message: error.message });
    }
    next();
};

const reportRouter = express.Router();

// GET /api/v1/reports/profit-loss — staff roles; permission middleware decides access
reportRouter.get(
    "/reports/profit-loss",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("reports", "profitLoss"),
    branchScope,
    validateDateRange,
    getProfitLoss
);

// GET /api/v1/reports/branch-comparison — admin only
reportRouter.get(
    "/reports/branch-comparison",
    authentication,
    authorization("admin"),
    validateDateRange,
    getBranchComparison
);

// GET /api/v1/reports/low-stock — staff roles; permission middleware decides access
reportRouter.get(
    "/reports/low-stock",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("reports", "lowStock"),
    branchScope,
    getLowStockAlert
);

// GET /api/v1/reports/dashboard-summary — admin, manager, cashier
// today.grossProfit and yesterday.grossProfit equal the profit & loss report of
// that day; absent without reports.profitLoss or the profitReports feature.
reportRouter.get(
    "/reports/dashboard-summary",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("reports", "dashboard"),
    branchScope,
    getDashboardSummary
);

// GET /api/v1/reports/comprehensive — admin only
reportRouter.get(
    "/reports/comprehensive",
    authentication,
    authorization("admin"),
    getComprehensiveReport
);

// ════════════════════════════════════════════════════════════════════════════
// Period reports (Phase 4A) — /api/v1/reports/period/...
// ════════════════════════════════════════════════════════════════════════════
//
// TIME. Periods are cut at local midnight in BUSINESS_TIMEZONE (default
// Asia/Karachi), not UTC: a sale at 20:30 UTC on 31 Jan belongs to 1 Feb.
// Financial year starts in FY_START_MONTH (default 7 = July): Q1 Jul–Sep,
// Q2 Oct–Dec, Q3 Jan–Mar, Q4 Apr–Jun; "FY 2026-27" = 1 Jul 2026 – 30 Jun 2027.
// Weeks start Monday. (/reports/comprehensive still cuts days in UTC.)
//
// SHARED QUERY
//   period     day | week | month | quarter | year | custom      (default month)
//   date       YYYY-MM-DD, any day inside the wanted period   (default today, business time)
//   startDate, endDate   YYYY-MM-DD inclusive, custom only, at most 366 days
//   branchId   a branch of the organization, or "all"/empty   (default all)
//              Managers/cashiers always get their own branch (branchId ignored).
//              Malformed or not in the organization → 400.
//   compare    previous | lastYear | none                     (default previous)
//              previous: same-length period right before (previous month /
//              quarter / FY as whole units); lastYear: same period a year
//              earlier (a week → the week 52 weeks earlier; 29 Feb → 28 Feb).
//   Bad dates, unknown period, custom over 366 days → 400.
//
// SHARED RESPONSE
//   { success, message,
//     period:    { type, key, label, start, end, startDate, endDate, timeZone },
//     compareTo: { …same… } | null,
//     branchId:  string | null,                         // null = all branches
//     source, closedMonths, compareSource,              // summary, P&L, branch performance only:
//                                                       //   "live" | "closed" | "mixed"
//     data:    { … },
//     compare: { …same shape as data… } | null }
//   start = first instant of the period, end = first instant AFTER it
//   (exclusive), both UTC. startDate/endDate are local days (inclusive).
//   key: 2026-12-05 | 2026-W49 | 2026-12 | FY2026-27-Q2 | FY2026-27 | 2026-01-15_2026-03-31
//
// HOW FIGURES ARE COUNTED
//   - Sales are net of returns (a return counts in the period and branch
//     where it was recorded).
//   - Cost of goods = Σ qty × costPriceAtSale (FIFO lot cost) − cost of returns.
//   - Expenses by Expense.date. Salaries by the month they belong to
//     (SalaryPayment.month, any status); a period covering part of a month
//     gets that share by days (e.g. a week).
//   - cashCollected = cash sales (before returns) + customer payments
//     (including amounts paid up front on credit sales) − cash refunds.
//   - moneyOwedNow = Σ positive customer balances today (snapshot; the same
//     value appears in `compare`).
//   - CLOSED MONTHS: whole calendar months inside the period that have been
//     closed (POST /reports/month-close) are read from the stored snapshots;
//     quarters/years are the sum of the stored months. source "closed" = only
//     closed months, "mixed" = partly. LATER CORRECTIONS DATED INSIDE A CLOSED
//     MONTH (a backdated expense, a late salary) DO NOT CHANGE THAT MONTH; they
//     only show in live ranges that are not whole closed months (a day, a week,
//     a custom range starting mid-month).
//   - Money rounded to 2 decimals.
//
const periodReport = (permission, handler) => [
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission(...permission),
    branchScope,
    handler,
];

// GET /reports/period/business-summary — permission reports.dashboard
// data: {
//   netSales, salesBeforeReturns, saleCount, averageSale, unitsSold,
//   cashSales, creditSales, discount,          (cash/credit net of returns of each kind)
//   costOfGoods, grossProfit, grossMarginPct, expenses, salaries, netProfit, netMarginPct,
//   cashCollected, cashCollectedDetail { cashSales, customerPayments, cashRefunds },
//   returns { count, amount, cost, units }, moneyOwedNow,
//   seriesUnit "day"|"month",                  (day for day/week/month and custom ≤ 62 days)
//   series [{ date, netSales, costOfGoods, grossProfit, saleCount }],   (every bucket, zero-filled)
//   bestBranch, worstBranch { branchId, branchName, netSales, netProfit } | null  (all-branch view, by net profit)
//   owedToSuppliers   Σ positive supplier balances now, whole organization whatever the branch
//                     (snapshot; same in `compare`). Owner / reports.profitLoss only.
// }
reportRouter.get("/reports/period/business-summary", ...periodReport(["reports", "dashboard"], getBusinessSummary));

// GET /reports/period/branch-performance — OWNER ONLY; branchId ignored
// data: {
//   branches: [{ branchId, branchName, isActive, …business-summary figures
//               (no series/best/worst)…, moneyOwedNow (customers of the branch),
//               shareOfSalesPct, growth { netSalesPct, grossProfitPct, netProfitPct } | null }],
//             sorted by netProfit desc; every active branch + inactive ones with figures;
//             growth % is null when the compare value is 0; null inside `compare`
//   total: { …summary figures…, moneyOwedNow }
// }
reportRouter.get(
    "/reports/period/branch-performance",
    authentication,
    authorization("admin"),
    branchScope,
    getBranchPerformance
);

// GET /reports/period/profit-loss — permission reports.profitLoss
// data: {
//   total:    { revenue (before returns), returns, netSales, costOfGoods, grossProfit, grossMarginPct,
//               expensesByCategory [{ category, amount }], expenses, salaries, netProfit, netMarginPct },
//   branches: [{ branchId, branchName, …same… }]   (sorted by netProfit; one row in a branch view)
// }
reportRouter.get("/reports/period/profit-loss", ...periodReport(["reports", "profitLoss"], getPeriodProfitLoss));

// GET /reports/period/stock — permission reports.lowStock (not stock.view:
// this shows cost values, and cashiers have stock.view by default)
// Without cost rights (stock.addPurchase or reports.profitLoss) every
// stockValue, value, valueAdded and valueRemoved is absent, and slowMovers are
// sorted by quantity.
// data: {
//   onHand: {                     SNAPSHOT OF NOW, not of the period
//     stockValue, units,          value = Σ remainingQuantity × costPrice over active lots;
//                                 stock without lots is valued at the item's cost price
//     inTransit { transfers, units, value },   (sent, not received; to this branch in a branch view)
//     branches [{ branchId, branchName, stockValue, units, itemsInStock,
//                 lowStockCount, outOfStockCount, slowMoverCount }],
//     lowStock   [{ itemId, itemName, sku, unit, branchId, branchName, quantity, reorderLevel }]  0 < qty ≤ reorderLevel
//     outOfStock [ …same… ]                                     qty = 0 (item was stocked there before)
//     slowMovers [{ …same…, stockValue, lastSoldAt }]            qty > 0, no sale in that branch for 60 days
//   },                            (inactive items count in value, not in the lists)
//   slowMoverDays: 60,
//   movements: {                  IN THE PERIOD
//     total: { purchased { units, value }, purchaseUndone { units, value } (stock in taken back), sold { units }, transferredIn { units },
//              transferredOut { units }, transferCancelledBack { units }, returnedByCustomers { units }, repackedOut { units }, repackedIn { units },
//              adjusted { added, removed, net, valueAdded, valueRemoved,
//                         byReason [{ reason, added, removed, valueAdded, valueRemoved }] } },
//              (adjustments = applied ones, by appliedAt)
//     branches: [{ branchId, branchName, …same… }]
//   }
// }
// compare: { movements } only (past stock on hand is not kept).
reportRouter.get("/reports/period/stock", ...periodReport(["reports", "lowStock"], getStockReport));

// GET /reports/period/product-sales — permission reports.dashboard
// Extra query: categoryId (must belong to the organization, else 400).
// data: {
//   totals: { productCount, unitsSold, netSales, costOfGoods, grossProfit, marginPct },
//   products: [{ itemId, itemName, sku, unit, categoryId, categoryName, unitsSold, netSales,
//                costOfGoods, grossProfit, marginPct, returnedUnits, returnsAmount }]  (by grossProfit desc),
//   topByProfit, bottomByProfit, topByUnits, bottomByUnits   (10 each, among products sold/returned in the period),
//   byCategory: [{ categoryId, categoryName, productCount, unitsSold, netSales, costOfGoods, grossProfit, marginPct }]
// }
// A sale's discount is shared over its lines by value, so product net sales
// add up to the business net sales.
reportRouter.get("/reports/period/product-sales", ...periodReport(["reports", "dashboard"], getProductSales));

// GET /reports/period/customer-dues — permission payments.viewLedger
// PERIOD PARAMS ARE IGNORED (ageing is as of today); only branchId (the
// customer's branch) applies. period, compareTo and compare are null.
// data: {
//   asOf "YYYY-MM-DD", customerCount, totalOwed,
//   totals { days0to30, days31to60, days61to90, over90 },
//   customers [{ customerId, name, phone, branchId, branchName, isActive, balance,
//                days0to30, days31to60, days61to90, over90, oldestUnpaidDate, oldestUnpaidDays }]
//             (balance > 0, deactivated customers included; sorted by balance desc)
// }
// Payments and returns are applied to the oldest debt first; the opening
// balance is the oldest debt, dated when the customer was created.
reportRouter.get("/reports/period/customer-dues", ...periodReport(["payments", "viewLedger"], getCustomerDues));

// GET /reports/period/supplier-dues — owner, or permission suppliers.view
// PERIOD AND BRANCH PARAMS ARE IGNORED (suppliers belong to the organization;
// balances are as of now). period, compareTo, branchId and compare are null.
// data: {
//   asOf "YYYY-MM-DD", supplierCount (balance > 0), totalOwed (Σ positive balances),
//   totalAdvance (Σ advances paid, as a positive number),
//   suppliers [{ supplierId, name, phone, isActive, balance, lastPurchaseAt, lastPaymentAt }]
//             (balance ≠ 0, deactivated included; sorted by balance desc, advances last)
// }
reportRouter.get("/reports/period/supplier-dues", ...periodReport(["suppliers", "view"], getSupplierDues));

// GET /reports/home-balances?branchId= — permission reports.dashboard
// Balances of now for Home. Period params are ignored; no period, compareTo or compare.
// data: {
//   branchId: string | null,
//   toReceive:  { amount, customers },          customer-dues totalOwed; needs payments.viewLedger
//   toPay:      { amount, allBranches: true },  supplier-dues totalOwed, never per branch; needs suppliers.view
//   stockValue: { amount }                      stock report onHand.stockValue; needs reports.lowStock and cost rights
// }
// A part the viewer may not see (or whose feature is off) is absent.
reportRouter.get("/reports/home-balances", ...periodReport(["reports", "dashboard"], getHomeBalances));

// ── Month close (owner only) ───────────────────────────────────────────────
// POST /reports/month-close  body { year, month }
//   Allowed only when (1) the month has fully ended in business time, (2) it
//   is not closed yet (else 409), (3) the previous month is closed OR it is
//   the organization's first month with any sale. Otherwise 400 + reason.
//   Stores, in one transaction, a snapshot per active branch (plus inactive
//   branches with figures that month) and one organization total. Snapshots
//   can't be changed or deleted.
//   201 data: { year, month, key, label, closedAt, branchCount, summary, profitLoss }
// GET /reports/month-close
//   data: [{ year, month, key, label, closedAt, closedBy { id, name }, netSales, grossProfit, netProfit }]
//   newest first
// GET /reports/month-close/status
//   data: { lastClosed { key, label, closedAt } | null, firstSaleMonth "YYYY-MM" | null,
//           nextToClose { year, month, key, label, canClose, reason, endsAt } | null (no sales yet),
//           timeZone, today }
reportRouter.post("/reports/month-close", authentication, authorization("admin"), branchScope, postMonthClose);
reportRouter.get("/reports/month-close", authentication, authorization("admin"), branchScope, getClosedMonths);
reportRouter.get("/reports/month-close/status", authentication, authorization("admin"), branchScope, getMonthCloseStatus);

export default reportRouter;
