// Per-client features: what the super admin unticks is refused by the server
// (403 FEATURE_NOT_AVAILABLE), an absent field changes nothing, a sale that
// already happened offline is still recorded, and accounting is unaffected.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg, createItem, stockIn, cashSale, staffUser, addBranch } from "./helpers.js";
import { CORE_ROUTES, FEATURE_KEYS, MODULE_FEATURE, FEATURES, routeFeature, disabledFeatures } from "../src/utils/features.js";
import { authentication } from "../src/middleware/authentication.js";
import { startLedger } from "../src/services/ledger/startLedger.js";

const M = (name) => mongoose.model(name);
const FAKE_ID = "0123456789abcdef01234567";
let app;
let superToken;

before(async () => {
    app = await startApp();
    const superAdmin = await M("User").findOne({ role: "superAdmin" });
    superToken = jwt.sign(
        { id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 },
        process.env.ACCESS_SECRET, { expiresIn: "1h" }
    );
});
after(async () => { await stopApp(); });

const asSuper = (method, path, body) => request(app)[method](`/api/v1${path}`)
    .set("Authorization", `Bearer ${superToken}`).send(body);
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const setFeatures = async (ctx, features) => ok(await asSuper("put", `/admin/organizations/${ctx.org._id}/features`, { features }));
/** Everything except `off`. */
const without = (...off) => FEATURE_KEYS.filter((k) => !off.includes(k));
const refused = (res, field) => {
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, "FEATURE_NOT_AVAILABLE");
    assert.ok(res.body.message);
    if (field) assert.ok(res.body.errors[field], JSON.stringify(res.body));
};
let n = 0;
const key = () => ({ "Idempotency-Key": `ft-${Date.now()}-${++n}` });

async function allRoutes() {
    const { default: prepareRoutes } = await import("../src/api/api.js");
    const routers = [];
    prepareRoutes({ use: (_prefix, router) => routers.push(router) });
    return routers.flatMap((router) => router.stack.filter((layer) => layer.route).flatMap(({ route }) =>
        Object.keys(route.methods).flatMap((method) => [].concat(route.path).map((path) => ({
            method, path, guarded: route.stack.some((l) => l.handle === authentication),
        })))));
}

/** A shop with one of everything the body gates need. */
async function shop() {
    const ctx = await seedOrg();
    const item = await createItem(ctx);
    await stockIn(ctx, item._id, 50, 100);
    const branchId = String(ctx.branch._id);
    const customer = ok(await ctx.api.post("/customers", { name: "Ali Khan", phone: "03001234567", branchId }), 201);
    const supplier = ok(await ctx.api.post("/suppliers", { name: "Wholesale" }), 201);
    const bank = ok(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }), 201);
    return { ctx, item, branchId, customer, supplier, bank };
}
const creditSale = ({ ctx, item, customer }) => ({
    ...cashSale(ctx, item._id, 2), paymentType: "credit", customerId: customer._id, discount: 10, amountPaid: 100,
});

describe("feature rules", () => {
    test("every route is either core or belongs to a feature", async () => {
        const routes = await allRoutes();
        assert.ok(routes.length > 100);
        const seen = new Set();
        for (const { method, path, guarded } of routes) {
            const name = `${method.toUpperCase()} ${path}`;
            seen.add(name);
            const feature = routeFeature(path);
            assert.ok(CORE_ROUTES.has(name) !== Boolean(feature), `${name} must be in CORE_ROUTES or match ROUTE_FEATURE (not both)`);
            // The gate lives in authentication
            if (feature) assert.ok(guarded, `${name} has no authentication`);
        }
        for (const name of CORE_ROUTES) assert.ok(seen.has(name), `${name} is in CORE_ROUTES but no router has it`);
    });

    test("module and requirement keys are known features", () => {
        for (const feature of Object.values(MODULE_FEATURE)) assert.ok(FEATURE_KEYS.includes(feature));
        for (const { requires } of Object.values(FEATURES)) for (const k of requires) assert.ok(FEATURE_KEYS.includes(k));
        assert.equal(FEATURE_KEYS.length, 14);
        assert.deepEqual(disabledFeatures(null), []);
        assert.deepEqual(disabledFeatures({}), []);
        assert.deepEqual(disabledFeatures({ enabledFeatures: [] }), [...FEATURE_KEYS]);
    });
});

