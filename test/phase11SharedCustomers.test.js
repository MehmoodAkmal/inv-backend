// Phase 11, customers shared between branches (plans/phase-11-contract.md).
// In-memory database only.
import { test, before, after, describe, mock } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, line, cash, credit } from "./reportFixtures.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { buildCatalog, OLD_CATALOG_UNTIL } from "../src/services/posCatalogService.js";
import { isLongEnough, phoneLast3 } from "../src/services/customerSharingService.js";
import { routeFeature } from "../src/utils/features.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); process.env.LEDGER_STRICT = "1"; });
after(async () => { delete process.env.LEDGER_STRICT; await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `p11-${Date.now()}-${++n}` });
const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const ok = (res, status = 200) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body.data;
};
const refused = (res) => {
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, "CUSTOMERS_NOT_SHARED");
    assert.ok(res.body.errors.customerId);
    assert.ok(!/\d/.test(res.body.message), "no balance or phone in the message");
};
const share = async (ctx, shareCustomers) => {
    const res = await ctx.api.put("/account/organization", { name: "Test Traders", shareCustomers });
    assert.equal(res.status, 200, res.body.message);
    return res.body.organization;
};
const allow = (ctx, role, permissions) =>
    M("Permission").create({ organizationId: ctx.org._id, role, userId: null, permissions });
const balanceOf = async (c) => (await M("Customer").findById(id(c)).lean()).currentBalance;

/** Two branches with stock; Kamran is of the first, Nadia of the second. Staff work in the first. */
async function shop() {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Second Branch");
    const item = await createItem(ctx, { costPrice: 10, sellingPrice: 100 });
    await stockIn(ctx, item._id, 100, 10);
    await stockIn(ctx, item._id, 100, 10, b2._id);
    const add = async (branch, name, phone, openingBalance) =>
        ok(await ctx.api.post("/customers", { branchId: id(branch), name, phone, openingBalance }), 201);
    const own = await add(b1, "Kamran Khan", "03001234567", 500);
    const other = await add(b2, "Nadia Khan", "03217654321", 800);
    return {
        ctx, b1, b2, item, own, other,
        manager: await staffUser(ctx, "manager", b1._id),
        cashier: await staffUser(ctx, "cashier", b1._id),
    };
}

describe("the switch", () => {
    test("absent = on; only the owner changes it; it survives other settings", async () => {
        const { ctx, manager, cashier } = await shop();
        const read = async () => ok(await ctx.api.get("/account/profile")).organization.shareCustomers;
        assert.equal("shareCustomers" in (await M("Organization").findById(ctx.org._id).lean()), false);
        assert.equal(await read(), true);

        assert.equal((await share(ctx, false)).shareCustomers, false);
        assert.equal(await read(), false);
        const rename = await ctx.api.put("/account/organization", { name: "New Name" });
        assert.equal(rename.body.organization.shareCustomers, false, "not sent = kept");

        for (const who of [manager, cashier]) {
            assert.equal((await who.api.put("/account/organization", { name: "New Name", shareCustomers: true })).status, 403);
        }
        assert.equal(await read(), false);
        const bad = await ctx.api.put("/account/organization", { name: "New Name", shareCustomers: "maybe" });
        assert.equal(bad.status, 400);
        assert.ok(bad.body.errors.shareCustomers);
        assert.equal((await share(ctx, true)).shareCustomers, true);
    });
});

