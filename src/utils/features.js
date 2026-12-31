/**
 * Per-client features (plans/staff-access-and-features.md). The organization
 * stores `enabledFeatures`: absent = everything, [] = core only. Everything
 * here works with the DISABLED list, so a feature added later is never hidden
 * from a full-access client by mistake.
 *
 * Features only control access. Accounting (ledger hooks, day locks, automatic
 * records) behaves the same whatever is ticked.
 */
import { AppError } from "./transaction.js";
import { PERMISSION_CATALOG } from "./permissionDefaults.js";

export const FEATURES = Object.freeze({
    udhaar:        { label: "Customers and udhaar", requires: [] },
    suppliers:     { label: "Suppliers", requires: [] },
    discounts:     { label: "Discounts", requires: [] },
    returns:       { label: "Sales returns", requires: [] },
    expenses:      { label: "Expenses", requires: [] },
    salaries:      { label: "Salaries and employees", requires: [] },
    transfers:     { label: "Stock transfers", requires: [] },
    adjustments:   { label: "Stock corrections", requires: [] },
    stockCounts:   { label: "Stock counts", requires: [] },
    dayClose:      { label: "Day close", requires: [] },
    reports:       { label: "Business reports", requires: [] },
    profitReports: { label: "Profit, loss and month close", requires: [] },
    moneyAccounts: { label: "Bank and wallet accounts", requires: [] },
    accounting:    { label: "Accounting", requires: ["moneyAccounts"] },
});

export const FEATURE_KEYS = Object.freeze(Object.keys(FEATURES));

/** Permission module → feature. `reports.profitLoss` is handled by isHidden. */
export const MODULE_FEATURE = Object.freeze({
    customers: "udhaar",
    payments: "udhaar",
    suppliers: "suppliers",
    returns: "returns",
    expenses: "expenses",
    salary: "salaries",
    transfers: "transfers",
    adjustments: "adjustments",
    stockCounts: "stockCounts",
    dayClose: "dayClose",
});

/** Rules on the route pattern as declared (`req.route.path`, no /api/v1). */
export const ROUTE_FEATURE = Object.freeze([
    [/^\/(customers|write-offs|payments)(\/|$)/, "udhaar"],
    [/^\/reports\/period\/customer-dues$/, "udhaar"],
    [/^\/suppliers(\/|$)/, "suppliers"],
    [/^\/reports\/period\/supplier-dues$/, "suppliers"],
    [/^\/sales\/:id\/returns$/, "returns"],
    [/^\/expenses(\/|$)/, "expenses"],
    [/^\/(employees|salary|salary-payments)(\/|$)/, "salaries"],
    [/^\/transfers(\/|$)/, "transfers"],
    [/^\/stock\/adjustments(\/|$)/, "adjustments"],
    [/^\/stock-counts(\/|$)/, "stockCounts"],
    [/^\/day-close(\/|$)/, "dayClose"],
    [/^\/reports\/period\/(business-summary|branch-performance|stock|product-sales)$/, "reports"],
    [/^\/reports\/comprehensive$/, "reports"],
    [/^\/reports\/(period\/)?profit-loss$/, "profitReports"],
    [/^\/reports\/month-close(\/|$)/, "profitReports"],
    [/^\/money-accounts(\/|$)/, "moneyAccounts"],
    [/^\/ledger(\/|$)/, "accounting"],
]);

/**
 * Routes no feature can turn off. Every route must be here or match
 * ROUTE_FEATURE (test/features.test.js), so a new route has to be classified.
 */
export const CORE_ROUTES = Object.freeze(new Set([
    "POST /login", "POST /signup",
    "GET /account/profile", "PUT /account/profile", "PUT /account/change-password",
    "GET /account/subscription", "PUT /account/organization",
    "GET /account/setup-status", "PUT /account/setup-status/skip",
    "POST /branches", "GET /branches", "GET /branches/directory",
    "GET /branches/:id", "PUT /branches/:id", "DELETE /branches/:id",
    "GET /branches/:id/close-check", "POST /branches/:id/reopen",
    "POST /staff", "GET /staff", "PUT /staff/:id", "DELETE /staff/:id",
    "POST /staff/:id/reset-password",
    "GET /permissions/me", "GET /permissions/roles/:role", "PUT /permissions/roles/:role",
    "GET /permissions/users/:userId", "PUT /permissions/users/:userId", "DELETE /permissions/users/:userId",
    "POST /categories", "POST /categories/bulk", "GET /categories",
    "PUT /categories/:id", "DELETE /categories/:id",
    "GET /items/generate-sku", "POST /items", "GET /items", "PUT /items/:id", "DELETE /items/:id",
    "GET /items/:id/repack-check", "POST /items/:id/repack",
    "GET /rates", "PUT /rates", "GET /rates/history",
    "POST /stock/add", "GET /stock", "GET /stock/batches", "GET /stock/movements",
    "GET /stock/batches/:batchId/reverse-check", "POST /stock/batches/:batchId/reverse",
    // A shop without Suppliers still buys stock
    "POST /purchases", "GET /purchases", "GET /purchases/:id",
    "GET /purchases/:id/reverse-check", "POST /purchases/:id/reverse",
    "POST /sales", "GET /sales", "GET /sales/review", "POST /sales/:id/review", "GET /sales/:id",
    "GET /pos/catalog",
    // Home and the Branches page use these; hidden numbers are trimmed from them
    "GET /reports/dashboard-summary", "GET /reports/home-balances",
    "GET /reports/low-stock", "GET /reports/branch-comparison",
    // Super admin
    "GET /organizations",
    "GET /admin/stats", "GET /admin/organizations", "POST /admin/organizations",
    "GET /admin/organizations/:id", "PATCH /admin/organizations/:id/toggle-status",
    "PATCH /admin/organizations/:id/plan", "PUT /admin/organizations/:id/features",
    "POST /admin/organizations/:id/renew", "POST /admin/organizations/:id/reset-owner-password",
    "GET /admin/signup-trend", "GET /admin/active-organizations", "GET /admin/users",
]));