describe("route gate", () => {
    test("an absent field allows everything", async () => {
        const { ctx } = await shop();
        for (const path of ["/customers", "/suppliers", "/expenses", "/transfers", "/day-close/pending", "/ledger/status", `/money-accounts?branchId=${ctx.branch._id}`]) {
            ok(await ctx.api.get(path));
        }
        assert.equal((await M("Organization").collection.findOne({ _id: ctx.org._id })).enabledFeatures, undefined);
    });

    test("core only: every feature route is 403 for the owner and staff", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        await setFeatures(ctx, []);

        for (const { method, path } of await allRoutes()) {
            if (!routeFeature(path)) continue;
            const url = path.replace(/:\w+/g, FAKE_ID);
            for (const api of [ctx.api, manager.api, cashier.api]) {
                const res = await api[method](url, {});
                assert.equal(res.status, 403, `${method} ${path}`);
                // Owner-only routes answer staff with the same feature refusal
                assert.equal(res.body.code, "FEATURE_NOT_AVAILABLE", `${method} ${path}`);
            }
        }
        for (const path of ["/sales", "/stock", "/categories", "/items", "/branches", "/staff", "/reports/dashboard-summary", "/reports/low-stock", "/pos/catalog?branchId=" + ctx.branch._id]) {
            ok(await ctx.api.get(path));
        }
    });

    test("upper case and trailing slashes do not get round it", async () => {
        const ctx = await seedOrg();
        await setFeatures(ctx, without("udhaar", "expenses", "salaries"));
        for (const url of ["/CUSTOMERS", "/customers/", "/Expenses/?page=1", "/SALARY-PAYMENTS/", "/Reports/Period/Customer-Dues"]) {
            refused(await ctx.api.get(url));
        }
        ok(await ctx.api.get("/suppliers/"));
    });

    test("a super admin change applies on the next request, both ways", async () => {
        const ctx = await seedOrg();
        ok(await ctx.api.get("/expenses"));
        await setFeatures(ctx, without("expenses"));
        refused(await ctx.api.get("/expenses"));
        await setFeatures(ctx, null);
        ok(await ctx.api.get("/expenses"));
    });
});