describe("GET /customers/lookup", () => {
    const find = async (who, search) => ok(await who.api.get(`/customers/lookup?search=${encodeURIComponent(search)}`));

    test("staff: other branch short, own branch with phone and balance; exact rows", async () => {
        const { b1, b2, own, other, manager, cashier } = await shop();
        for (const who of [manager, cashier]) {
            assert.deepEqual(await find(who, "khan"), [
                { _id: id(own), name: "Kamran Khan", phoneLast3: "567", branch: { _id: id(b1), name: "Main Branch" },
                    ownBranch: true, isActive: true, phone: "03001234567", currentBalance: 500 },
                { _id: id(other), name: "Nadia Khan", phoneLast3: "321", branch: { _id: id(b2), name: "Second Branch" },
                    ownBranch: false, isActive: true },
            ]);
            assert.deepEqual((await find(who, "0321-765")).map((c) => c.name), ["Nadia Khan"]);
        }
    });

    test("the owner: every branch is their own, sharing on or off", async () => {
        const { ctx, own, other } = await shop();
        for (const on of [true, false]) {
            await share(ctx, on);
            const rows = await find(ctx, "khan");
            assert.deepEqual(rows.map((c) => [c._id, c.ownBranch, c.phone, c.currentBalance]), [
                [id(own), true, "03001234567", 500], [id(other), true, "03217654321", 800],
            ]);
        }
    });

    test("sharing off: staff find only their own branch's customers", async () => {
        const { ctx, manager, cashier } = await shop();
        await share(ctx, false);
        for (const who of [manager, cashier]) {
            assert.deepEqual((await find(who, "khan")).map((c) => c.name), ["Kamran Khan"]);
            assert.deepEqual(await find(who, "03217654321"), []);
        }
    });

    test("at least 2 letters or 4 digits, and the text is plain text", async () => {
        const { ctx, cashier } = await shop();
        for (const q of ["", "?search=", "?search=k", "?search=%20k%20", "?search=032", "?search=0-3-2", "?search=.*", "?search=k&search=kh", `?search=${"a".repeat(101)}`]) {
            const res = await cashier.api.get(`/customers/lookup${q}`);
            assert.equal(res.status, 400, q);
            assert.equal(res.body.code, "VALIDATION_ERROR", q);
            assert.ok(res.body.errors.search, q);
        }
        assert.deepEqual(await find(cashier, "ka.*"), []);
        assert.equal((await find(cashier, "0321")).length, 1);
        await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "احمد" });
        assert.equal((await find(cashier, "اح")).length, 1);
        assert.equal(isLongEnough("ab"), true);
        assert.equal(isLongEnough("a1"), false);
        assert.equal(isLongEnough("0321"), true);
        assert.equal(phoneLast3(null), null);
        assert.equal(phoneLast3("0300 123-45 67"), "567");
    });

    test("at most 20 rows; switched-off customers come last; another shop is never found", async () => {
        const { ctx, b2, cashier } = await shop();
        await shop(); // another shop with the same names
        await M("Customer").insertMany(Array.from({ length: 25 }, (_, i) => ({
            organizationId: ctx.org._id, branchId: b2._id, name: `Bulk ${String(i).padStart(2, "0")}`, isActive: i !== 0,
        })));
        const rows = await find(cashier, "bulk");
        assert.equal(rows.length, 20);
        assert.equal(rows[0].name, "Bulk 01");
        assert.ok(rows.every((c) => c.isActive && c.phoneLast3 === null));
        const off = await find(cashier, "bulk 00");
        assert.equal(off[0].isActive, false, "may still owe, so still found");
        assert.equal((await find(cashier, "khan")).length, 2);
    });

    test("needs payments.record, not customers.view; belongs to the udhaar feature", async () => {
        const { ctx, manager, cashier, other } = await shop();
        await allow(ctx, "cashier", { payments: { record: false } });
        await allow(ctx, "manager", { customers: { view: false }, payments: { viewLedger: false } });
        assert.equal((await cashier.api.get("/customers/lookup?search=khan")).status, 403);
        assert.equal((await cashier.api.get(`/customers/${id(other)}/collect`)).status, 403);
        assert.equal((await find(manager, "khan")).length, 2);
        for (const path of ["/customers/lookup", "/customers/:id/collect"]) assert.equal(routeFeature(path), "udhaar");
    });
});

