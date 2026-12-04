// Phase 4A: period reports — key numbers on a small fixture, the Karachi
// day cut, stock, product sales, customer ageing and permissions.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import {
    M, id, saleAt, returnAt, paymentAt, expense, customer, salary, line, cash, credit,
} from "./reportFixtures.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const OCT = "period=month&date=2026-10-01";

/**
 * October 2026 (Karachi time), two branches:
 *   b1: cash sale A×4 @150 (cost 400); credit sale B×5 @80 − 40 discount = 360
 *       (cost 250, 100 paid up front); return of 1 A (150, cost 100);
 *       customer payment 200; rent 300 (dated 15 Oct); salary for Oct 500.
 *   b2: cash sale A×2 @150 (cost 200, stock transferred from b1).
 *   On 31 Oct 20:30 UTC (= 1 Nov local): b1 sale B×1 @80, b2 utilities 50.
 *   Salary for Nov at b2: 200.
 */
async function octoberFixture() {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Second Branch");
    const cat2 = await M("Category").create({ organizationId: ctx.org._id, name: "Feed" });
    const A = await createItem(ctx, { name: "Alpha", costPrice: 100, sellingPrice: 150 });
    const B = await createItem(ctx, { name: "Beta", costPrice: 50, sellingPrice: 80, categoryId: id(cat2) });
    await stockIn(ctx, A._id, 20, 100);
    await stockIn(ctx, B._id, 10, 50);

    const sent = await ctx.api.post("/transfers", { fromBranchId: id(b1), toBranchId: id(b2), items: [{ itemId: A._id, quantity: 5 }] });
    assert.equal(sent.status, 201, sent.body.message);
    const rec = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 5 }] });
    assert.equal(rec.status, 200, rec.body.message);

    const cust = await customer(ctx, b1, "Credit Customer", 1000);

    const s1 = await saleAt(ctx, cash(b1, [line(A._id, 4, 150)]), "2026-10-05T07:00:00Z");
    await saleAt(ctx, credit(b1, cust._id, [line(B._id, 5, 80)], 100, 40), "2026-10-10T07:00:00Z");
    await returnAt(ctx, s1._id, [{ itemId: A._id, quantity: 1 }], "2026-10-12T07:00:00Z");
    await paymentAt(ctx, cust._id, b1, 200, "2026-10-20T07:00:00Z");
    await saleAt(ctx, cash(b2, [line(A._id, 2, 150)]), "2026-10-25T07:00:00Z");
    await expense(ctx, b1, "rent", 300, "2026-10-15");
    await salary(ctx, b1, "2026-10", 500);

    // 20:30 UTC on 31 Oct is already 1 Nov in Karachi
    await saleAt(ctx, cash(b1, [line(B._id, 1, 80)]), "2026-10-31T20:30:00Z");
    await expense(ctx, b2, "utilities", 50, "2026-10-31T20:30:00Z");
    await salary(ctx, b2, "2026-11", 200);

    return { ctx, b1, b2, A, B, cat2, cust };
}

let fx;
async function fixture() {
    if (!fx) fx = await octoberFixture();
    return fx;
}

