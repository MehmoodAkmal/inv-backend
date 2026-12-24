// Phase 1, urgent small fixes (plans/review-conclusion.md):
//  - SEC-S1: a paid-in-full sale 1 paisa per line below the server's total
//  - SEC-S3: GET /employees needs "salary: view" and is locked to the branch
//  - PERF-P2: the Customers list reads only this shop's ledger, through the index
//  - PERF-P3/N5: statement order, and the newest entries for `limit` without `page`
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, addBranch, staffUser } from "./helpers.js";
import { M, id, customer, line } from "./reportFixtures.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { lineAmount } from "../src/utils/quantity.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `phase1-${Date.now()}-${++n}` });
const oid = (x) => new mongoose.Types.ObjectId(id(x));

/** The Counter's own sum (frontend cartMath.js), kept as it is on purpose. */
const counterLine = (qty, price) => Math.round(qty * price * 100) / 100;

async function shop({ price = 145, books = false } = {}) {
    const ctx = await seedOrg();
    if (books) {
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id,
            openingLines: [
                { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
            ],
        });
    }
    const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", costPrice: 100, sellingPrice: price });
    const mill = await ctx.api.post("/suppliers", { name: "Sugar Mill" });
    const stocked = await ctx.api.post("/stock/add", {
        itemId: sugar._id, branchId: id(ctx.branch), quantity: 50, costPrice: 100, supplierId: mill.body.data._id,
    });
    assert.equal(stocked.status, 201, stocked.body.message);
    return { ctx, sugar };
}
const cashBody = (ctx, items, amountPaid, extra = {}) =>
    ({ branchId: id(ctx.branch), paymentType: "cash", items, amountPaid, ...extra });