describe("GET /customers/:id/collect", () => {
    const looks = async (fn) => {
        const spy = mock.method(console, "info", () => {});
        try { await fn(); } finally { spy.mock.restore(); }
        return spy.mock.calls.filter((c) => c.arguments[0] === "CUSTOMER_BALANCE_LOOK").map((c) => JSON.parse(c.arguments[1]));
    };

    test("the balance of the one picked; another branch's is logged", async () => {
        const { ctx, b1, b2, own, other, manager, cashier } = await shop();
        for (const who of [manager, cashier]) {
            const start = Date.now();
            const log = await looks(async () => {
                const { balanceAt, ...rest } = ok(await who.api.get(`/customers/${id(other)}/collect`));
                assert.deepEqual(rest, {
                    _id: id(other), name: "Nadia Khan", phoneLast3: "321", branch: { _id: id(b2), name: "Second Branch" },
                    ownBranch: false, isActive: true, currentBalance: 800,
                });
                assert.ok(Date.parse(balanceAt) >= start && Date.parse(balanceAt) <= Date.now());
            });
            assert.equal(log.length, 1);
            assert.ok(Date.parse(log[0].at) >= start);
            assert.deepEqual({ ...log[0], at: null }, {
                organizationId: id(ctx.org), userId: id(who.user), branchId: id(b1), customerId: id(other), at: null,
            }, "who, which customer and when; no name, phone or balance");
        }
        const quiet = await looks(async () => {
            assert.equal(ok(await cashier.api.get(`/customers/${id(own)}/collect`)).ownBranch, true);
            assert.equal(ok(await ctx.api.get(`/customers/${id(other)}/collect`)).ownBranch, true);
        });
        assert.deepEqual(quiet, [], "own branch and the owner are not logged");
    });

    test("sharing off: 403 for staff, own branch and the owner still work; unknown = 404", async () => {
        const { ctx, own, other, manager, cashier } = await shop();
        const foreign = await shop();
        await share(ctx, false);
        const log = await looks(async () => {
            for (const who of [manager, cashier]) {
                refused(await who.api.get(`/customers/${id(other)}/collect`));
                ok(await who.api.get(`/customers/${id(own)}/collect`));
            }
        });
        assert.deepEqual(log, [], "nothing was shown, so nothing to log");
        assert.equal(ok(await ctx.api.get(`/customers/${id(other)}/collect`)).currentBalance, 800);
        for (const bad of [id(foreign.other), "nope", "ffffffffffffffffffffffff"]) {
            assert.equal((await cashier.api.get(`/customers/${bad}/collect`)).status, 404);
        }
    });

    test("a switched-off customer who still owes can be collected from", async () => {
        const { ctx, other, cashier } = await shop();
        await M("Customer").updateOne({ _id: other._id }, { $set: { isActive: false } });
        assert.equal(ok(await cashier.api.get(`/customers/${id(other)}/collect`)).isActive, false);
        ok(await cashier.api.post("/payments", { customerId: id(other), branchId: id(ctx.branch), amount: 10 }), 201);
    });
});