describe("business summary", () => {
    test("October totals, net of returns, cut in Karachi time", async () => {
        const { ctx, b1, b2 } = await fixture();
        const res = await ctx.api.get(`/reports/period/business-summary?${OCT}`);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.period.label, "October 2026");
        assert.equal(res.body.compareTo.label, "September 2026");
        assert.equal(res.body.source, "live");
        assert.equal(res.body.branchId, null);

        const d = res.body.data;
        assert.equal(d.salesBeforeReturns, 1260);
        assert.equal(d.returns.amount, 150);
        assert.equal(d.netSales, 1110);
        assert.equal(d.saleCount, 3);
        assert.equal(d.averageSale, 370);
        assert.equal(d.cashSales, 750);   // 600 + 300 − 150 returned
        assert.equal(d.creditSales, 360);
        assert.equal(d.costOfGoods, 750); // 400 + 250 + 200 − 100
        assert.equal(d.grossProfit, 360);
        assert.equal(d.grossMarginPct, 32.43);
        assert.equal(d.expenses, 300, "utilities dated 1 Nov local is not October");
        assert.equal(d.salaries, 500);
        assert.equal(d.netProfit, -440);
        assert.equal(d.cashCollected, 1050); // 900 cash sales + 300 payments − 150 refund
        assert.deepEqual(d.cashCollectedDetail, { cashSales: 900, customerPayments: 300, cashRefunds: 150 });
        assert.equal(d.moneyOwedNow, 1060); // 1000 opening + 360 − 100 − 200
        assert.equal(d.bestBranch.branchId, id(b2));
        assert.equal(d.bestBranch.netProfit, 100);
        assert.equal(d.worstBranch.branchId, id(b1));
        assert.equal(d.worstBranch.netProfit, -540);

        assert.equal(d.seriesUnit, "day");
        assert.equal(d.series.length, 31);
        const day = (k) => d.series.find((p) => p.date === k);
        assert.deepEqual([day("2026-10-05").netSales, day("2026-10-05").grossProfit], [600, 200]);
        assert.deepEqual([day("2026-10-12").netSales, day("2026-10-12").grossProfit], [-150, -50]);
        assert.equal(day("2026-10-31").netSales, 0);

        assert.equal(res.body.compare.netSales, 0);
        assert.equal(res.body.compare.netProfit, 0);
    });

    test("November gets the 31 Oct 20:30 UTC sale and expense", async () => {
        const { ctx } = await fixture();
        const res = await ctx.api.get("/reports/period/business-summary?period=month&date=2026-11-01&compare=none");
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.netSales, 80);
        assert.equal(d.series.find((p) => p.date === "2026-11-01").netSales, 80);
        assert.equal(d.expenses, 50);
        assert.equal(d.salaries, 200);
        assert.equal(d.netProfit, -220);
        assert.equal(res.body.compare, null);
        assert.equal(res.body.compareTo, null);
    });

    test("one branch, quarter by month, last-year compare", async () => {
        const { ctx, b1 } = await fixture();
        const res = await ctx.api.get(`/reports/period/business-summary?period=quarter&date=2026-10-01&branchId=${id(b1)}&compare=lastYear`);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.period.key, "FY2026-27-Q2");
        assert.equal(res.body.compareTo.key, "FY2025-26-Q2");
        assert.equal(res.body.branchId, id(b1));
        const d = res.body.data;
        assert.equal(d.seriesUnit, "month");
        assert.deepEqual(d.series.map((p) => p.date), ["2026-10", "2026-11", "2026-12"]);
        assert.equal(d.series[0].netSales, 810);
        assert.equal(d.series[1].netSales, 80);
        assert.equal(d.netSales, 890);
        assert.equal(d.bestBranch, null, "best/worst only in the all-branch view");
        // Salaries: Oct 500 at b1 (Nov salary is b2's); December share is 0.
        assert.equal(d.salaries, 500);
    });

    test("a week cuts salaries by days", async () => {
        const { ctx, b1 } = await fixture();
        // Mon 26 Oct – Sun 1 Nov: 6 of October's 31 days, 1 of November's 30.
        const res = await ctx.api.get(`/reports/period/business-summary?period=week&date=2026-10-28&branchId=${id(b1)}`);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.salaries, Math.round((500 * 6 / 31) * 100) / 100);
        assert.equal(res.body.data.netSales, 80, "only the 1 Nov local sale");
    });
});