describe("body fields", () => {
    test("an online sale using a hidden feature is refused and nothing is saved", async () => {
        const s = await shop();
        const { ctx, item, customer, bank } = s;
        const cases = [
            [["discounts"], { ...cashSale(ctx, item._id, 1), discount: 5, amountPaid: 145 }, "discount"],
            [["udhaar"], { ...creditSale(s), discount: 0 }, "paymentType"],
            [["udhaar"], { ...cashSale(ctx, item._id, 1), customerId: customer._id }, "customerId"],
            [["moneyAccounts", "accounting"], { ...cashSale(ctx, item._id, 1), moneyAccountId: bank._id }, "moneyAccountId"],
        ];
        for (const [off, body, field] of cases) {
            await setFeatures(ctx, without(...off));
            refused(await ctx.api.post("/sales", body), field);
        }
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 0);
        await setFeatures(ctx, []);
        ok(await ctx.api.post("/sales", { ...cashSale(ctx, item._id, 1), discount: 0, customerId: "", moneyAccountId: null }), 201);
    });

    test("offline credit, discount and account sales are still accepted", async () => {
        const s = await shop();
        const { ctx, item, bank } = s;
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        await setFeatures(ctx, []);
        const offline = { offline: true, soldAt: new Date().toISOString() };

        const credit = ok(await cashier.api.post("/sales", { ...creditSale(s), ...offline }, key()), 201);
        assert.equal(credit.paymentType, "credit");
        assert.equal(credit.discount, 10);
        const toBank = ok(await cashier.api.post("/sales", { ...cashSale(ctx, item._id, 1), ...offline, moneyAccountId: bank._id }, key()), 201);
        assert.equal(String(toBank.moneyAccountId), bank._id);
    });

    test("a replay still returns the original sale, payment, stock in and supplier payment", async () => {
        const s = await shop();
        const { ctx, item, branchId, customer, supplier, bank } = s;
        const calls = [
            ["/sales", creditSale(s)],
            ["/payments", { branchId, customerId: customer._id, amount: 50, moneyAccountId: bank._id }],
            ["/stock/add", { itemId: item._id, branchId, quantity: 5, costPrice: 100, supplierId: supplier._id, paidAmount: 100, paidFromAccountId: bank._id }],
            [`/suppliers/${supplier._id}/payments`, { branchId, amount: 20, moneyAccountId: bank._id }],
        ];
        const keys = calls.map(() => key());
        for (const [i, [url, body]] of calls.entries()) ok(await ctx.api.post(url, body, keys[i]), 201);

        // Core routes replay with every feature off; feature routes with their own feature on
        await setFeatures(ctx, ["udhaar", "suppliers"]);
        for (const [i, [url, body]] of calls.entries()) {
            const res = await ctx.api.post(url, body, keys[i]);
            assert.equal(res.status, 200, `${url} ${res.body.message}`);
        }
        // A new request with a new key is still refused
        refused(await ctx.api.post("/payments", calls[1][1], key()), "moneyAccountId");
        refused(await ctx.api.post(calls[3][0], calls[3][1], key()), "moneyAccountId");
    });

    test("stock in: supplier and paid-from account", async () => {
        const { ctx, item, branchId, supplier, bank } = await shop();
        const body = { itemId: item._id, branchId, quantity: 1, costPrice: 100 };
        await setFeatures(ctx, without("suppliers", "moneyAccounts", "accounting"));
        for (const headers of [{}, key()]) {
            refused(await ctx.api.post("/stock/add", { ...body, supplierId: supplier._id }, headers), "supplierId");
            refused(await ctx.api.post("/stock/add", { ...body, paidAmount: 10 }, headers), "paidAmount");
            refused(await ctx.api.post("/stock/add", { ...body, paidFromAccountId: bank._id }, headers), "paidFromAccountId");
        }
        ok(await ctx.api.post("/stock/add", { ...body, supplierId: "", paidFromAccountId: "" }), 201);
    });

    test("expense, salary and return account fields", async () => {
        const { ctx, item, branchId, bank } = await shop();
        const employee = ok(await ctx.api.post("/employees", { name: "Bilal", branchId, monthlySalary: 20000, designation: "Helper" }), 201);
        const today = new Date().toISOString();
        const expense = { branchId, category: "rent", amount: 100, date: today };
        const paid = ok(await ctx.api.post("/expenses", { ...expense, moneyAccountId: bank._id }), 201);
        const drawer = ok(await ctx.api.post("/expenses", expense), 201);
        const sale = ok(await ctx.api.post("/sales", cashSale(ctx, item._id, 2)), 201);
        const month = today.slice(0, 7);

        await setFeatures(ctx, without("moneyAccounts", "accounting"));
        refused(await ctx.api.post("/expenses", { ...expense, moneyAccountId: bank._id }), "moneyAccountId");
        refused(await ctx.api.put(`/expenses/${drawer._id}`, { moneyAccountId: bank._id }), "moneyAccountId");
        // The stored account sent back, or a move to the drawer, is fine
        ok(await ctx.api.put(`/expenses/${paid._id}`, { amount: 120, moneyAccountId: bank._id }));
        ok(await ctx.api.put(`/expenses/${paid._id}`, { moneyAccountId: null }));
        refused(await ctx.api.post("/salary", { employeeId: employee._id, month, amount: 10, moneyAccountId: bank._id }), "moneyAccountId");
        ok(await ctx.api.post("/salary", { employeeId: employee._id, month, amount: 10 }), 201);
        const back = { items: [{ itemId: item._id, quantity: 1 }] };
        refused(await ctx.api.post(`/sales/${sale._id}/returns`, { ...back, refundAccountId: bank._id }), "refundAccountId");
        ok(await ctx.api.post(`/sales/${sale._id}/returns`, back), 201);
    });
});