describe("POST /payments for another branch's customer", () => {
    test("the collecting branch gets the cash, on its day close, its account and in the books", async () => {
        const ctx = await seedOrg();
        const b1 = ctx.branch;
        const b2 = await addBranch(ctx, "Second Branch");
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id,
            openingLines: [
                { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
            ],
        });
        const item = await createItem(ctx, { costPrice: 10, sellingPrice: 100 });
        await stockIn(ctx, item._id, 50, 10);
        ok(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 100 }), 201);
        const other = ok(await ctx.api.post("/customers", { branchId: id(b2), name: "Nadia", openingBalance: 800 }), 201);
        const jazz = ok(await ctx.api.post("/money-accounts", { name: "Jazz", moneyKind: "jazzcash", branchId: id(b1), last4: "2222" }), 201);
        const cashier = await staffUser(ctx, "cashier", b1._id);
        const pay = (amount, extra = {}) => cashier.api.post("/payments", { customerId: id(other), branchId: id(b2), amount, ...extra }, key());

        // The staff's own branch is used, whatever branch is sent.
        const first = ok(await pay(300), 201);
        assert.equal(first.entry.branchId, id(b1));
        assert.equal(first.currentBalance, 500);
        ok(await pay(100, { moneyAccountId: id(jazz) }), 201);
        // Credit at branch 1 to the customer of branch 2, part paid, and a return.
        const sale = ok(await cashier.api.post("/sales", credit(b1._id, id(other), [line(item._id, 3, 100)], 50), key()), 201);
        assert.ok(!("customerBalanceNow" in sale), "the receipt has no balance of another branch's customer");
        ok(await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: id(item), quantity: 1 }] }, key()), 201);
        assert.equal(await balanceOf(other), 550);

        const expected = async (branch) => ok(await ctx.api.get(`/day-close/expected?branchId=${id(branch)}`));
        const one = await expected(b1);
        assert.equal(one.expectedCash, 350);
        assert.equal(one.breakdown.customerPaymentsCash, 300);
        assert.equal(one.breakdown.notInDrawer.customerPayments, 100);
        const two = await expected(b2);
        assert.equal(two.expectedCash, 0);
        assert.equal(two.breakdown.customerPaymentsCash, 0);

        const state = await assertLedgerInvariants(ctx.org._id, { branchIds: [b1._id, b2._id] });
        assert.equal(state.net(`drawer:${id(b1)}`, b1._id), 35000);
        assert.equal(state.net(`drawer:${id(b2)}`, b2._id), 0);
        assert.equal(state.net(id(jazz), b1._id), 10000);
        assert.equal(state.net("ar", b2._id), 55000, "the debt stays with the customer's branch");
        assert.equal(state.net("ar", b1._id), 0);

        // Collected after the day was closed: still saved, and logged on the collecting branch.
        ok(await ctx.api.post("/day-close", { branchId: id(b1), date: todayLocal(), countedCash: 350, openingCash: 0 }), 201);
        assert.equal(ok(await pay(20), 201).entry.afterDayClose, true);
        const changes = await M("DayCloseChange").find({ organizationId: ctx.org._id }).lean();
        assert.deepEqual(changes.map((c) => [id(c.branchId), c.kind, c.cashEffect]), [[id(b1), "customer_payment", 20]]);
        await assertLedgerInvariants(ctx.org._id, { branchIds: [b1._id, b2._id] });
    });

    test("sharing off: 403 for everyone at the wrong branch, nothing saved; a repeat of an earlier one still answers", async () => {
        const { ctx, b1, b2, own, other, manager, cashier } = await shop();
        const headers = key();
        const body = { customerId: id(other), branchId: id(b1), amount: 100 };
        const first = ok(await cashier.api.post("/payments", body, headers), 201);
        await share(ctx, false);
        for (const who of [ctx, manager, cashier]) refused(await who.api.post("/payments", body, key()));
        assert.equal(await balanceOf(other), 700);
        assert.equal(await M("LedgerEntry").countDocuments({ organizationId: ctx.org._id }), 1);
        assert.equal(ok(await cashier.api.post("/payments", body, headers)).entry._id, first.entry._id);

        ok(await cashier.api.post("/payments", { customerId: id(own), branchId: id(b1), amount: 100 }, key()), 201);
        ok(await ctx.api.post("/payments", { ...body, branchId: id(b2) }, key()), 201); // the owner, at the customer's branch
        await share(ctx, true);
        ok(await cashier.api.post("/payments", body, key()), 201);
    });

    test("paying too much does not tell staff another branch's balance", async () => {
        const { ctx, b1, own, other, cashier } = await shop();
        const pay = async (who, c) => {
            const res = await who.api.post("/payments", { customerId: id(c), branchId: id(b1), amount: 999999 }, key());
            assert.equal(res.status, 400);
            assert.equal(res.body.code, "BUSINESS_RULE");
            assert.equal(res.body.errors.amount, res.body.message);
            return res.body.message;
        };
        assert.ok(!/800/.test(await pay(cashier, other)));
        assert.match(await pay(cashier, own), /balance: 500\.00/);
        assert.match(await pay(ctx, other), /balance: 800\.00/);
    });
});

/** What the app keeps: catalogCache.js mergeCatalog, customers only. */
const merge = (saved, d) => {
    const rows = Object.fromEntries(d.customers.map((c) => [c.id, c]));
    if (d.full) return rows;
    const next = { ...saved, ...rows };
    for (const gone of d.deactivated.customers) delete next[gone];
    return next;
};
const catalogOf = async (who, branch, q = "") => ok(await who.api.get(`/pos/catalog?branchId=${id(branch)}${q}`));
const SHORT = "&customers=short";

