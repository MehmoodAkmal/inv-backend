// Phase 10, khata and receipts customers trust (plans/phase-10-contract.md).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, customer, line, cash, credit, saleAt, returnAt, paymentAt } from "./reportFixtures.js";
import { periodPipeline } from "../src/services/customerBalanceService.js";
import { localMidnight } from "../src/utils/period.js";
import { normalizePkMobile, normalizePkPhone, PHONE_MESSAGE } from "../src/utils/phone.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `p10-${Date.now()}-${++n}` });
const NO_TOTALS = { sales: 0, payments: 0, returns: 0, writeoffs: 0, writeoffReversals: 0, paymentReversals: 0 };

function ok(res, status = 200) {
    assert.equal(res.status, status, res.body.message);
    return res.body.data;
}

async function shop(openingBalance = 1000) {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const item = await createItem(ctx, { sellingPrice: 100, costPrice: 10 });
    await stockIn(ctx, item._id, 500, 10);
    await stockIn(ctx, item._id, 500, 10, b2._id);
    const cust = await customer(ctx, ctx.branch._id, "Kamran", openingBalance);
    return { ctx, b2, item, cust };
}

const allow = (ctx, role, permissions) =>
    M("Permission").create({ organizationId: ctx.org._id, role, userId: null, permissions });

const statement = async (api, cust, query = "") => ok(await api.get(`/payments/customer/${id(cust)}${query}`));
const period = async (api, cust, query) => (await statement(api, cust, query)).period;

function hasBalance(data, expected, since) {
    assert.equal(data.customerBalanceNow, expected);
    const at = Date.parse(data.customerBalanceAt);
    assert.ok(at >= since && at <= Date.now(), `${data.customerBalanceAt} is the time of this request`);
}
function noBalance(data) {
    assert.ok(!("customerBalanceNow" in data), "no balance");
    assert.ok(!("customerBalanceAt" in data), "no time");
}