describe("trimmed responses", () => {
    test("dashboard, branch comparison, business summary and Counter catalog", async () => {
        const s = await shop();
        const { ctx, branchId, customer } = s;
        const range = "startDate=2026-01-01&endDate=2027-12-31";
        const read = async () => ({
            dash: ok(await ctx.api.get("/reports/dashboard-summary")),
            branch: ok(await ctx.api.get(`/reports/branch-comparison?${range}`)).branches[0],
            summary: (await ctx.api.get("/reports/period/business-summary")).body,
            catalog: ok(await ctx.api.get(`/pos/catalog?branchId=${branchId}`)),
        });
        const full = await read();
        assert.ok("outstandingCreditTotal" in full.dash);
        assert.ok("netProfit" in full.branch);
        assert.ok("owedToSuppliers" in full.summary.data);
        assert.equal(full.catalog.customers.length, 1);

        await setFeatures(ctx, without("udhaar", "profitReports", "suppliers"));
        const trimmed = await read();
        assert.equal("outstandingCreditTotal" in trimmed.dash, false);
        assert.equal("netProfit" in trimmed.branch, false);
        assert.ok("totalRevenue" in trimmed.branch);
        assert.equal("owedToSuppliers" in trimmed.summary.data, false);
        assert.equal("owedToSuppliers" in trimmed.summary.compare, false);
        assert.deepEqual(trimmed.catalog.customers, []);

        // Turned back on: a delta sync from while it was off gets every customer again
        await setFeatures(ctx, null);
        const delta = ok(await ctx.api.get(`/pos/catalog?branchId=${branchId}&since=${trimmed.catalog.serverTime}`));
        assert.deepEqual(delta.customers.map((c) => c.id), [customer._id]);
        const next = ok(await ctx.api.get(`/pos/catalog?branchId=${branchId}&since=${delta.serverTime}`));
        assert.deepEqual(next.customers, []);
    });
});

describe("hidden numbers in reports", () => {
    const PROFIT = [
        "grossProfit", "grossMarginPct", "netProfit", "netMarginPct", "marginPct", "grossProfitPct",
        "netProfitPct", "potentialProfit", "bestBranch", "worstBranch", "topByProfit", "bottomByProfit",
    ];
    const OWED = ["moneyOwedNow", "totalOutstandingCredit", "receivables"];
    const keysIn = (v, found = new Set()) => {
        if (v && typeof v === "object") {
            for (const [k, x] of Object.entries(v)) {
                if (!Array.isArray(v)) found.add(k);
                keysIn(x, found);
            }
        }
        return found;
    };
    const present = (value, keys) => keys.filter((k) => keysIn(value).has(k));

    test("profit and money owed leave every report, for every role", async () => {
        const s = await shop();
        const { ctx, item } = s;
        await addBranch(ctx);
        ok(await ctx.api.post("/sales", { ...creditSale(s), discount: 0 }), 201);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const range = "startDate=2026-01-01&endDate=2027-12-31";
        const urls = {
            summary: "/reports/period/business-summary",
            branches: "/reports/period/branch-performance",
            products: "/reports/period/product-sales",
            comprehensive: "/reports/comprehensive",
            comparison: `/reports/branch-comparison?${range}`,
        };
        const read = async (api, names) => {
            const out = {};
            for (const name of names) {
                const res = await api.get(urls[name]);
                assert.equal(res.status, 200, `${name} ${res.body.message}`);
                out[name] = res.body;
            }
            return out;
        };

        const full = await read(ctx.api, Object.keys(urls));
        assert.deepEqual(present(full.summary, ["netProfit", "grossProfit", "moneyOwedNow", "bestBranch"]).length, 4);
        assert.ok(present(full.branches, ["netProfit", "moneyOwedNow", "netProfitPct"]).length === 3);
        assert.ok(present(full.products, ["grossProfit", "marginPct", "topByProfit"]).length === 3);
        assert.ok(present(full.comprehensive, ["netProfit", "receivables", "potentialProfit"]).length === 3);

        await setFeatures(ctx, without("profitReports", "udhaar"));
        const owner = await read(ctx.api, Object.keys(urls));
        const staff = await read(manager.api, ["summary", "products"]);
        for (const [who, bodies] of Object.entries({ owner, staff })) {
            for (const [name, body] of Object.entries(bodies)) {
                assert.deepEqual(present(body, [...PROFIT, ...OWED]), [], `${who} ${name}`);
            }
        }
        // Sales figures, products and dates are untouched
        assert.equal(owner.summary.data.netSales, full.summary.data.netSales);
        assert.equal(owner.branches.data.total.netSales, full.branches.data.total.netSales);
        assert.equal(owner.products.data.topByUnits[0].netSales, full.products.data.topByUnits[0].netSales);
        assert.equal(owner.comprehensive.data.topItems[0].itemId, item._id);
        assert.equal(owner.comprehensive.data.meta.startDate, full.comprehensive.data.meta.startDate);

        // Each switch trims only its own numbers
        await setFeatures(ctx, without("udhaar"));
        const summary = ok(await ctx.api.get(urls.summary));
        assert.ok("netProfit" in summary);
        assert.equal("moneyOwedNow" in summary, false);
    });
});

