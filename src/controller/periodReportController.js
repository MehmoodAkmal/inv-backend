import joi from "joi";
import Branch from "../Schemas/branch.js";
import Category from "../Schemas/category.js";
import { AppError, sendError } from "../utils/transaction.js";
import { objectId } from "../utils/controllerHelpers.js";
import { trimReport } from "../utils/features.js";
import { canSeeCost, canSeeProfit } from "../utils/costVisibility.js";
import {
    PERIOD_TYPES, PeriodError, resolvePeriod, previousPeriod, sameLastYear, periodJSON, todayLocal,
} from "../utils/period.js";
import { moneyOwedByBranch, r2, toId } from "../services/reportCore.js";
import { owedToSuppliers } from "../services/supplierService.js";
import * as reports from "../services/periodReportService.js";
import * as monthClose from "../services/monthCloseService.js";

/**
 * Thin controllers for /api/v1/reports/period/... and /reports/month-close.
 * Query and response are documented above each route in routes/reportRoutes.js.
 */

const dateString = () => joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/)
    .messages({ "string.pattern.base": "{#label} must be a date in YYYY-MM-DD format" });

const periodQuerySchema = joi.object({
    period:     joi.string().valid(...PERIOD_TYPES).default("month"),
    date:       dateString(),
    startDate:  dateString(),
    endDate:    dateString(),
    branchId:   joi.alternatives(
        objectId().messages({ "string.hex": "Choose a valid branch", "string.length": "Choose a valid branch" }),
        joi.string().valid("", "all"),
    ).messages({ "alternatives.match": "Choose a valid branch" }),
    compare:    joi.string().valid("previous", "lastYear", "none").default("previous"),
    categoryId: objectId().messages({ "string.hex": "Choose a valid category", "string.length": "Choose a valid category" }),
}).unknown(true);

/**
 * Validate the shared query and work out the branch and periods.
 * Managers and cashiers always get their own branch (whatever they ask for).
 * An owner's branchId must belong to the organization → otherwise 400.
 */
async function readQuery(req) {
    const { error, value } = periodQuerySchema.validate(req.query);
    if (error) throw new AppError(400, error.message);

    const orgId = toId(req.user.organizationId);
    let branchId = null;
    if (req.user.role !== "admin") {
        if (!req.allowedBranchId) throw new AppError(400, "No branch assigned to your account");
        branchId = toId(req.allowedBranchId);
    } else if (value.branchId && value.branchId !== "all") {
        const exists = await Branch.exists({ _id: value.branchId, organizationId: orgId });
        if (!exists) throw new AppError(400, "Branch not found in your organization");
        branchId = toId(value.branchId);
    }

    const period = resolvePeriod(value);
    let compareTo = null;
    if (value.compare === "previous") compareTo = previousPeriod(period);
    else if (value.compare === "lastYear") compareTo = sameLastYear(period);

    return { orgId, branchId, period, compareTo, value };
}

/** Every period report goes out through here, so hidden features' numbers never do. */
function respond(res, message, q, result) {
    const disabled = res.req.disabledFeatures;
    return res.status(200).json({
        success: true,
        message,
        period: periodJSON(q.period),
        compareTo: periodJSON(q.compareTo),
        branchId: q.branchId ? String(q.branchId) : null,
        ...(result.source !== undefined ? {
            source: result.source,
            closedMonths: result.closedMonths,
            compareSource: result.compareSource,
        } : {}),
        data: trimReport(result.data, disabled),
        compare: trimReport(result.compare ?? null, disabled),
    });
}

/**
 * Cost and profit are for people allowed to see profit (owner, or
 * reports.profitLoss). Others — cashiers by default — only see sales figures:
 * these keys are removed wherever they appear in the data.
 */
const PROFIT_KEYS = new Set([
    "costOfGoods", "grossProfit", "grossMarginPct", "netProfit", "netMarginPct",
    "expenses", "salaries", "stockLost", "stockFound", "marginPct", "cost", "bestBranch", "worstBranch",
    "topByProfit", "bottomByProfit", "owedToSuppliers",
]);

export { canSeeProfit };

/** `value` without `keys`, at any depth. */
function withoutKeys(value, keys) {
    if (Array.isArray(value)) return value.map((v) => withoutKeys(v, keys));
    if (value && typeof value === "object" && !(value instanceof Date)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (!keys.has(k)) out[k] = withoutKeys(v, keys);
        }
        return out;
    }
    return value;
}

export const withoutProfit = (value) => withoutKeys(value, PROFIT_KEYS);

/** Stock report figures that give away the purchase cost (value / units = cost). */
const STOCK_VALUE_KEYS = new Set(["stockValue", "value", "valueAdded", "valueRemoved"]);

const forViewer = (req, result) => (canSeeProfit(req)
    ? result
    : { ...result, data: withoutProfit(result.data), compare: result.compare ? withoutProfit(result.compare) : result.compare });

const handle = (label, fn) => async (req, res) => {
    try {
        return await fn(req, res);
    } catch (err) {
        if (err instanceof PeriodError) return res.status(400).json({ success: false, message: err.message });
        return sendError(res, err, label);
    }
};