/** The feature a route pattern (string, or an array of aliases) belongs to; null = none. */
export function routeFeature(routePath) {
    for (const path of [].concat(routePath ?? [])) {
        const rule = ROUTE_FEATURE.find(([pattern]) => pattern.test(path));
        if (rule) return rule[1];
    }
    return null;
}

/** Feature keys the organization does not have. `org` may be null. */
export function disabledFeatures(org) {
    const enabled = org?.enabledFeatures;
    if (!Array.isArray(enabled)) return [];
    return FEATURE_KEYS.filter((key) => !enabled.includes(key));
}

/** What the API returns for an organization: null = everything. */
export const enabledFeaturesOf = (org) =>
    (Array.isArray(org?.enabledFeatures) ? [...org.enabledFeatures] : null);

/**
 * What to store for a super admin's choice: null = remove the field (all
 * features, including future ones). Keys must already be known ones.
 */
export function featuresToStore(features) {
    if (!Array.isArray(features)) return null;
    const chosen = FEATURE_KEYS.filter((key) => features.includes(key));
    for (const key of chosen) {
        const missing = FEATURES[key].requires.find((need) => !chosen.includes(need));
        if (missing) {
            throw new AppError(400, `${FEATURES[key].label} needs ${FEATURES[missing].label}`,
                { code: "BUSINESS_RULE", field: "features" });
        }
    }
    return chosen.length === FEATURE_KEYS.length ? null : chosen;
}

export const FEATURE_NOT_AVAILABLE = "FEATURE_NOT_AVAILABLE";

export const featureMessage = (key) =>
    `${FEATURES[key].label} is not part of your plan. Please contact the Smart Counter POS team.`;

/** Throw 403 when a request body uses a feature the client does not have. */
export function assertFeature(disabled, key, field) {
    if (disabled?.includes(key)) {
        throw new AppError(403, featureMessage(key), { code: FEATURE_NOT_AVAILABLE, field });
    }
}

// ── Permissions of hidden features ─────────────────────────────────────────

const isHidden = (disabled, module, action) =>
    disabled.includes(MODULE_FEATURE[module])
    || (module === "reports" && action === "profitLoss" && disabled.includes("profitReports"));

/** A copy of `{ module: { action: value } }` keeping only the entries `keep` accepts. */
const pick = (permissions, keep) => {
    const out = {};
    for (const [module, actions] of Object.entries(permissions ?? {})) {
        for (const [action, value] of Object.entries(actions ?? {})) {
            if (keep(module, action)) (out[module] ??= {})[action] = value;
        }
    }
    return out;
};

export const visiblePermissions = (permissions, disabled = []) =>
    pick(permissions, (module, action) => !isHidden(disabled, module, action));

/** `incoming` for the visible keys, `stored` for the hidden ones, so turning a feature back on restores them. */
export function keepHiddenPermissions(incoming, stored, disabled = []) {
    const out = visiblePermissions(incoming, disabled);
    const hidden = pick(stored, (module, action) => isHidden(disabled, module, action));
    for (const [module, actions] of Object.entries(hidden)) out[module] = { ...out[module], ...actions };
    return out;
}

export function visibleCatalog(disabled = []) {
    const out = {};
    for (const [module, actions] of Object.entries(PERMISSION_CATALOG)) {
        const shown = actions.filter((action) => !isHidden(disabled, module, action));
        if (shown.length) out[module] = shown;
    }
    return out;
}

// ── Numbers of hidden features inside reports ──────────────────────────────

/** Report keys that carry a hidden feature's numbers, wherever they appear. */
const HIDDEN_REPORT_KEYS = Object.freeze({
    profitReports: [
        "grossProfit", "grossMarginPct", "netProfit", "netMarginPct", "marginPct",
        "grossProfitPct", "netProfitPct", "potentialProfit",
        // Branches and products ranked by profit
        "bestBranch", "worstBranch", "topByProfit", "bottomByProfit",
    ],
    udhaar: ["moneyOwedNow", "totalOutstandingCredit", "receivables"],
    suppliers: ["owedToSuppliers"],
});

/** `value` without those keys, at any depth, for every role. */
export function trimReport(value, disabled = []) {
    const hidden = new Set(disabled.flatMap((key) => HIDDEN_REPORT_KEYS[key] ?? []));
    if (hidden.size === 0) return value;
    const walk = (v) => {
        if (Array.isArray(v)) return v.map(walk);
        // Plain objects only: dates and ids pass through untouched
        if (v === null || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return v;
        return Object.fromEntries(Object.entries(v).filter(([k]) => !hidden.has(k)).map(([k, x]) => [k, walk(x)]));
    };
    return walk(value);
}