describe("GET /pos/catalog", () => {
    // These read the older app's answer by today's clock, so they end with it.
    const olderAppEnded = Date.now() >= OLD_CATALOG_UNTIL.getTime() && "older apps are no longer served";
    const shortRow = (c, name, phoneLast3) =>
        ({ _id: id(c), id: id(c), name, phoneLast3, otherBranch: true, balanceHidden: true });
    const fullRow = (c, name, phone, balance) => ({ id: id(c), name, phone, balance });

    test("customers=short: exact rows for the owner, manager and cashier, from both branches", async () => {
        const { ctx, b1, b2, own, other, manager, cashier } = await shop();
        for (const who of [ctx, manager, cashier]) {
            const d = await catalogOf(who, b1, SHORT);
            assert.equal(d.customersForm, "short");
            assert.deepEqual(d.customers, [
                fullRow(own, "Kamran Khan", "03001234567", 500), shortRow(other, "Nadia Khan", "321"),
            ]);
        }
        assert.deepEqual((await catalogOf(ctx, b2, SHORT)).customers, [
            shortRow(own, "Kamran Khan", "567"), fullRow(other, "Nadia Khan", "03217654321", 800),
        ]);
        await share(ctx, false);
        for (const who of [ctx, manager, cashier]) {
            const d = await catalogOf(who, b1, SHORT);
            assert.equal(d.customersForm, "short");
            assert.deepEqual(d.customers.map((c) => c.id), [id(own)]);
        }
        assert.equal((await ctx.api.get(`/pos/catalog?branchId=${id(b1)}&customers=long`)).status, 400);
    });

    test("an older app: as today, until OLD_CATALOG_UNTIL; from then no other branches' customers", { skip: olderAppEnded }, async () => {
        const { ctx, b1, own, other, cashier } = await shop();
        const today = await catalogOf(cashier, b1);
        assert.equal("customersForm" in today, false);
        const everyone = [fullRow(own, "Kamran Khan", "03001234567", 500), fullRow(other, "Nadia Khan", "03217654321", 800)];
        assert.deepEqual(today.customers, everyone);

        const at = (now, extra = {}) => buildCatalog({ organizationId: ctx.org._id, branch: b1, now, ...extra });
        const last = new Date(OLD_CATALOG_UNTIL.getTime() - 1);
        const oldBefore = await at(last);
        assert.deepEqual(oldBefore.customers, everyone);
        assert.deepEqual((await at(OLD_CATALOG_UNTIL)).customers, everyone.slice(0, 1));
        assert.equal((await at(OLD_CATALOG_UNTIL, { short: true })).customers.length, 2, "the new app is not affected");

        // The saved copy of an old app loses them on its first refresh after the date, once.
        const delta = await at(new Date(OLD_CATALOG_UNTIL.getTime() + 1000), { since: oldBefore.serverTime });
        assert.deepEqual(Object.keys(merge(merge({}, oldBefore), delta)), [id(own)]);
        const next = await at(new Date(OLD_CATALOG_UNTIL.getTime() + 2000), { since: delta.serverTime });
        assert.deepEqual([next.customers, next.deactivated.customers], [[], []]);
        const newApp = await at(new Date(OLD_CATALOG_UNTIL.getTime() + 1000), { since: oldBefore.serverTime, short: true });
        assert.deepEqual([newApp.customers, newApp.deactivated.customers], [[], []]);
    });

    // Refreshes a saved copy after each change and compares it with a fresh full load.
    for (const q of [SHORT, ""]) {
        test(`a saved copy follows every change by \`since\` alone (${q || "older app"})`, { skip: !q && olderAppEnded }, async () => {
            const { ctx, b1, b2, own, other, cashier } = await shop();
            let d = await catalogOf(cashier, b1, q);
            let saved = merge({}, d);
            const refresh = async (what, names) => {
                d = await catalogOf(cashier, b1, `${q}&since=${encodeURIComponent(d.serverTime)}`);
                assert.equal(d.full, false);
                assert.equal(d.customersForm, q ? "short" : undefined);
                saved = merge(saved, d);
                const fresh = merge({}, await catalogOf(cashier, b1, q));
                assert.deepEqual(saved, fresh, what);
                assert.deepEqual(Object.values(saved).map((c) => c.name).sort(), names, what);
                await pause();
            };
            const move = (c, branch) => M("Customer").updateOne({ _id: c._id }, { $set: { branchId: branch._id } });
            const K = "Kamran Khan"; const N = "Nadia Khan";
            await pause();

            await refresh("no change", [K, N]);
            assert.deepEqual(d.customers, []);
            await move(own, b2);
            await refresh("moved away: now short", [K, N]);
            assert.equal("balance" in saved[id(own)], !q);
            await move(own, b1);
            await refresh("moved back: full again", [K, N]);
            assert.equal(saved[id(own)].balance, 500);
            ok(await cashier.api.post("/payments", { customerId: id(other), branchId: id(b1), amount: 100 }, key()), 201);
            await refresh("balance changed", [K, N]);

            await share(ctx, false);
            await refresh("sharing off", [K]);
            await refresh("still off, nothing more to say", [K]);
            assert.deepEqual([d.customers, d.deactivated.customers], [[], []]);
            await move(own, b2);
            await refresh("moved away while not shared", []);
            await move(own, b1);
            await refresh("moved back while not shared", [K]);
            await share(ctx, true);
            await refresh("sharing on again", [K, N]);

            for (const c of [own, other]) await M("Customer").updateOne({ _id: c._id }, { $set: { currentBalance: 0 } });
            ok(await ctx.api.delete(`/customers/${id(other)}`));
            await refresh("other branch's customer switched off", [K]);
            ok(await ctx.api.post(`/customers/${id(other)}/reactivate`, {}));
            await refresh("and on again", [K, N]);

            const { featuresToStore, FEATURE_KEYS } = await import("../src/utils/features.js");
            await M("Organization").updateOne({ _id: ctx.org._id },
                { $set: { enabledFeatures: featuresToStore(FEATURE_KEYS.filter((k) => k !== "udhaar")) } });
            await refresh("customers feature off", []);
            await M("Organization").updateOne({ _id: ctx.org._id }, { $unset: { enabledFeatures: 1 } });
            await refresh("customers feature on", [K, N]);
        });
    }
});