describe("branch performance and profit & loss", () => {
    test("branches side by side, sorted by net profit, with share and growth", async () => {
        const { ctx, b1, b2 } = await fixture();
        const res = await ctx.api.get(`/reports/period/branch-performance?${OCT}`);
        assert.equal(res.status, 200, res.body.message);
        const rows = res.body.data.branches;
        assert.deepEqual(rows.map((r) => r.branchId), [id(b2), id(b1)]);
        assert.equal(rows[0].netSales, 300);
        assert.equal(rows[0].shareOfSalesPct, 27.03);
        assert.equal(rows[1].shareOfSalesPct, 72.97);
        assert.equal(rows[1].netProfit, -540);
        assert.equal(rows[1].moneyOwedNow, 1060);
        assert.equal(rows[0].growth.netSalesPct, null, "nothing in September to compare with");
        assert.equal(res.body.data.total.netSales, 1110);

        // November vs October: b1 sales 80 vs 810
        const nov = await ctx.api.get("/reports/period/branch-performance?period=month&date=2026-11-01");
        const b1Nov = nov.body.data.branches.find((r) => r.branchId === id(b1));
        assert.equal(b1Nov.growth.netSalesPct, Math.round(((80 - 810) / 810) * 10000) / 100);
    });

    test("profit & loss per branch and total, expenses by category", async () => {
        const { ctx, b1 } = await fixture();
        const res = await ctx.api.get(`/reports/period/profit-loss?${OCT}`);
        assert.equal(res.status, 200, res.body.message);
        const t = res.body.data.total;
        assert.deepEqual(
            [t.revenue, t.returns, t.netSales, t.costOfGoods, t.grossProfit, t.expenses, t.salaries, t.netProfit],
            [1260, 150, 1110, 750, 360, 300, 500, -440]
        );
        assert.deepEqual(t.expensesByCategory, [{ category: "rent", amount: 300 }]);
        const pb1 = res.body.data.branches.find((b) => b.branchId === id(b1));
        assert.equal(pb1.netProfit, -540);
        assert.equal(res.body.data.branches[0].netProfit, 100, "sorted by net profit");
    });

    test("old /reports/profit-loss still answers in its old shape", async () => {
        const { ctx } = await fixture();
        const res = await ctx.api.get("/reports/profit-loss?startDate=2026-10-01&endDate=2026-10-31");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(typeof res.body.data.totalRevenue, "number");
        assert.equal(res.body.data.totalReturns, 150);
    });
});

describe("product sales", () => {
    test("per product net of discount and returns; totals match the summary", async () => {
        const { ctx, A, B, cat2 } = await fixture();
        const res = await ctx.api.get(`/reports/period/product-sales?${OCT}`);
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        const a = d.products.find((p) => p.itemId === A._id);
        const b = d.products.find((p) => p.itemId === B._id);
        assert.deepEqual([a.unitsSold, a.netSales, a.costOfGoods, a.grossProfit, a.returnedUnits], [5, 750, 500, 250, 1]);
        assert.deepEqual([b.unitsSold, b.netSales, b.costOfGoods, b.grossProfit], [5, 360, 250, 110]);
        assert.equal(b.marginPct, 30.56);
        assert.equal(d.totals.netSales, 1110);
        assert.equal(d.totals.grossProfit, 360);
        assert.equal(d.topByProfit[0].itemId, A._id);
        assert.equal(d.bottomByProfit[0].itemId, B._id);
        assert.equal(d.byCategory.length, 2);
        assert.ok(d.byCategory.find((c) => c.categoryName === "Feed").netSales === 360);

        const only = await ctx.api.get(`/reports/period/product-sales?${OCT}&categoryId=${id(cat2)}`);
        assert.equal(only.status, 200, only.body.message);
        assert.deepEqual(only.body.data.products.map((p) => p.itemId), [B._id]);

        const bad = await ctx.api.get(`/reports/period/product-sales?${OCT}&categoryId=${new mongoose.Types.ObjectId()}`);
        assert.equal(bad.status, 400);
    });
});