describe("permissions", () => {
    const off = () => without("udhaar", "expenses", "profitReports");
    const hasHidden = (value) => "customers" in value || "payments" in value || "expenses" in value
        || (value.reports !== undefined && "profitLoss" in value.reports);

    test("/permissions/me and the catalogs leave hidden features out", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        await setFeatures(ctx, off());

        const me = ok(await manager.api.get("/permissions/me"));
        assert.equal(hasHidden(me.permissions), false);
        assert.equal(hasHidden(me.catalog), false);
        assert.equal(me.permissions.sales.view, true);
        for (const url of ["/permissions/roles/manager", `/permissions/users/${manager.user._id}`]) {
            assert.equal(hasHidden(ok(await ctx.api.get(url)).catalog), false, url);
        }
        // Cost visibility still follows the stored reports.profitLoss
        ok(await ctx.api.put("/permissions/roles/manager", { permissions: { stock: { addPurchase: false } } }));
        const item = await createItem(ctx);
        assert.equal(ok(await manager.api.get("/items")).find((i) => i._id === item._id).costPrice, 100);

        await setFeatures(ctx, null);
        assert.equal(ok(await manager.api.get("/permissions/me")).permissions.customers.view, true);
    });

    test("hidden values survive a PUT, for the role and for one person", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const url = `/permissions/users/${cashier.user._id}`;
        const role = "/permissions/roles/cashier";
        ok(await ctx.api.put(role, { permissions: { expenses: { view: true }, reports: { profitLoss: true } } }));
        ok(await ctx.api.put(url, { permissions: { customers: { edit: true }, sales: { review: true } } }));

        await setFeatures(ctx, off());
        // The screen neither sees nor sends hidden values; anything sent for them is ignored
        ok(await ctx.api.put(role, { permissions: { reports: { dashboard: false }, expenses: { view: false } } }));
        ok(await ctx.api.put(url, { permissions: {} }));
        const stored = async (userId) => (await M("Permission").findOne({ organizationId: ctx.org._id, userId }).lean())?.permissions;
        assert.deepEqual(await stored(null), { reports: { dashboard: false, profitLoss: true }, expenses: { view: true } });
        assert.deepEqual(await stored(cashier.user._id), { customers: { edit: true } });

        await setFeatures(ctx, null);
        const data = ok(await ctx.api.get(url));
        assert.equal(data.permissions.customers.edit, true);
        assert.equal(data.permissions.expenses.view, true);
        assert.equal(data.permissions.sales.review, false);
        ok(await ctx.api.put(url, { permissions: {} }));
        assert.equal(await stored(cashier.user._id), undefined);
    });
});