describe("credit sales to another branch's customer", () => {
    const OTHER = "other_branch_customer";
    const offline = (body) => ({ ...body, offline: true, soldAt: new Date(Date.now() - 60_000).toISOString() });

    test("sharing on: online and offline are saved with no flag", async () => {
        const { b1, item, other, ctx, manager, cashier } = await shop();
        for (const who of [ctx, manager, cashier]) {
            const body = credit(b1._id, id(other), [line(item._id, 1, 100)]);
            assert.equal(ok(await who.api.post("/sales", body, key()), 201).needsReview, false);
            assert.equal(ok(await who.api.post("/sales", offline(body), key()), 201).needsReview, false);
        }
        assert.equal(await balanceOf(other), 1400);
    });

    test("sharing off, online: 403 and nothing is saved; own customers and cash sales still work", async () => {
        const { b1, b2, item, own, other, ctx, manager, cashier } = await shop();
        await share(ctx, false);
        const before = await M("Stock").findOne({ branchId: b1._id, itemId: item._id }).lean();
        for (const who of [ctx, manager, cashier]) {
            refused(await who.api.post("/sales", credit(b1._id, id(other), [line(item._id, 1, 100)]), key()));
        }
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal((await M("Stock").findById(before._id).lean()).quantity, before.quantity);
        assert.equal(await balanceOf(other), 800);
        ok(await cashier.api.post("/sales", credit(b1._id, id(own), [line(item._id, 1, 100)]), key()), 201);
        ok(await cashier.api.post("/sales", cash(b1._id, [line(item._id, 1, 100)]), key()), 201);
        ok(await ctx.api.post("/sales", credit(b2._id, id(other), [line(item._id, 1, 100)]), key()), 201);
    });

    test("sharing off, offline: always saved, flagged, and only the owner decides", async () => {
        const { b1, item, own, other, ctx, manager, cashier } = await shop();
        await share(ctx, false);
        for (const who of [ctx, manager, cashier]) {
            const headers = key();
            const body = offline(credit(b1._id, id(other), [line(item._id, 1, 100)]));
            const sale = ok(await who.api.post("/sales", body, headers), 201);
            assert.deepEqual(sale.reviewReasons, [OTHER]);
            assert.equal(sale.reviewStatus, "pending");
            assert.equal(ok(await who.api.post("/sales", body, headers))._id, sale._id, "a repeat is the same sale");
        }
        assert.equal(await balanceOf(other), 1100, "the debt is recorded");
        const mine = ok(await cashier.api.post("/sales", offline(credit(b1._id, id(own), [line(item._id, 1, 100)])), key()), 201);
        assert.equal(mine.needsReview, false);

        const cashierSale = await M("Sale").findOne({ createdBy: cashier.user._id, reviewReasons: OTHER }).lean();
        const no = await manager.api.post(`/sales/${id(cashierSale)}/review`, { resolution: "accepted" });
        assert.equal(no.status, 403);
        assert.equal(no.body.code, "REVIEW_OWNER_ONLY");
        assert.equal(ok(await ctx.api.post(`/sales/${id(cashierSale)}/review`, { resolution: "accepted" })).reviewStatus, "accepted");
    });

    test("a sale kept in a branch the seller left: the rule follows the sale's branch, the short receipt has the reason", async () => {
        const { b2, item, own, other, ctx, cashier } = await shop();
        await share(ctx, false);
        const send = async (c) => ok(await cashier.api.post("/sales", offline(credit(b2._id, id(c), [line(item._id, 1, 100)])), key()), 201);
        const theirs = await send(other);
        assert.deepEqual(theirs.reviewReasons, ["other_branch"], "sold in the customer's own branch");
        const receipt = await send(own);
        assert.deepEqual(receipt.reviewReasons, ["other_branch", OTHER]);
        assert.equal("reviewStatus" in receipt, false, "still the short receipt");
    });
});