describe("stock report", () => {
    test("value at lot cost, low/out of stock, slow movers and today's movements", async () => {
        const ctx = await seedOrg();
        const b1 = ctx.branch;
        const b2 = await addBranch(ctx, "Second Branch");
        const A = await createItem(ctx, { name: "Alpha" });
        const C = await createItem(ctx, { name: "Legacy", costPrice: 40 });
        const D = await createItem(ctx, { name: "Low", costPrice: 10, reorderLevel: 5 });
        const E = await createItem(ctx, { name: "Gone", costPrice: 10 });

        await stockIn(ctx, A._id, 10, 100);
        await stockIn(ctx, A._id, 10, 120);
        await stockIn(ctx, D._id, 2, 10);
        await stockIn(ctx, E._id, 1, 10);
        // Legacy stock without lots: valued at the item's cost price.
        await M("Stock").create({ organizationId: ctx.org._id, branchId: b1._id, itemId: C._id, quantity: 5 });

        const sale = await saleAt(ctx, cash(b1, [line(A._id, 12, 150), line(E._id, 1, 15)]));
        const sent = await ctx.api.post("/transfers", { fromBranchId: id(b1), toBranchId: id(b2), items: [{ itemId: A._id, quantity: 3 }] });
        await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 3 }] });
        let adj = await ctx.api.post("/stock/adjustments", { branchId: id(b2), itemId: A._id, quantityChange: -1, reason: "damaged" });
        assert.equal(adj.status, 201, adj.body.message);
        adj = await ctx.api.post("/stock/adjustments", { branchId: id(b1), itemId: A._id, quantityChange: 2, reason: "found" });
        assert.equal(adj.status, 201, adj.body.message);
        await returnAt(ctx, sale._id, [{ itemId: A._id, quantity: 1 }]);

        const res = await ctx.api.get("/reports/period/stock?period=day");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.period.key, todayLocal());
        const on = res.body.data.onHand;
        const row1 = on.branches.find((b) => b.branchId === id(b1));
        const row2 = on.branches.find((b) => b.branchId === id(b2));
        // b1: A 8 @120 = 960, C 5 × 40 = 200, D 2 @10 = 20, E 0
        assert.equal(row1.stockValue, 1180);
        assert.equal(row1.units, 15);
        assert.equal(row2.stockValue, 240); // A 2 @120
        assert.equal(on.stockValue, 1420);
        assert.deepEqual(on.lowStock.map((x) => x.itemId), [D._id]);
        assert.deepEqual(on.outOfStock.map((x) => x.itemId), [E._id]);
        // Slow = in stock with no sale in that branch for 60 days: C and D at
        // b1, and A at b2 (A sells only at b1).
        const slow = on.slowMovers.map((x) => `${x.branchId}:${x.itemId}`).sort();
        assert.deepEqual(slow, [`${id(b1)}:${C._id}`, `${id(b1)}:${D._id}`, `${id(b2)}:${A._id}`].sort());
        assert.equal(row1.slowMoverCount, 2);
        assert.equal(on.slowMovers.find((x) => x.itemId === A._id).lastSoldAt, null, "never sold at b2");

        const mv = res.body.data.movements.total;
        assert.deepEqual(mv.purchased, { units: 23, value: 2230 });
        assert.equal(mv.sold.units, 13);
        assert.equal(mv.transferredOut.units, 3);
        assert.equal(mv.transferredIn.units, 3);
        assert.equal(mv.returnedByCustomers.units, 1);
        assert.equal(mv.adjusted.added, 2);
        assert.equal(mv.adjusted.removed, 1);
        assert.equal(mv.adjusted.net, 1);
        assert.deepEqual(mv.adjusted.byReason.map((r) => r.reason).sort(), ["damaged", "found"]);
        const b2mv = res.body.data.movements.branches.find((b) => b.branchId === id(b2));
        assert.equal(b2mv.transferredIn.units, 3);
        assert.equal(b2mv.adjusted.removed, 1);
        assert.equal(res.body.compare.movements.total.sold.units, 0, "nothing yesterday");

        // A manager sees only their branch.
        const mgr = await staffUser(ctx, "manager", b2._id);
        const own = await mgr.api.get("/reports/period/stock?period=day");
        assert.equal(own.status, 200, own.body.message);
        assert.deepEqual(own.body.data.onHand.branches.map((b) => b.branchId), [id(b2)]);
        assert.equal(own.body.data.onHand.stockValue, 240);
    });
});