describe("statement for a period", () => {
    // Entries made through the API, then dated. All times are Pakistan time.
    async function khata() {
        const s = await shop(1000);
        const { ctx, item, cust } = s;
        const sell = (qty, paid, when) => saleAt(ctx, credit(ctx.branch._id, cust._id, [line(item._id, qty, 100)], paid), when);
        const october = await sell(5, 200, "2026-10-10T12:00:00+05:00");                      // +500 -200 = 1300
        await paymentAt(ctx, cust._id, ctx.branch._id, 50, "2026-10-31T23:59:59.999+05:00");  // 1250
        await sell(1, 0, "2026-11-01T00:00:00+05:00");                                        // 1350
        await returnAt(ctx, october._id, [{ itemId: id(item), quantity: 1 }], "2026-11-15T10:00:00+05:00"); // 1250
        const w = ok(await ctx.api.post(`/customers/${id(cust)}/write-off`, { amount: 300, reason: "Moved" }, key()), 201);
        ok(await ctx.api.post(`/write-offs/${w.writeOff._id}/reverse`, { reason: "Came back" }));
        const date = (type, when) => M("LedgerEntry").collection.updateOne(
            { customerId: new mongoose.Types.ObjectId(id(cust)), type }, { $set: { createdAt: new Date(when) } });
        await date("writeoff", "2026-11-20T10:00:00+05:00");                                  // 950
        await date("writeoff_reversal", "2026-12-01T00:00:00+05:00");                         // 1250
        await paymentAt(ctx, cust._id, ctx.branch._id, 250, "2026-12-05T10:00:00+05:00");     // 1000
        return s;
    }

    test("November: opening, closing and totals, with entries exactly at midnight", async () => {
        const { ctx, cust } = await khata();
        const d = await statement(ctx.api, cust, "?startDate=2026-11-01&endDate=2026-11-30");
        assert.deepEqual(d.period, {
            startDate: "2026-11-01", endDate: "2026-11-30", openingBalance: 1250, closingBalance: 950,
            totals: { sales: 100, payments: 0, returns: 100, writeoffs: 300, writeoffReversals: 0, paymentReversals: 0 },
        });
        assert.deepEqual(d.entries.map((e) => e.type), ["sale", "return", "writeoff"], "the same entries as the totals");
        assert.deepEqual(await period(ctx.api, cust, "?startDate=2026-12-01&endDate=2026-12-31"), {
            startDate: "2026-12-01", endDate: "2026-12-31", openingBalance: 950, closingBalance: 1000,
            totals: { sales: 0, payments: 250, returns: 0, writeoffs: 0, writeoffReversals: 300, paymentReversals: 0 },
        });
    });

    test("before the first entry, after the last, one side only, end before start", async () => {
        const { ctx, cust } = await khata();
        const get = (q) => period(ctx.api, cust, q);
        assert.deepEqual(await get("?startDate=2026-01-01&endDate=2026-01-31"),
            { startDate: "2026-01-01", endDate: "2026-01-31", openingBalance: 1000, closingBalance: 1000, totals: NO_TOTALS });
        assert.deepEqual(await get("?startDate=2027-02-01&endDate=2027-02-28"),
            { startDate: "2027-02-01", endDate: "2027-02-28", openingBalance: 1000, closingBalance: 1000, totals: NO_TOTALS });

        const from = await get("?startDate=2026-11-01");
        assert.deepEqual([from.endDate, from.openingBalance, from.closingBalance], [null, 1250, 1000]);
        const until = await get("?endDate=2026-10-31");
        assert.deepEqual([until.startDate, until.openingBalance, until.closingBalance], [null, 1000, 1250]);
        assert.deepEqual(until.totals, { ...NO_TOTALS, sales: 500, payments: 250 });

        const backwards = await statement(ctx.api, cust, "?startDate=2026-11-10&endDate=2026-10-01");
        assert.deepEqual([backwards.period.openingBalance, backwards.period.closingBalance, backwards.entries.length], [1350, 1350, 0]);
    });

    test("the whole period, whatever page and limit; the last closing balance is what the customer owes", async () => {
        const { ctx, cust } = await khata();
        const q = "?startDate=2026-10-01&endDate=2026-12-31";
        const whole = await statement(ctx.api, cust, q);
        assert.equal(whole.period.closingBalance, whole.customer.currentBalance);
        for (const page of ["&limit=1", "&page=2&limit=2", "&page=99&limit=5"]) {
            assert.deepEqual(await period(ctx.api, cust, q + page), whole.period, page);
        }
    });

    test("a late offline sale is counted on the day it was sold, inside or before the period", async () => {
        const { ctx, item, cust } = await shop(1000);
        const day = (back) => new Date(Date.now() - back * 86400000).toISOString().slice(0, 10);
        await paymentAt(ctx, cust._id, ctx.branch._id, 100); // now, so the late sale's balanceAfter is out of order
        const late = async (back) => ok(await ctx.api.post("/sales", {
            ...credit(ctx.branch._id, cust._id, [line(item._id, 2, 100)], 50), offline: true, soldAt: `${day(back)}T07:00:00.000Z`,
        }, key()), 201);

        const inside = `?startDate=${day(6)}&endDate=${day(4)}`;
        await late(5);
        let p = await period(ctx.api, cust, inside);
        assert.deepEqual([p.openingBalance, p.closingBalance], [1000, 1150]);
        assert.deepEqual(p.totals, { ...NO_TOTALS, sales: 200, payments: 50 });
        await late(9);
        p = await period(ctx.api, cust, inside);
        assert.deepEqual([p.openingBalance, p.closingBalance], [1150, 1300]);
        const all = await statement(ctx.api, cust, `?startDate=${day(20)}`);
        assert.deepEqual([all.period.closingBalance, all.customer.currentBalance], [1200, 1200]);
    });

    test("sums in paisa: no drift, and a wrong stored balanceAfter is not used", async () => {
        const { ctx, cust } = await shop(0.1);
        const entry = (amount, type, when) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, customerId: cust._id,
            type, amount, balanceAfter: 999, createdBy: ctx.admin._id, createdAt: new Date(when),
        });
        await M("LedgerEntry").insertMany([
            ...Array.from({ length: 300 }, () => entry(0.1, "sale", "2026-10-05T00:00:00Z")),
            ...Array.from({ length: 30 }, () => entry(1.1, "sale", "2026-11-05T00:00:00Z")),
            entry(34.07, "payment", "2026-11-06T00:00:00Z"),
        ]);
        const p = await period(ctx.api, cust, "?startDate=2026-11-01&endDate=2026-11-30");
        assert.deepEqual([p.openingBalance, p.closingBalance], [30.1, 29.03]);
        assert.deepEqual(p.totals, { ...NO_TOTALS, sales: 33, payments: 34.07 });
    });

    test("without dates nothing changes; a customer of another branch or shop stays hidden", async () => {
        const { ctx, b2, cust } = await khata();
        for (const q of ["", "?limit=200", "?page=1&limit=5"]) {
            const d = await statement(ctx.api, cust, q);
            assert.deepEqual(Object.keys(d), ["customer", "entries"]);
        }
        const q = `/payments/customer/${id(cust)}?startDate=2026-11-01`;
        const own = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal(ok(await own.api.get(q)).period.openingBalance, 1250);
        assert.equal((await (await staffUser(ctx, "manager", b2._id)).api.get(q)).status, 404);
        assert.equal((await (await seedOrg()).api.get(q)).status, 404);
        await allow(ctx, "cashier", { payments: { viewLedger: false } });
        assert.equal((await own.api.get(q)).status, 403);
    });

    test("one aggregation on the { organizationId, customerId, createdAt } index", async (t) => {
        const { ctx, cust } = await shop();
        const rows = (customerId, count) => Array.from({ length: count }, (_, i) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, customerId, type: i % 2 ? "payment" : "sale",
            amount: 1, balanceAfter: 0, createdBy: ctx.admin._id, createdAt: new Date(Date.UTC(2026, 0, 1 + i)),
        }));
        await M("LedgerEntry").insertMany([...rows(cust._id, 300), ...rows(new mongoose.Types.ObjectId(), 700)]);
        const explain = await M("LedgerEntry").aggregate(periodPipeline({
            organizationId: ctx.org._id, customerId: cust._id, start: localMidnight("2026-03-01"), end: localMidnight("2026-04-01"),
        })).explain("executionStats");
        const plan = JSON.stringify(explain);
        assert.match(plan, /"indexName":"organizationId_1_customerId_1_createdAt_-1"/);
        assert.doesNotMatch(plan, /COLLSCAN/);
        const stats = explain.executionStats ?? explain.stages[0].$cursor.executionStats;
        // 1 January to 31 March, days at 00:00 UTC: 90 of this customer's 300 entries.
        assert.deepEqual([stats.totalKeysExamined, stats.totalDocsExamined], [90, 90]);
        t.diagnostic(`keys ${stats.totalKeysExamined}, docs ${stats.totalDocsExamined}, index organizationId_1_customerId_1_createdAt_-1`);
    });
});