describe("another branch's customer on the sales screens", () => {
    test("staff: no phone or address in the list, the detail and the review; own branch and the owner as before", async () => {
        const { ctx, b1, b2, item, own, other, manager, cashier } = await shop();
        await M("Customer").updateMany({ organizationId: ctx.org._id }, { $set: { address: "Street 5" } });
        // Offline at a price the cashier may not set, so every sale is also in the review list.
        const sales = [];
        for (const c of [own, other]) {
            const body = { ...credit(b1._id, id(c), [line(item._id, 1, 90)]), offline: true };
            sales.push([ok(await cashier.api.post("/sales", body, key()), 201)._id, c]);
        }
        ok(await cashier.api.post("/sales", cash(b1._id, [line(item._id, 1, 100)]), key()), 201);

        const full = (c, address) => ({ _id: id(c), name: c.name, phone: c.phone, ...(address ? { address: "Street 5" } : {}) });
        const hidden = { _id: id(other), name: "Nadia Khan", phoneLast3: "321", otherBranch: true };
        const seen = async (who, path) =>
            new Map(ok(await who.api.get(path)).map((s) => [s._id, s.customerId]));

        for (const sharing of [true, false]) {
            await share(ctx, sharing);
            for (const who of [ctx, manager, cashier]) {
                const expected = (c, address) => (who !== ctx && c === other ? hidden : full(c, address));
                const list = await seen(who, "/sales");
                assert.equal(list.size, 3);
                assert.ok([...list.values()].includes(null), "a sale without a customer");
                const review = who === cashier ? null : await seen(who, "/sales/review"); // cashiers may not review
                for (const [saleId, c] of sales) {
                    assert.deepEqual(list.get(saleId), expected(c, false));
                    if (review) assert.deepEqual(review.get(saleId), expected(c, false));
                    const detail = ok(await who.api.get(`/sales/${saleId}`));
                    assert.deepEqual(detail.customerId, expected(c, true));
                    assert.equal("customerBalanceNow" in detail, who === ctx || c === own);
                }
            }
        }

        // The rule follows the reader's branch: for branch 2, Nadia is their own.
        const b2Sale = ok(await ctx.api.post("/sales", credit(b2._id, id(other), [line(item._id, 1, 100)]), key()), 201);
        const b2Manager = await staffUser(ctx, "manager", b2._id);
        assert.deepEqual((await seen(b2Manager, "/sales")).get(b2Sale._id), full(other, false));
    });

    test("the list makes the same number of customer queries for 1 and for 12 sales", async () => {
        const { ctx, b1, b2, item, cashier } = await shop();
        const { default: mongoose } = await import("mongoose");
        const sell = async (i) => {
            const c = ok(await ctx.api.post("/customers", { branchId: id(i % 2 ? b1 : b2), name: `Buyer ${i}`, phone: `030012345${10 + i}` }), 201);
            ok(await cashier.api.post("/sales", credit(b1._id, id(c), [line(item._id, 1, 100)]), key()), 201);
        };
        const queries = async () => {
            const seen = [];
            mongoose.set("debug", (coll, method) => seen.push(`${coll}.${method}`));
            try { ok(await cashier.api.get("/sales")); } finally { mongoose.set("debug", false); }
            return seen.filter((q) => q.startsWith("customers."));
        };
        await sell(0);
        assert.deepEqual(await queries(), ["customers.find"]);
        for (let i = 1; i < 12; i += 1) await sell(i);
        assert.deepEqual(await queries(), ["customers.find"]);
    });
});