export const getBusinessSummary = handle("getBusinessSummary", async (req, res) => {
    const q = await readQuery(req);
    const result = await reports.businessSummary(q);
    return respond(res, "Business summary generated", q, forViewer(req, result));
});

export const getBranchPerformance = handle("getBranchPerformance", async (req, res) => {
    const q = await readQuery(req);
    q.branchId = null; // always every branch
    const result = await reports.branchPerformance(q);
    // Rows come ranked by profit; without profit reports rank them by sales
    if (req.disabledFeatures?.includes("profitReports")) {
        for (const side of [result.data, result.compare]) side?.branches.sort((a, b) => b.netSales - a.netSales);
    }
    return respond(res, "Branch performance generated", q, result);
});

export const getPeriodProfitLoss = handle("getPeriodProfitLoss", async (req, res) => {
    const q = await readQuery(req);
    const result = await reports.profitLoss(q);
    return respond(res, "Profit & loss generated", q, result);
});

export const getStockReport = handle("getStockReport", async (req, res) => {
    const q = await readQuery(req);
    const result = await reports.stockReport(q);
    if (!(await canSeeCost(req))) {
        // Slow movers come ranked by value; without it, rank them by quantity
        result.data.onHand.slowMovers.sort((a, b) => b.quantity - a.quantity);
        for (const side of ["data", "compare"]) result[side] = withoutKeys(result[side], STOCK_VALUE_KEYS);
    }
    return respond(res, "Stock report generated", q, result);
});

export const getProductSales = handle("getProductSales", async (req, res) => {
    const q = await readQuery(req);
    let categoryId = null;
    if (q.value.categoryId) {
        const exists = await Category.exists({ _id: q.value.categoryId, organizationId: q.orgId });
        if (!exists) throw new AppError(400, "Category not found in your organization");
        categoryId = toId(q.value.categoryId);
    }
    const result = await reports.productSales({ ...q, categoryId });
    return respond(res, "Product sales generated", q, forViewer(req, result));
});

// Period params are ignored here (ageing is always "as of now"); only
// branchId applies. period/compareTo are returned as null.
export const getCustomerDues = handle("getCustomerDues", async (req, res) => {
    const q = await readQuery(req);
    const result = await reports.customerDues(q);
    return respond(res, "Customer dues generated", { ...q, period: null, compareTo: null }, result);
});

// What the business owes suppliers (owner, or suppliers.view). Organization
// wide: period and branchId are ignored; period/compareTo/branchId are null.
export const getSupplierDues = handle("getSupplierDues", async (req, res) => {
    const orgId = toId(req.user.organizationId);
    const result = await reports.supplierDues({ orgId });
    return respond(res, "Supplier dues generated", { period: null, compareTo: null, branchId: null }, result);
});

// Home "To receive and to pay": each part has the right, the feature and the
// figure of its report page. A part the viewer may not see is not read at all.
export const getHomeBalances = handle("getHomeBalances", async (req, res) => {
    const { orgId, branchId } = await readQuery(req);
    const may = (feature, module, action) => !req.disabledFeatures?.includes(feature)
        && (req.user.role === "admin" || Boolean(req.permissions?.[module]?.[action]));

    const [owed, toPay, stockValue] = await Promise.all([
        may("udhaar", "payments", "viewLedger") ? moneyOwedByBranch(orgId, branchId) : null,
        may("suppliers", "suppliers", "view") ? owedToSuppliers(orgId) : null,
        may("reports", "reports", "lowStock") && await canSeeCost(req) ? reports.stockValueNow(orgId, branchId) : null,
    ]);
    const sum = (field) => [...owed.values()].reduce((s, b) => s + b[field], 0);
    return res.status(200).json({
        success: true,
        message: "Home balances fetched",
        data: {
            branchId: branchId ? String(branchId) : null,
            ...(owed ? { toReceive: { amount: r2(sum("amount")), customers: sum("customers") } } : {}),
            // Suppliers have no branch: always the whole business
            ...(toPay !== null ? { toPay: { amount: toPay, allBranches: true } } : {}),
            ...(stockValue !== null ? { stockValue: { amount: stockValue } } : {}),
        },
    });
});

// ── Month close (owner only) ───────────────────────────────────────────────

const closeSchema = joi.object({
    year:  joi.number().integer().min(2000).max(2100).required(),
    month: joi.number().integer().min(1).max(12).required(),
});

export const postMonthClose = handle("postMonthClose", async (req, res) => {
    const { error, value } = closeSchema.validate(req.body ?? {});
    if (error) throw new AppError(400, error.message);
    const result = await monthClose.closeMonth({
        orgId: toId(req.user.organizationId),
        userId: toId(req.user.id),
        year: value.year,
        month: value.month,
    });
    return res.status(201).json({ success: true, message: `${result.label} closed`, data: result });
});

export const getClosedMonths = handle("getClosedMonths", async (req, res) => {
    const data = await monthClose.listClosedMonths(toId(req.user.organizationId));
    return res.status(200).json({ success: true, message: "Closed months fetched", data });
});

export const getMonthCloseStatus = handle("getMonthCloseStatus", async (req, res) => {
    const data = await monthClose.monthCloseStatus(toId(req.user.organizationId));
    return res.status(200).json({ success: true, message: "Month close status fetched", data: { ...data, today: todayLocal() } });
});