describe("branch phone", () => {
    test("create, edit, list and one; checked like other phones; empty removes it", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches: 5 } });
        const made = ok(await ctx.api.post("/branches", { name: "Gulberg", phone: "+92 300-1234567" }), 201);
        assert.equal(made.phone, "03001234567");
        for (const [method, path, body] of [["post", "/branches", { name: "Bad", phone: "12345" }], ["put", `/branches/${made._id}`, { phone: "12345" }]]) {
            const bad = await ctx.api[method](path, body);
            assert.equal(bad.status, 400);
            assert.deepEqual([bad.body.code, Object.keys(bad.body.errors)], ["VALIDATION_ERROR", ["phone"]]);
        }
        const path = `/branches/${made._id}`;
        assert.equal(ok(await ctx.api.put(path, { phone: "0321 7654321" })).phone, "03217654321");
        assert.equal(ok(await ctx.api.put(path, { address: "Street 1" })).phone, "03217654321", "an old app does not remove it");
        assert.equal(ok(await ctx.api.get("/branches")).find((b) => b._id === made._id).phone, "03217654321");
        assert.equal(ok(await ctx.api.get(path)).phone, "03217654321");
        for (const empty of ["", null]) {
            ok(await ctx.api.put(path, { phone: "03217654321" }));
            assert.equal(ok(await ctx.api.put(path, { phone: empty })).phone, null);
        }
        ok(await ctx.api.put(path, { phone: "" }));

        const plain = ok(await ctx.api.post("/branches", { name: "No phone", phone: "" }), 201);
        assert.ok(!("phone" in plain));
        ok(await ctx.api.post("/branches", { name: "Old app", address: "" }), 201);
    });

    const STORED = {
        "0300 1234567": "03001234567", "+92 300-1234567": "03001234567", "923001234567": "03001234567",
        "042-35761234": "04235761234", "051 1234567": "0511234567", "+92 21 34567890": "02134567890",
        "0092 51 1234567": "0511234567", "92511234567": "0511234567", "(0992) 123456": "0992123456", "05822-123456": "05822123456",
        "021-111-222-333": "021111222333", "+92 (21) 111-222-333": "021111222333", "0992 111 222 333": "0992111222333",
        "111 222 333": "111222333", "+92 111 222 333": "111222333",
    };
    const REFUSED = ["12345", "35761234", "042-3576123", "021 345678901", "051 12345", "0300 123456", "0300 111 222 333",
        "015 1234567", "111 222 33", "111 222 3334", "112 222 333", "+1 212 5551234", "+92 042 35761234", "042-35761234 ext 5", "shop"];

    test("a mobile, landline or UAN number is stored as its digits; anything else is refused", () => {
        for (const [typed, stored] of Object.entries(STORED)) {
            assert.equal(normalizePkPhone(typed), stored, typed);
            assert.equal(normalizePkPhone(stored), stored, "the stored form is accepted again");
            assert.equal(normalizePkMobile(typed), stored.startsWith("03") ? stored : null, `mobile only: ${typed}`);
        }
        for (const typed of [...REFUSED, "", null, undefined]) assert.equal(normalizePkPhone(typed), null, String(typed));
    });

    test("a branch takes landline and UAN on create and edit; customers stay mobile only", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches: 5 } });
        const made = ok(await ctx.api.post("/branches", { name: "Gulberg", phone: "042-35761234" }), 201);
        assert.equal(made.phone, "04235761234");
        const path = `/branches/${made._id}`;
        assert.equal(ok(await ctx.api.put(path, { phone: "021-111-222-333" })).phone, "021111222333");
        assert.equal(ok(await ctx.api.put(path, { phone: "111 222 333" })).phone, "111222333");
        for (const res of [await ctx.api.post("/branches", { name: "Bad", phone: "042-3576123" }), await ctx.api.put(path, { phone: "042-3576123" })]) {
            assert.equal(res.status, 400);
            assert.match(res.body.errors.phone, /mobile, landline or UAN/);
        }
        const person = await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Kamran", phone: "042-35761234" });
        assert.deepEqual([person.status, person.body.errors.phone], [400, PHONE_MESSAGE]);
    });

    test("the Counter catalog has the branch, also in a refresh", async () => {
        const ctx = await seedOrg();
        const get = async (api, q = "") => ok(await api.get(`/pos/catalog?branchId=${id(ctx.branch)}${q}`));
        assert.deepEqual((await get(ctx.api)).branch, { name: "Main Branch", address: null, phone: null });
        ok(await ctx.api.put(`/branches/${id(ctx.branch)}`, { phone: "03001234567", address: "Mall Road" }));
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const d = await get(cashier.api, `&since=${new Date().toISOString()}`);
        assert.deepEqual(d.branch, { name: "Main Branch", address: "Mall Road", phone: "03001234567" });
        assert.equal(d.branchId, id(ctx.branch));
    });
});

