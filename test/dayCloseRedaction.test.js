// QA fix E2 (item 38): a cashier (no suppliers.view / salary.view) sees supplier
// payments and salaries folded into breakdown.otherPaidOut on every day-close
// response. expectedCash and the stored documents stay the same.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser } from "./helpers.js";
import { M, id, saleAt, line, cash } from "./reportFixtures.js";
import { todayLocal } from "../src/utils/period.js";
import { redactMoneyOut } from "../src/utils/dayCloseRedaction.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `redact-${Date.now()}-${++keyN}` });

/** Sale 1000, expense 100, supplier 200 + 50 at stock in, salary 300 => expected 350 (drawer). */
async function day() {
    const ctx = await seedOrg();
    const today = todayLocal();
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
    await stockIn(ctx, A._id, 20, 100);
    await saleAt(ctx, cash(ctx.branch, [line(A._id, 4, 250)]));
    assert.equal((await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 100, date: today })).status, 201);
    const sup = await ctx.api.post("/suppliers", { name: "Kissan Seeds", phone: "0300-1234567", openingBalance: 5000 });
    assert.equal(sup.status, 201, sup.body.message);
    const pay = await ctx.api.post(`/suppliers/${id(sup.body.data)}/payments`, { amount: 200, branchId: id(ctx.branch) }, key());
    assert.equal(pay.status, 201, pay.body.message);
    const add = await ctx.api.post("/stock/add", {
        itemId: id(A), branchId: id(ctx.branch), quantity: 1, costPrice: 100, supplierId: id(sup.body.data), paidAmount: 50,
    });
    assert.equal(add.status, 201, add.body.message);
    const emp = await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Ali Raza", monthlySalary: 30000 });
    assert.equal(emp.status, 201, emp.body.message);
    const sal = await ctx.api.post("/salary", { employeeId: emp.body.data._id, month: today.slice(0, 7), amount: 300 });
    assert.equal(sal.status, 201, sal.body.message);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, today, cashier, manager };
}

const q = (ctx) => `branchId=${id(ctx.branch)}`;
const closeBody = (ctx, over = {}) => ({
    branchId: id(ctx.branch), countedCash: 350, openingCash: 0, leftInDrawer: 350, ...over,
});
const SEP = ["supplierPayments", "salaryPayments"];
const SEP_COUNTS = ["supplierPaymentCount", "salaryPaymentCount"];

function assertFolded(d, { other, count }) {
    for (const k of SEP) assert.equal(k in d.breakdown, false, `breakdown.${k} must be gone`);
    for (const k of SEP_COUNTS) assert.equal(k in d.detail, false, `detail.${k} must be gone`);
    for (const k of ["supplierPayments", "salary"]) assert.equal(k in d.breakdown.notInDrawer, false);
    assert.equal(d.breakdown.otherPaidOut, other);
    assert.equal(d.detail.otherPaidOutCount, count);
    assert.equal(d.breakdown.notInDrawer.otherPaidOut, 0);
}

