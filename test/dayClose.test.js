// Phase 5A: day close (counting the cash drawer per branch per local day).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, saleAt, customer, line, cash, credit } from "./reportFixtures.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

/**
 * Today at the main branch:
 *   cash sale 2 × 150 = 300            → cashSales +300
 *   credit sale 3 × 150 = 450, 100 paid up front → cashSales +100
 *   return 1 unit of the cash sale     → cashRefunds 150
 *   customer payment 50                → customerPaymentsCash 50
 * expected = 400 − 150 + 50 = 300.
 * Noise that must not count: a sale yesterday, a payment at the other branch,
 * a credit return (no cash out), an old-style up-front payment entry.
 */
async function busyDay() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, A._id, 30, 100);
    const cust = await customer(ctx, ctx.branch._id, "Credit Buyer");
    const cust2 = await customer(ctx, b2._id, "Other Buyer", 500);

    const cashSale = await saleAt(ctx, cash(ctx.branch, [line(A._id, 2, 150)]));
    const creditSale = await saleAt(ctx, credit(ctx.branch, cust._id, [line(A._id, 3, 150)], 100));
    const ret = await ctx.api.post(`/sales/${cashSale._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }] });
    assert.equal(ret.status, 201, ret.body.message);
    const creditRet = await ctx.api.post(`/sales/${creditSale._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }] });
    assert.equal(creditRet.status, 201, creditRet.body.message);
    assert.equal(creditRet.body.data.cashRefund, 0);
    const pay = await ctx.api.post("/payments", { customerId: id(cust), branchId: id(ctx.branch), amount: 50 });
    assert.equal(pay.status, 201, pay.body.message);

    const today = todayLocal();
    const yesterday = addDays(today, -1);
    // A sale yesterday (local noon) — not today.
    await saleAt(ctx, cash(ctx.branch, [line(A._id, 1, 150)]), new Date(localMidnight(yesterday).getTime() + 12 * 3600e3));
    // Payment at the other branch — not this branch's drawer.
    const pay2 = await ctx.api.post("/payments", { customerId: id(cust2), branchId: id(b2), amount: 70 });
    assert.equal(pay2.status, 201, pay2.body.message);
    // An up-front payment entry written before `atSale` existed.
    await M("LedgerEntry").create({
        organizationId: ctx.org._id, branchId: ctx.branch._id, customerId: cust._id,
        type: "payment", amount: 999, balanceAfter: 0, referenceSaleId: creditSale._id,
        note: "Partial payment at time of sale", createdBy: ctx.admin._id,
    });

    return { ctx, b2, A, today, yesterday };
}