describe("balance on a receipt", () => {
    const sell = (api, s, branch, paid = 0, headers = {}, extra = {}) =>
        api.post("/sales", { ...credit(branch._id, s.cust._id, [line(s.item._id, 2, 100)], paid), ...extra }, headers);

    test("a sale answers the balance; a repeat answers the balance now, with its time", async () => {
        const s = await shop(1000);
        const { ctx, cust } = s;
        const headers = key();
        let since = Date.now();
        const first = ok(await sell(ctx.api, s, ctx.branch, 50, headers), 201);
        hasBalance(first, 1150, since);
        await paymentAt(ctx, cust._id, ctx.branch._id, 650);
        since = Date.now();
        const again = ok(await sell(ctx.api, s, ctx.branch, 50, headers));
        assert.equal(again._id, first._id);
        hasBalance(again, 500, since);

        const paidCash = { ...cash(ctx.branch._id, [line(s.item._id, 1, 100)]), customerId: id(cust) };
        hasBalance(ok(await ctx.api.post("/sales", paidCash), 201), 500, since);
        noBalance(ok(await ctx.api.post("/sales", cash(ctx.branch._id, [line(s.item._id, 1, 100)])), 201));
        noBalance(ok(await sell(ctx.api, s, ctx.branch, 0, key(), { offline: true, soldAt: new Date().toISOString() }), 201));
    });

    test("GET /sales/:id: branch, seller and, for a credit sale, the balance now", async () => {
        const s = await shop(1000);
        const { ctx, cust } = s;
        ok(await ctx.api.put(`/branches/${id(ctx.branch)}`, { phone: "03001234567", address: "Mall Road" }));
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const sale = ok(await sell(cashier.api, s, ctx.branch), 201);
        await paymentAt(ctx, cust._id, ctx.branch._id, 700);
        for (const api of [ctx.api, cashier.api]) {
            const since = Date.now();
            const d = ok(await api.get(`/sales/${sale._id}`));
            assert.deepEqual(d.branchId, { _id: id(ctx.branch), name: "Main Branch", address: "Mall Road", phone: "03001234567" });
            assert.deepEqual([d.createdBy.firstName, d.createdBy.lastName], ["cashier", "Test"]);
            assert.deepEqual(Object.keys(d.customerId).sort(), ["_id", "address", "name", "phone"], "the customer has no balance fields");
            hasBalance(d, 500, since);
        }
        const paidCash = ok(await ctx.api.post("/sales",
            { ...cash(ctx.branch._id, [line(s.item._id, 1, 100)]), customerId: id(cust) }), 201);
        noBalance(ok(await ctx.api.get(`/sales/${paidCash._id}`)));
    });

    test("a return answers the balance left, also on a repeat, and never without a customer", async () => {
        const s = await shop(1000);
        const { ctx, cust } = s;
        const sale = ok(await sell(ctx.api, s, ctx.branch), 201);
        const headers = key();
        const back = (saleId, h) => ctx.api.post(`/sales/${saleId}/returns`, { items: [{ itemId: id(s.item), quantity: 1 }] }, h);
        let since = Date.now();
        const first = ok(await back(sale._id, headers), 201);
        assert.equal(first.creditApplied, 100);
        hasBalance(first, 1100, since);
        await paymentAt(ctx, cust._id, ctx.branch._id, 100);
        since = Date.now();
        hasBalance(ok(await back(sale._id, headers)), 1000, since);
        const walkIn = ok(await ctx.api.post("/sales", cash(ctx.branch._id, [line(s.item._id, 1, 100)])), 201);
        noBalance(ok(await back(walkIn._id, key()), 201));
    });

    test("a payment repeats with the balance now and its time", async () => {
        const { ctx, cust } = await shop(1000);
        const headers = key();
        const body = { customerId: id(cust), branchId: id(ctx.branch), amount: 100 };
        const check = (d, balance, since) => hasBalance({ ...d, customerBalanceNow: d.currentBalance }, balance, since);
        let since = Date.now();
        check(ok(await ctx.api.post("/payments", body, headers), 201), 900, since);
        await paymentAt(ctx, cust._id, ctx.branch._id, 300);
        since = Date.now();
        check(ok(await ctx.api.post("/payments", body, headers)), 600, since);
    });

    test("rights: customers.view or payments.viewLedger, for customers of the own branch", async () => {
        const s = await shop(1000);
        const { ctx, b2 } = s;
        const mine = await staffUser(ctx, "manager", ctx.branch._id);
        const other = await staffUser(ctx, "manager", b2._id);
        const answers = async (who, branch) => {
            const sale = ok(await sell(who.api, s, branch), 201);
            return [sale, ok(await who.api.get(`/sales/${sale._id}`)),
                ok(await who.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: id(s.item), quantity: 1 }] }), 201)];
        };
        for (const d of await answers(other, b2)) noBalance(d); // the customer belongs to the main branch

        for (const [customers, payments, sees] of [[true, false, true], [false, true, true], [false, false, false]]) {
            await M("Permission").deleteMany({ organizationId: ctx.org._id });
            await allow(ctx, "manager", { customers: { view: customers }, payments: { viewLedger: payments } });
            for (const d of await answers(mine, ctx.branch)) {
                if (sees) assert.equal(typeof d.customerBalanceNow, "number"); else noBalance(d);
            }
        }
    });

    test("a sale kept in another branch does not show the balance, offline or repeated online", async () => {
        const s = await shop(1000);
        const { ctx, b2 } = s;
        const moved = await staffUser(ctx, "cashier", b2._id);
        await M("User").updateOne({ _id: moved.user._id }, { $set: { branchId: ctx.branch._id } });
        const token = jwt.sign({ id: moved.user._id, role: "cashier", organizationId: ctx.org._id, branchId: ctx.branch._id },
            process.env.ACCESS_SECRET, { expiresIn: "1h" });
        // Now in the customer's own branch, so only the sale's branch hides it.
        const auth = { Authorization: `Bearer ${token}` };
        const offline = { offline: true, soldAt: new Date().toISOString() };
        const kept = ok(await sell(moved.api, s, b2, 0, { ...key(), ...auth }, offline), 201);
        assert.deepEqual(kept.reviewReasons, ["other_branch"]);
        noBalance(kept);

        const offlineKey = { ...key(), ...auth };
        ok(await sell(moved.api, s, b2, 0, offlineKey, offline), 201);
        for (const extra of [offline, {}]) {
            const repeat = ok(await sell(moved.api, s, b2, 0, offlineKey, extra));
            assert.equal(repeat.branchId, id(b2));
            noBalance(repeat);
        }
    });

    test("a balance that cannot be read never fails a saved sale", async (t) => {
        const s = await shop(1000);
        t.mock.method(console, "error", () => {});
        const Customer = M("Customer");
        const findOne = Customer.findOne;
        t.mock.method(Customer, "findOne", function (filter, ...rest) {
            const q = findOne.call(this, filter, ...rest);
            const select = q.select;
            q.select = function (f) { if (f === "currentBalance") throw new Error("connection lost"); return select.call(this, f); };
            return q;
        });
        noBalance(ok(await sell(s.ctx.api, s, s.ctx.branch), 201));
    });
});