describe("SEC-S1: 1 paisa per line", () => {
    test("the two sums differ by 0 or 1 paisa a line, the Counter never above the server", () => {
        assert.equal(counterLine(0.235, 145), 34.07);
        assert.equal(lineAmount(0.235, 145), 34.08);
        const gaps = new Set();
        for (const price of [145, 150, 155, 185, 275, 325, 19.99]) {
            for (let g = 1; g <= 3000; g += 1) {
                gaps.add(Math.round(lineAmount(g / 1000, price) * 100) - Math.round(counterLine(g / 1000, price) * 100));
            }
        }
        assert.deepEqual([...gaps].sort(), [0, 1]);
    });

    for (const offline of [false, true]) {
        const mode = offline ? "offline" : "online";
        test(`${mode}: 0.235 x 145 paid 34.07 is saved as 34.08 paid, with no flag; day close and books agree`, async () => {
            const { ctx, sugar } = await shop({ books: true });
            const headers = key();
            const body = cashBody(ctx, [line(sugar._id, 0.235, 145)], 34.07, offline ? { offline: true } : {});
            const res = await ctx.api.post("/sales", body, headers);
            assert.equal(res.status, 201, res.body.message);
            const s = await M("Sale").findById(res.body.data._id).lean();
            assert.equal(s.subtotal, 34.08);
            assert.equal(s.totalAmount, 34.08);
            assert.equal(s.amountPaid, 34.08);
            assert.equal(s.balanceDue, 0);
            assert.equal(Boolean(s.needsReview), false);
            assert.deepEqual(s.reviewReasons ?? [], []);

            const replay = await ctx.api.post("/sales", body, headers);
            assert.equal(replay.status, 200);
            assert.equal(replay.body.data._id, res.body.data._id);
            assert.equal(replay.body.data.amountPaid, 34.08);
            assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 1);

            const exp = await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`);
            assert.equal(exp.body.data.breakdown.cashSales, 34.08);
            assert.equal(exp.body.data.expectedCash, 34.08);

            const entry = await M("JournalEntry").findOne({ organizationId: ctx.org._id, sourceType: "sale" }).lean();
            assert.ok(entry, "posted");
            assert.ok(entry.lines.some((l) => l.debit === 34.08), "34.08 into the drawer");
            assert.equal((await ledgerState(ctx.org._id)).total("ar"), 0);
            await assertLedgerInvariants(ctx.org._id);
        });

        test(`${mode}: 2 paisa short on one line, and 1 paisa too much, are refused`, async () => {
            const { ctx, sugar } = await shop();
            const extra = offline ? { offline: true } : {};
            for (const paid of [34.06, 34.09]) {
                const res = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 0.235, 145)], paid, extra), key());
                assert.equal(res.status, 400);
                assert.equal(res.body.message, `Cash sales require full payment. Expected 34.08, received ${paid}`);
                assert.deepEqual(Object.keys(res.body.errors), ["amountPaid"]);
            }
            assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 0);
        });

        test(`${mode}: three weighed lines may be 3 paisa short, not 4`, async () => {
            const { ctx, sugar } = await shop();
            const extra = offline ? { offline: true } : {};
            const items = [1, 2, 3].map(() => line(sugar._id, 0.235, 145)); // 102.24 on the server
            const ok = await ctx.api.post("/sales", cashBody(ctx, items, 102.21, extra), key());
            assert.equal(ok.status, 201, ok.body.message);
            assert.equal(ok.body.data.amountPaid, 102.24);
            assert.equal(ok.body.data.balanceDue, 0);
            const bad = await ctx.api.post("/sales", cashBody(ctx, items, 102.2, extra), key());
            assert.equal(bad.status, 400);
        });
    }

    test("with a discount: the gap is still accepted and the discount is kept as sent", async () => {
        const { ctx, sugar } = await shop();
        const res = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 0.235, 145)], 33.07, { discount: 1 }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.discount, 1);
        assert.equal(res.body.data.totalAmount, 33.08);
        assert.equal(res.body.data.amountPaid, 33.08);
    });

    test("paying nothing online is still refused when the total is 1 paisa (no free sale)", async () => {
        const { ctx, sugar } = await shop();
        const body = cashBody(ctx, [line(sugar._id, 0.235, 145)], 0, { discount: 34.07 });
        assert.equal((await ctx.api.post("/sales", body)).status, 400);
        // Offline it already happened: kept, and flagged for a non-owner as before.
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const off = await cashier.api.post("/sales", { ...body, offline: true }, key());
        assert.equal(off.status, 201, off.body.message);
        assert.equal(off.body.data.balanceDue, 0);
        assert.ok(off.body.data.reviewReasons.includes("discount_high"));
    });

    test("a cash sale with a customer and another money account: no debt, the account gets 34.08", async () => {
        const { ctx, sugar } = await shop();
        const cust = await customer(ctx, ctx.branch._id, "Walk In Ali", 100);
        const acc = await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
        assert.equal(acc.status, 201, acc.body.message);
        const res = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 0.235, 145)], 34.07,
            { customerId: id(cust), moneyAccountId: id(acc.body.data) }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal((await M("Customer").findById(cust._id).lean()).currentBalance, 100);
        assert.equal(await M("LedgerEntry").countDocuments({ customerId: cust._id }), 0);
        const exp = (await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`)).body.data;
        assert.equal(exp.breakdown.cashSales, 0);
        assert.equal(exp.breakdown.notInDrawer.sales, 34.08);
    });

    test("a full return refunds exactly what was recorded as paid", async () => {
        const { ctx, sugar } = await shop({ books: true });
        const s = (await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 0.235, 145)], 34.07))).body.data;
        const ret = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: sugar._id, quantity: 0.235 }] });
        assert.equal(ret.status, 201, ret.body.message);
        assert.equal(ret.body.data.totalRefund, 34.08);
        assert.equal(ret.body.data.cashRefund, 34.08);
        const after = await M("Sale").findById(s._id).lean();
        assert.equal(after.balanceDue, 0);
        assert.equal(after.returnStatus, "full");
        assert.equal((await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`)).body.data.expectedCash, 0);
        await assertLedgerInvariants(ctx.org._id);
    });

    test("credit: paid in full by the Counter's sum leaves no 0.01 debt", async () => {
        const { ctx, sugar } = await shop({ books: true });
        const cust = await customer(ctx, ctx.branch._id, "Pays All");
        const res = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 0.235, 145)], 34.07,
            { paymentType: "credit", customerId: id(cust) }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.amountPaid, 34.08);
        assert.equal(res.body.data.balanceDue, 0);
        assert.equal((await M("Customer").findById(cust._id).lean()).currentBalance, 0);
        const entries = await M("LedgerEntry").find({ customerId: cust._id }).sort({ _id: 1 }).lean();
        assert.deepEqual(entries.map((e) => [e.type, e.amount, e.balanceAfter]), [["sale", 34.08, 34.08], ["payment", 34.08, 0]]);
        await assertLedgerInvariants(ctx.org._id);
    });

    test("credit: real credit and part payments are unchanged, even 1 paisa short", async () => {
        const { ctx, sugar } = await shop();
        const cust = await customer(ctx, ctx.branch._id, "Udhaar");
        const credit = async (qty, paid) => {
            const res = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, qty, 145)], paid,
                { paymentType: "credit", customerId: id(cust) }));
            assert.equal(res.status, 201, res.body.message);
            return [res.body.data.amountPaid, res.body.data.balanceDue];
        };
        assert.deepEqual(await credit(0.235, 0), [0, 34.08]);
        assert.deepEqual(await credit(0.235, 20), [20, 14.08]);
        assert.deepEqual(await credit(0.235, 34.06), [34.06, 0.02]);
        assert.deepEqual(await credit(1, 144.99), [144.99, 0.01]); // both sums are 145: a real part payment
        assert.equal((await M("Customer").findById(cust._id).lean()).currentBalance, 48.19);
    });
});

describe("SEC-S3: GET /employees", () => {
    async function team() {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "B2");
        const add = async (branchId, name) => {
            const res = await ctx.api.post("/employees", { branchId: id(branchId), name, monthlySalary: 30000 });
            assert.equal(res.status, 201, res.body.message);
        };
        await add(ctx.branch, "Ali (Lahore)");
        await add(ctx.branch, "Bilal");
        await add(b2, "Other Branch Guy");
        return { ctx, b2 };
    }
    const names = (res) => {
        assert.equal(res.status, 200, res.body.message);
        return res.body.data.map((e) => e.name);
    };

    test("a manager sees only their own branch, whatever branchId they send", async () => {
        const { ctx, b2 } = await team();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        assert.deepEqual(names(await mgr.api.get("/employees")), ["Ali (Lahore)", "Bilal"]);
        assert.deepEqual(names(await mgr.api.get(`/employees?branchId=${id(b2)}&includeInactive=true`)), ["Ali (Lahore)", "Bilal"]);
    });

    test("without salary: view a manager gets 403; a cashier is still refused", async () => {
        const { ctx } = await team();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const off = await ctx.api.put(`/permissions/users/${mgr.user._id}`, { permissions: { salary: { view: false } } });
        assert.equal(off.status, 200, off.body.message);
        const res = await mgr.api.get("/employees");
        assert.equal(res.status, 403);
        assert.equal(res.body.data, undefined);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await cashier.api.get("/employees")).status, 403);
    });

    test("a manager with no branch gets no employees", async () => {
        const { ctx } = await team();
        const mgr = await staffUser(ctx, "manager", null);
        const res = await mgr.api.get("/employees");
        assert.equal(res.status, 400);
        assert.equal(res.body.data, undefined);
    });

    test("the owner still sees every branch, can filter, and search is plain text", async () => {
        const { ctx, b2 } = await team();
        assert.equal(names(await ctx.api.get("/employees")).length, 3);
        assert.deepEqual(names(await ctx.api.get(`/employees?branchId=${id(b2)}`)), ["Other Branch Guy"]);
        assert.deepEqual(names(await ctx.api.get(`/employees?search=${encodeURIComponent("ali (")}`)), ["Ali (Lahore)"]);
        assert.deepEqual(names(await ctx.api.get(`/employees?search=${encodeURIComponent(".*")}`)), []);
    });
});

/** Entries written straight to the collection, for long statements. */
async function insertEntries(ctx, cust, rows) {
    const docs = rows.map(({ _id, ...r }) => ({
        _id: _id ?? new mongoose.Types.ObjectId(),
        organizationId: oid(ctx.org), branchId: oid(ctx.branch), customerId: oid(cust),
        type: "sale", amount: 1, balanceAfter: 0, referenceSaleId: null, note: null,
        createdBy: oid(ctx.admin), updatedAt: r.createdAt, ...r,
    }));
    await M("LedgerEntry").collection.insertMany(docs);
    return docs;
}

describe("PERF-P2: Customers list", () => {
    test("the real last activity date comes back, a write-off is not activity", async () => {
        const ctx = await seedOrg();
        const cust = await customer(ctx, ctx.branch._id, "Has Entries");
        await insertEntries(ctx, cust, [
            { createdAt: new Date("2026-02-01T10:00:00Z") },
            { createdAt: new Date("2026-03-05T11:30:00Z"), type: "payment" },
            { createdAt: new Date("2026-04-01T10:00:00Z"), type: "writeoff" },
        ]);
        for (const url of ["/customers", "/customers?page=1&limit=20"]) {
            const res = await ctx.api.get(url);
            assert.equal(res.status, 200, res.body.message);
            const row = res.body.data.find((c) => c._id === id(cust));
            assert.equal(row.lastTransactionDate, "2026-03-05T11:30:00.000Z");
        }
    });

    test("the query the endpoint runs uses the { organizationId, customerId, createdAt } index", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const cust = await customer(ctx, ctx.branch._id, "Mine");
        const theirs = await customer(other, other.branch._id, "Theirs");
        const at = (i) => ({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) });
        await insertEntries(ctx, cust, Array.from({ length: 25 }, (_, i) => at(i)));
        await insertEntries(other, theirs, Array.from({ length: 300 }, (_, i) => at(i)));

        // Catch the pipeline the endpoint really sends, then explain it.
        const LedgerEntry = M("LedgerEntry");
        const original = LedgerEntry.aggregate;
        let pipeline;
        LedgerEntry.aggregate = function (p, ...rest) { pipeline = p; return original.call(this, p, ...rest); };
        try {
            assert.equal((await ctx.api.get("/customers?page=1&limit=20")).status, 200);
        } finally {
            LedgerEntry.aggregate = original;
        }
        const plan = await LedgerEntry.collection.aggregate(pipeline).explain("executionStats");
        const text = JSON.stringify(plan);
        assert.ok(text.includes('"organizationId_1_customerId_1_createdAt_-1"'), "the existing index");
        assert.ok(!text.includes("COLLSCAN"), "no full scan");
        const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
        assert.equal(stats.totalDocsExamined, 25, "only this customer's entries are read");
    });
});

describe("PERF-P3 / N5: customer statement", () => {
    const ids = (res) => {
        assert.equal(res.status, 200, res.body.message);
        return res.body.data.entries.map((e) => e._id);
    };

    test("250 entries: limit alone gives the newest 200 in date order, page works as before", async () => {
        const ctx = await seedOrg();
        const cust = await customer(ctx, ctx.branch._id, "Long Khata", 500);
        const docs = await insertEntries(ctx, cust, Array.from({ length: 250 }, (_, i) => (
            { createdAt: new Date(Date.UTC(2026, 0, 1, i)), amount: i + 1 })));
        const all = docs.map((d) => String(d._id));
        const url = `/payments/customer/${id(cust)}`;

        const old = await ctx.api.get(`${url}?limit=200`);
        assert.deepEqual(ids(old), all.slice(50));
        assert.deepEqual(old.body.pagination, { total: 250, page: 1, limit: 200, totalPages: 2 });
        assert.equal(old.body.data.customer.openingBalance, 500);
        assert.equal(old.body.data.customer.currentBalance, 500);

        assert.deepEqual(ids(await ctx.api.get(`${url}?limit=200&page=1`)), all.slice(0, 200));
        assert.deepEqual(ids(await ctx.api.get(`${url}?limit=200&page=2`)), all.slice(200));
        assert.deepEqual(ids(await ctx.api.get(url)), all.slice(0, 20), "no limit and no page: as before");
        // Dates still filter; the newest of the range are given.
        const range = await ctx.api.get(`${url}?limit=5&startDate=2026-01-01T00:00:00Z&endDate=2026-01-02T00:00:00Z`);
        // A full time is that exact moment (Phase 8), not the end of that day.
        const inRange = docs.filter((d) => d.createdAt <= new Date("2026-01-02T00:00:00Z"));
        assert.equal(range.body.pagination.total, inRange.length);
        assert.deepEqual(ids(range), inRange.slice(-5).map((d) => String(d._id)));
    });

    test("a short statement with limit alone is complete and in date order", async () => {
        const ctx = await seedOrg();
        const cust = await customer(ctx, ctx.branch._id, "Short Khata");
        const docs = await insertEntries(ctx, cust, [1, 2, 3].map((d) => ({ createdAt: new Date(Date.UTC(2026, 0, d)) })));
        assert.deepEqual(ids(await ctx.api.get(`/payments/customer/${id(cust)}?limit=200`)), docs.map((d) => String(d._id)));
    });

    test("entries with the same time are ordered by _id, so pages never repeat or skip one", async () => {
        const ctx = await seedOrg();
        const cust = await customer(ctx, ctx.branch._id, "Same Second");
        const createdAt = new Date("2026-01-01T10:00:00Z");
        const made = Array.from({ length: 9 }, () => ({ _id: new mongoose.Types.ObjectId(), createdAt }));
        await insertEntries(ctx, cust, [...made].reverse());
        const want = made.map((d) => String(d._id));
        const url = `/payments/customer/${id(cust)}`;
        const got = [];
        for (const page of [1, 2, 3]) got.push(...ids(await ctx.api.get(`${url}?limit=3&page=${page}`)));
        assert.deepEqual(got, want);
        assert.deepEqual(ids(await ctx.api.get(`${url}?limit=4`)), want.slice(-4));
    });

    test("a late offline sale is placed at its own time, and openingBalance plus the entries is the balance", async () => {
        const { ctx, sugar } = await shop();
        const cust = await customer(ctx, ctx.branch._id, "Late Sale", 1000);
        const pay = await ctx.api.post("/payments", { customerId: id(cust), branchId: id(ctx.branch), amount: 300 });
        assert.equal(pay.status, 201, pay.body.message);
        const soldAt = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
        const late = await ctx.api.post("/sales", cashBody(ctx, [line(sugar._id, 2, 145)], 90,
            { paymentType: "credit", customerId: id(cust), offline: true, soldAt }), key());
        assert.equal(late.status, 201, late.body.message);

        const res = await ctx.api.get(`/payments/customer/${id(cust)}?limit=200&page=1`);
        assert.deepEqual(res.body.data.entries.map((e) => [e.type, e.amount]), [["sale", 290], ["payment", 90], ["payment", 300]]);
        const c = res.body.data.customer;
        const sum = res.body.data.entries.reduce((s, e) => s + (e.type === "sale" ? e.amount : -e.amount), c.openingBalance);
        assert.equal(sum, 900);
        assert.equal(c.currentBalance, 900);
    });
});