describe("super admin, login and subscription", () => {
    const client = (features) => ({
        businessName: "New Shop", ownerFirstName: "Sana", ownerLastName: "Ali",
        ownerEmail: `client${++n}@example.com`, maxBranches: 1, subscriptionType: "unlimited",
        ...(features !== undefined ? { features } : {}),
    });
    const raw = (id) => M("Organization").collection.findOne({ _id: new mongoose.Types.ObjectId(String(id)) });

    test("create stores only a partial list; detail and login report it", async () => {
        for (const features of [undefined, null, [...FEATURE_KEYS]]) {
            const made = ok(await asSuper("post", "/admin/organizations", client(features)), 201);
            assert.equal(made.organization.enabledFeatures, null);
            assert.equal("enabledFeatures" in await raw(made.organization._id), false);
        }
        const body = client(["expenses", "udhaar", "expenses"]);
        const made = ok(await asSuper("post", "/admin/organizations", body), 201);
        assert.deepEqual(made.organization.enabledFeatures, ["udhaar", "expenses"]);
        const detail = ok(await asSuper("get", `/admin/organizations/${made.organization._id}`));
        assert.deepEqual(detail.enabledFeatures, ["udhaar", "expenses"]);

        const login = await request(app).post("/api/v1/login").send({ email: body.ownerEmail, password: made.temporaryPassword });
        assert.equal(login.status, 200, login.body.message);
        assert.deepEqual(login.body.user.disabledFeatures, without("udhaar", "expenses"));
        const sub = await request(app).get("/api/v1/account/subscription").set("Authorization", `Bearer ${login.body.token}`);
        assert.deepEqual(ok(sub).disabledFeatures, without("udhaar", "expenses"));
    });

    test("update: all removes the field, [] is core only", async () => {
        const ctx = await seedOrg();
        assert.deepEqual(ok(await ctx.api.get("/account/subscription")).disabledFeatures, []);
        assert.deepEqual((await setFeatures(ctx, [])).enabledFeatures, []);
        assert.deepEqual(ok(await ctx.api.get("/account/subscription")).disabledFeatures, [...FEATURE_KEYS]);
        assert.equal((await setFeatures(ctx, [...FEATURE_KEYS])).enabledFeatures, null);
        assert.equal("enabledFeatures" in await raw(ctx.org._id), false);
    });

    test("bad input, and owners cannot change their own features", async () => {
        const ctx = await seedOrg();
        const url = `/admin/organizations/${ctx.org._id}/features`;
        for (const [body, code] of [
            [{ features: ["udhaar", "nope"] }, "VALIDATION_ERROR"],
            [{ features: "all" }, "VALIDATION_ERROR"],
            [{}, "VALIDATION_ERROR"],
            [{ features: ["accounting"] }, "BUSINESS_RULE"],
        ]) {
            for (const res of [await asSuper("put", url, body), ...(body.features ? [await asSuper("post", "/admin/organizations", client(body.features))] : [])]) {
                assert.equal(res.status, 400, JSON.stringify(res.body));
                assert.equal(res.body.code, code);
                assert.ok(res.body.errors.features, JSON.stringify(res.body));
            }
        }
        assert.equal((await ctx.api.put(url, { features: [] })).status, 403);
        await ctx.api.put("/account/organization", { name: "Mine", enabledFeatures: [], features: [] });
        assert.equal("enabledFeatures" in await raw(ctx.org._id), false);
        assert.equal((await asSuper("put", `/admin/organizations/${FAKE_ID}/features`, { features: null })).status, 404);
    });
});

describe("accounting is unaffected", () => {
    test("the ledger still posts with accounting off", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date("2026-05-01T07:00:00Z"),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 500, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 500 },
            ],
        });
        await setFeatures(ctx, []);
        const entries = () => M("JournalEntry").countDocuments({ organizationId: ctx.org._id });
        const count = await entries();
        ok(await ctx.api.post("/sales", cashSale(ctx, item._id, 1)), 201);
        assert.equal(await entries(), count + 1);
        refused(await ctx.api.get("/ledger/status"));
    });
});