describe("customer dues", () => {
    test("ageing: payments go to the oldest debt first, opening balance is oldest", async () => {
        const ctx = await seedOrg();
        const b1 = ctx.branch;
        const b2 = await addBranch(ctx, "Second Branch");
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 50, 100);
        const daysAgo = (n) => new Date(Date.now() - n * 86400000);

        const x = await customer(ctx, b1, "Xavier", 1000, daysAgo(120));
        await saleAt(ctx, credit(b1, x._id, [line(item._id, 4, 150)]), daysAgo(100)); // 600
        await saleAt(ctx, credit(b1, x._id, [line(item._id, 2, 200)]), daysAgo(45));  // 400
        await saleAt(ctx, credit(b1, x._id, [line(item._id, 2, 150)]), daysAgo(10));  // 300
        await paymentAt(ctx, x._id, b1, 1300); // pays the opening 1000 + 300 of the oldest sale
        const y = await customer(ctx, b2, "Yasmin", 250, daysAgo(70));
        await customer(ctx, b1, "Zero", 0);

        const res = await ctx.api.get("/reports/period/customer-dues");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.period, null, "period params are ignored");
        const d = res.body.data;
        assert.equal(d.customerCount, 2);
        assert.equal(d.totalOwed, 1250);
        const cx = d.customers[0];
        assert.equal(cx.customerId, x._id);
        assert.equal(cx.balance, 1000);
        assert.deepEqual([cx.days0to30, cx.days31to60, cx.days61to90, cx.over90], [300, 400, 0, 300]);
        assert.equal(cx.oldestUnpaidDays, 100);
        const cy = d.customers[1];
        assert.equal(cy.customerId, y._id);
        assert.equal(cy.days61to90, 250);
        assert.deepEqual(d.totals, { days0to30: 300, days31to60: 400, days61to90: 250, over90: 300 });

        const onlyB2 = await ctx.api.get(`/reports/period/customer-dues?branchId=${id(b2)}`);
        assert.deepEqual(onlyB2.body.data.customers.map((c) => c.customerId), [y._id]);
    });
});

describe("period report permissions and validation", () => {
    test("a manager is forced to their own branch", async () => {
        const { ctx, b1, b2 } = await fixture();
        const mgr = await staffUser(ctx, "manager", b2._id);
        const res = await mgr.api.get(`/reports/period/business-summary?${OCT}&branchId=${id(b1)}`);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.branchId, id(b2));
        assert.equal(res.body.data.netSales, 300);
        assert.equal(res.body.data.moneyOwedNow, 0);
    });

    test("branch performance and month close are owner only; cashier has no P&L", async () => {
        const { ctx, b1 } = await fixture();
        const mgr = await staffUser(ctx, "manager", b1._id);
        assert.equal((await mgr.api.get(`/reports/period/branch-performance?${OCT}`)).status, 403);
        assert.equal((await mgr.api.get("/reports/month-close/status")).status, 403);
        assert.equal((await mgr.api.post("/reports/month-close", { year: 2026, month: 10 })).status, 403);
        const cashier = await staffUser(ctx, "cashier", b1._id);
        assert.equal((await cashier.api.get(`/reports/period/profit-loss?${OCT}`)).status, 403);
        assert.equal((await cashier.api.get(`/reports/period/stock?${OCT}`)).status, 403);
        assert.equal((await cashier.api.get(`/reports/period/business-summary?${OCT}`)).status, 200);
    });

    test("bad input is 400, not 500", async () => {
        const { ctx } = await fixture();
        const other = await seedOrg();
        const cases = [
            `/reports/period/business-summary?branchId=nope`,
            `/reports/period/business-summary?branchId=${new mongoose.Types.ObjectId()}`,
            `/reports/period/profit-loss?branchId=${id(other.branch)}`,
            `/reports/period/business-summary?period=fortnight`,
            `/reports/period/business-summary?period=month&date=2026-13-01`,
            `/reports/period/business-summary?period=custom&startDate=2026-01-01`,
            `/reports/period/business-summary?period=custom&startDate=2026-01-01&endDate=2027-06-01`,
            `/reports/period/business-summary?compare=sometimes`,
            `/reports/period/customer-dues?branchId=${id(other.branch)}`,
        ];
        for (const url of cases) {
            const res = await ctx.api.get(url);
            assert.equal(res.status, 400, `${url} → ${res.status} ${res.body.message}`);
        }
    });
});