describe("day close redaction (E2)", () => {
    test("expected: cashier gets one folded line and the same expected cash; manager and owner see the split", async () => {
        const { ctx, cashier, manager } = await day();
        const own = await ctx.api.get(`/day-close/expected?${q(ctx)}`);
        const mgr = await manager.api.get(`/day-close/expected?${q(ctx)}`);
        const csh = await cashier.api.get(`/day-close/expected?${q(ctx)}`);
        for (const r of [own, mgr, csh]) assert.equal(r.status, 200, r.body.message);

        assert.equal(own.body.data.expectedCash, 350);
        assert.equal(own.body.data.breakdown.supplierPayments, 250);
        assert.equal(own.body.data.breakdown.salaryPayments, 300);
        assert.equal("otherPaidOut" in own.body.data.breakdown, false);
        assert.deepEqual(mgr.body.data, own.body.data);

        assert.equal(csh.body.data.expectedCash, own.body.data.expectedCash);
        assertFolded(csh.body.data, { other: 550, count: 3 });
        // Everything else is identical.
        const { supplierPayments, salaryPayments, otherPaidOut, notInDrawer, ...restC } = csh.body.data.breakdown;
        const { supplierPayments: _a, salaryPayments: _b, notInDrawer: _n, ...restO } = own.body.data.breakdown;
        assert.deepEqual(restC, restO);
        assert.equal(csh.body.data.breakdown.cashSales, 1000);
        assert.equal(csh.body.data.breakdown.expensesPaid, 100);
        assert.equal(csh.body.data.detail.expenseCount, 1);
        assert.equal(csh.body.data.detail.notInDrawerCount, 0);
        const text = JSON.stringify(csh.body);
        assert.equal(/supplierPayment|salary/i.test(text), false, text);
    });

    test("close: cashier response is folded, stored document keeps the real breakdown, owner sees the split", async () => {
        const { ctx, cashier } = await day();
        const res = await cashier.api.post("/day-close", closeBody(ctx));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.expectedCash, 350);
        assert.equal(res.body.data.difference, 0);
        assertFolded(res.body.data, { other: 550, count: 3 });

        const stored = await M("DayClose").findById(res.body.data.id).lean();
        assert.equal(stored.expectedCash, 350);
        assert.equal(stored.breakdown.supplierPayments, 250);
        assert.equal(stored.breakdown.salaryPayments, 300);
        assert.equal(stored.breakdown.otherPaidOut, undefined);
        assert.equal(stored.detail.supplierPaymentCount, 2);
        assert.equal(stored.detail.salaryPaymentCount, 1);
        assert.equal(stored.detail.otherPaidOutCount, undefined);

        // Owner reads the same record with the split (month view and pending list).
        const month = await ctx.api.get(`/day-close?${q(ctx)}`);
        const row = month.body.data.closes.find((c) => c.id === res.body.data.id);
        assert.equal(row.breakdown.supplierPayments, 250);
        assert.equal(row.breakdown.salaryPayments, 300);
        const pending = await ctx.api.get("/day-close/pending");
        assert.equal(pending.body.data.closes[0].breakdown.salaryPayments, 300);
    });

    test("month view and history: cashier and manager (default has both view rights)", async () => {
        const { ctx, cashier, manager } = await day();
        const c = await cashier.api.post("/day-close", closeBody(ctx));
        assert.equal(c.status, 201, c.body.message);

        const csh = await cashier.api.get("/day-close");
        assert.equal(csh.status, 200, csh.body.message);
        assert.equal(csh.body.data.closes.length, 1);
        assertFolded(csh.body.data.closes[0], { other: 550, count: 3 });
        assert.equal(csh.body.data.closes[0].expectedCash, 350);
        assert.equal(/supplierPayment|salary/i.test(JSON.stringify(csh.body)), false);

        const mgr = await manager.api.get("/day-close");
        assert.equal(mgr.body.data.closes[0].breakdown.supplierPayments, 250);
        assert.equal(mgr.body.data.closes[0].breakdown.salaryPayments, 300);
        assert.equal(mgr.body.data.closes[0].detail.salaryPaymentCount, 1);
    });

    test("sent-back attempts are folded for a cashier too", async () => {
        const { ctx, cashier } = await day();
        const c = await cashier.api.post("/day-close", closeBody(ctx));
        assert.equal(c.status, 201);
        const rej = await ctx.api.post(`/day-close/${c.body.data.id}/reject`, { reason: "Count again" });
        assert.equal(rej.status, 200, rej.body.message);
        const again = await cashier.api.post("/day-close", closeBody(ctx));
        assert.equal(again.status, 201, again.body.message);
        assert.equal(again.body.data.attempts.length, 1);
        assertFolded(again.body.data.attempts[0], { other: 550, count: 3 });
        const stored = await M("DayClose").findById(again.body.data.id).lean();
        assert.equal(stored.attempts[0].breakdown.salaryPayments, 300);
    });

    test("owner override: a cashier with suppliers.view AND salary.view sees the split; with only one of them, folded", async () => {
        const { ctx, cashier } = await day();
        const set = (permissions) => M("Permission").findOneAndUpdate(
            { organizationId: ctx.org._id, role: "cashier", userId: cashier.user._id },
            { $set: { permissions } }, { upsert: true, returnDocument: "after" }
        );
        await set({ suppliers: { view: true } });
        const { permissionCache } = await import("../src/utils/ttlCache.js");
        permissionCache.clear?.();
        let r = await cashier.api.get(`/day-close/expected?${q(ctx)}`);
        assertFolded(r.body.data, { other: 550, count: 3 });

        await set({ suppliers: { view: true }, salary: { view: true } });
        permissionCache.clear?.();
        r = await cashier.api.get(`/day-close/expected?${q(ctx)}`);
        assert.equal(r.body.data.breakdown.supplierPayments, 250);
        assert.equal(r.body.data.breakdown.salaryPayments, 300);
        assert.equal("otherPaidOut" in r.body.data.breakdown, false);
        assert.equal(r.body.data.detail.supplierPaymentCount, 2);
    });

    test("late salary change in the month view is shown as other payment to a cashier", async () => {
        const { ctx, cashier, today } = await day();
        const c = await cashier.api.post("/day-close", closeBody(ctx));
        assert.equal(c.status, 201);
        await new Promise((r) => setTimeout(r, 20));
        await M("DayCloseChange").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, date: today, kind: "salary", action: "create",
            refId: ctx.org._id, closeId: c.body.data.id, closeStatus: "pending", amount: 40, cashEffect: -40, createdBy: ctx.admin._id,
        });
        const csh = await cashier.api.get("/day-close");
        const lc = csh.body.data.closes[0].lateChanges;
        assert.equal(lc.count, 1);
        assert.equal(lc.cashEffect, -40);
        assert.equal(lc.items[0].kind, "other_paid_out");
        const own = await ctx.api.get("/day-close");
        assert.equal(own.body.data.closes[0].lateChanges.items[0].kind, "salary");
    });
});

describe("redactMoneyOut (unit)", () => {
    const data = {
        expectedCash: 10,
        breakdown: { cashSales: 20, supplierPayments: 4.1, salaryPayments: 5.2, notInDrawer: { sales: 1, supplierPayments: 2, salary: 3 } },
        detail: { supplierPaymentCount: 1, salaryPaymentCount: 2, notInDrawerCount: 2 },
    };
    const cashierReq = { user: { role: "cashier" }, permissions: { suppliers: { view: false }, salary: { view: false } } };

    test("copy, not mutation; old closes without the fields stay without otherPaidOut", () => {
        const snap = JSON.stringify(data);
        const out = redactMoneyOut(data, cashierReq);
        assert.equal(JSON.stringify(data), snap);
        assert.equal(out.breakdown.otherPaidOut, 9.3);
        assert.equal(out.breakdown.notInDrawer.otherPaidOut, 5);
        assert.equal(out.detail.otherPaidOutCount, 3);
        assert.equal(out.detail.notInDrawerCount, 2);
        const old = redactMoneyOut({ expectedCash: 1, breakdown: { cashSales: 1 }, detail: {} }, cashierReq);
        assert.equal("otherPaidOut" in old.breakdown, false);
    });

    test("admin and missing permissions", () => {
        assert.equal(redactMoneyOut(data, { user: { role: "admin" } }), data);
        assert.equal(redactMoneyOut(data, { user: { role: "cashier" } }).breakdown.otherPaidOut, 9.3);
    });
});