describe("day close", () => {
    test("expected cash: cash sales + up-front credit payments − cash refunds + customer payments", async () => {
        const { ctx, b2, today } = await busyDay();
        const res = await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`);
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.date, today);
        assert.equal(d.expectedCash, 300);
        assert.deepEqual(d.breakdown, {
            cashSales: 400, cashRefunds: 150, customerPaymentsCash: 50,
            expensesPaid: 0, supplierPayments: 0, salaryPayments: 0, expensesPaidCash: 0, movesIn: 0, movesOut: 0, paymentsUndone: 0,
            // Money accounts (Phase 1): nothing went to another account.
            notInDrawer: { sales: 0, customerPayments: 0, refunds: 0, expenses: 0, supplierPayments: 0, salary: 0, paymentsUndone: 0 },
        });
        assert.equal(d.expensesIncluded, true);
        assert.equal(d.detail.cashSalesFull, 300);
        assert.equal(d.detail.creditSalesUpfront, 100);
        assert.equal(d.detail.customerPaymentCount, 1);

        const other = await ctx.api.get(`/day-close/expected?branchId=${id(b2)}&date=${today}`);
        assert.equal(other.body.data.expectedCash, 70);

        const tomorrow = await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}&date=${addDays(today, 1)}`);
        assert.equal(tomorrow.status, 400);
        assert.equal((await ctx.api.get("/day-close/expected")).status, 400, "owner must pass branchId");
    });

    test("close stores counted cash and the difference; the same day twice → 409; immutable", async () => {
        const { ctx, today } = await busyDay();
        const res = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 280, note: "Short 20" });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.date, today);
        assert.equal(res.body.data.expectedCash, 300);
        assert.equal(res.body.data.countedCash, 280);
        assert.equal(res.body.data.difference, -20);
        assert.equal(res.body.data.breakdown.customerPaymentsCash, 50);

        const twice = await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: today, countedCash: 300 });
        assert.equal(twice.status, 409);
        const future = await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: addDays(today, 1), countedCash: 0 });
        assert.equal(future.status, 400);
        const bad = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: -5 });
        assert.equal(bad.status, 400);

        const DayClose = M("DayClose");
        await assert.rejects(() => DayClose.updateOne({ organizationId: ctx.org._id }, { $set: { countedCash: 300 } }), /immutable/);
        await assert.rejects(() => DayClose.deleteMany({ organizationId: ctx.org._id }), /immutable/);
        const doc = await DayClose.findOne({ organizationId: ctx.org._id });
        doc.countedCash = 300;
        await assert.rejects(() => doc.save(), /immutable/);
    });

    test("list: closes of the month and past days with sales not closed", async () => {
        const { ctx, b2, today, yesterday } = await busyDay();
        assert.equal((await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 300 })).status, 201);

        const month = yesterday.slice(0, 7);
        const res = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}&month=${month}`);
        assert.equal(res.status, 200, res.body.message);
        assert.deepEqual(res.body.data.unclosedDays.map((u) => [u.date, u.branchId, u.saleCount]), [[yesterday, id(ctx.branch), 1]]);
        if (today.slice(0, 7) === month) {
            assert.deepEqual(res.body.data.closes.map((c) => c.date), [today]);
            assert.equal(res.body.data.closes[0].closedBy.name, "Owner Test");
        }

        // Closing yesterday clears it.
        const y = await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: yesterday, countedCash: 150 });
        assert.equal(y.status, 201, y.body.message);
        assert.equal(y.body.data.expectedCash, 150);
        const after = await ctx.api.get(`/day-close?month=${month}`); // owner, all branches
        assert.deepEqual(after.body.data.unclosedDays, []);

        assert.equal((await ctx.api.get(`/day-close?branchId=${id(b2)}&month=2026-13`)).status, 400);
    });

    test("cashier closes and views their own branch only; manager too", async () => {
        const { ctx, b2 } = await busyDay();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const manager = await staffUser(ctx, "manager", b2._id);

        const exp = await cashier.api.get("/day-close/expected");
        assert.equal(exp.status, 200, exp.body.message);
        assert.equal(exp.body.data.expectedCash, 300);
        assert.equal((await cashier.api.get(`/day-close/expected?branchId=${id(b2)}`)).status, 403);
        assert.equal((await cashier.api.post("/day-close", { branchId: id(b2), countedCash: 70 })).status, 403);

        const closed = await cashier.api.post("/day-close", { countedCash: 300 });
        assert.equal(closed.status, 201, closed.body.message);
        assert.equal(closed.body.data.difference, 0);
        assert.equal(closed.body.data.branchId, id(ctx.branch));

        const list = await cashier.api.get("/day-close");
        assert.equal(list.status, 200, list.body.message);
        assert.equal(list.body.data.branchId, id(ctx.branch));

        const m = await manager.api.post("/day-close", { countedCash: 70 });
        assert.equal(m.status, 201, m.body.message);
        assert.equal(m.body.data.branchId, id(b2));

        await M("Permission").create({
            organizationId: ctx.org._id, role: "cashier", userId: null, permissions: { dayClose: { close: false } },
        });
        const refused = await cashier.api.post("/day-close", { countedCash: 1 });
        assert.equal(refused.status, 403);
    });
});
