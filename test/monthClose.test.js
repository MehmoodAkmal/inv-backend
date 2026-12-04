// Phase 4A: month close — order rules, frozen snapshots, closed/mixed sources.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch } from "./helpers.js";
import { M, id, saleAt, expense, salary, line, cash } from "./reportFixtures.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

/**
 * First sale in July 2026. Cash sales of Alpha (@150, cost 100):
 * Jul 2, Aug 3, Sep 4 units (b1); Oct 2 units (b2, own stock).
 * Rent 100 in Aug, salary 300 for Sep.
 */
async function quarterFixture() {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Second Branch");
    const A = await createItem(ctx, { name: "Alpha", costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, A._id, 20, 100);
    await stockIn(ctx, A._id, 5, 100, b2._id);
    await saleAt(ctx, cash(b1, [line(A._id, 2, 150)]), "2026-07-10T07:00:00Z");
    await saleAt(ctx, cash(b1, [line(A._id, 3, 150)]), "2026-08-15T07:00:00Z");
    await saleAt(ctx, cash(b1, [line(A._id, 4, 150)]), "2026-09-20T07:00:00Z");
    await saleAt(ctx, cash(b2, [line(A._id, 2, 150)]), "2026-10-05T07:00:00Z");
    await expense(ctx, b1, "rent", 100, "2026-08-10");
    await salary(ctx, b1, "2026-09", 300);
    return { ctx, b1, b2, A };
}

const close = (ctx, year, month) => ctx.api.post("/reports/month-close", { year, month });

describe("month close", () => {
    test("rules: first sale month first, in order, only finished months, never twice", async () => {
        const { ctx } = await quarterFixture();

        let status = await ctx.api.get("/reports/month-close/status");
        assert.equal(status.status, 200, status.body.message);
        assert.equal(status.body.data.lastClosed, null);
        assert.equal(status.body.data.firstSaleMonth, "2026-07");
        assert.equal(status.body.data.nextToClose.key, "2026-07");
        assert.equal(status.body.data.nextToClose.canClose, true);

        const skip = await close(ctx, 2026, 8);
        assert.equal(skip.status, 400);
        assert.match(skip.body.message, /Close July 2026 first/);

        const early = await close(ctx, 2026, 6);
        assert.equal(early.status, 400, "before the first sale");

        const [ty, tm] = todayLocal().split("-").map(Number);
        const current = await close(ctx, ty, tm);
        assert.equal(current.status, 400);
        assert.match(current.body.message, /has not ended yet/);

        const bad = await close(ctx, 2026, 13);
        assert.equal(bad.status, 400);

        const jul = await close(ctx, 2026, 7);
        assert.equal(jul.status, 201, jul.body.message);
        assert.equal(jul.body.data.summary.netSales, 300);
        assert.equal(jul.body.data.branchCount, 2);

        const twice = await close(ctx, 2026, 7);
        assert.equal(twice.status, 409);

        // One snapshot per active branch plus the total.
        const docs = await M("MonthClose").find({ organizationId: ctx.org._id, monthKey: "2026-07" }).lean();
        assert.equal(docs.length, 3);
        assert.equal(docs.filter((d) => d.branchId === null).length, 1);

        status = await ctx.api.get("/reports/month-close/status");
        assert.equal(status.body.data.lastClosed.key, "2026-07");
        assert.equal(status.body.data.nextToClose.key, "2026-08");
        assert.equal(status.body.data.nextToClose.canClose, true);
    });

    test("closed months are frozen; quarter = sum of 3 closed months; mixed when partly closed", async () => {
        const { ctx, b1, b2 } = await quarterFixture();
        for (const m of [7, 8, 9]) {
            const res = await close(ctx, 2026, m);
            assert.equal(res.status, 201, res.body.message);
        }

        const list = await ctx.api.get("/reports/month-close");
        assert.equal(list.status, 200, list.body.message);
        assert.deepEqual(list.body.data.map((r) => r.key), ["2026-09", "2026-08", "2026-07"]);
        assert.equal(list.body.data[1].netProfit, 50); // Aug: 450 − 300 − 100

        const aug = "/reports/period/business-summary?period=month&date=2026-08-01&compare=none";
        const before = await ctx.api.get(aug);
        assert.equal(before.status, 200, before.body.message);
        assert.equal(before.body.source, "closed");
        assert.equal(before.body.data.expenses, 100);
        assert.equal(before.body.data.series.find((p) => p.date === "2026-08-15").netSales, 450);

        // A correction dated inside the closed month does not change it…
        await expense(ctx, b1, "misc", 70, "2026-08-15");
        const after = await ctx.api.get(aug);
        assert.deepEqual(after.body.data, before.body.data);
        const plAug = await ctx.api.get("/reports/period/profit-loss?period=month&date=2026-08-01&compare=none");
        assert.equal(plAug.body.source, "closed");
        assert.equal(plAug.body.data.total.expenses, 100);
        assert.deepEqual(plAug.body.data.total.expensesByCategory, [{ category: "rent", amount: 100 }]);

        // …but a live range that is not a whole closed month sees it.
        const live = await ctx.api.get("/reports/period/business-summary?period=custom&startDate=2026-08-02&endDate=2026-08-31&compare=none");
        assert.equal(live.body.source, "live");
        assert.equal(live.body.data.expenses, 170);

        // Quarter Q1 FY 2026-27 (Jul–Sep) = the three closed months.
        const q1 = await ctx.api.get("/reports/period/business-summary?period=quarter&date=2026-07-01&compare=none");
        assert.equal(q1.status, 200, q1.body.message);
        assert.equal(q1.body.source, "closed");
        assert.deepEqual(q1.body.closedMonths, ["2026-07", "2026-08", "2026-09"]);
        const months = await Promise.all(["07", "08", "09"].map((m) =>
            ctx.api.get(`/reports/period/business-summary?period=month&date=2026-${m}-01&compare=none`)));
        const sum = (f) => months.reduce((s, r) => s + r.body.data[f], 0);
        for (const f of ["netSales", "costOfGoods", "grossProfit", "expenses", "salaries", "netProfit", "saleCount"]) {
            assert.equal(q1.body.data[f], sum(f), f);
        }
        assert.deepEqual(
            [q1.body.data.netSales, q1.body.data.grossProfit, q1.body.data.expenses, q1.body.data.salaries, q1.body.data.netProfit],
            [1350, 450, 100, 300, 50]
        );
        assert.deepEqual(q1.body.data.series.map((p) => p.netSales), [300, 450, 600]);

        // A branch view reads the branch snapshots.
        const q1b2 = await ctx.api.get(`/reports/period/profit-loss?period=quarter&date=2026-07-01&branchId=${id(b2)}&compare=none`);
        assert.equal(q1b2.body.source, "closed");
        assert.equal(q1b2.body.data.total.netSales, 0);

        // Financial year: Jul–Sep closed + Oct onwards live.
        const fy = await ctx.api.get("/reports/period/business-summary?period=year&date=2026-07-01&compare=none");
        assert.equal(fy.body.source, "mixed");
        assert.equal(fy.body.data.netSales, 1650); // 1350 closed + 300 live in Oct
        assert.equal(fy.body.data.expenses, 100, "the August correction stays out of the closed months");
        assert.equal(fy.body.data.bestBranch.branchId, id(b2)); // b2: +100 in Oct; b1: +50 (closed Q1)

        const bp = await ctx.api.get("/reports/period/branch-performance?period=quarter&date=2026-10-01&compare=previous");
        assert.equal(bp.status, 200, bp.body.message);
        assert.equal(bp.body.source, "live");
        assert.equal(bp.body.compareSource, "closed");
        const bpB1 = bp.body.data.branches.find((r) => r.branchId === id(b1));
        assert.equal(bpB1.growth.netSalesPct, -100); // 0 in Q2 vs 1350 in Q1
    });

    test("closed snapshots cannot be modified or deleted", async () => {
        const { ctx } = await quarterFixture();
        assert.equal((await close(ctx, 2026, 7)).status, 201);
        const MonthClose = M("MonthClose");
        await assert.rejects(() => MonthClose.updateOne({ organizationId: ctx.org._id }, { $set: { year: 1999 } }), /immutable/);
        await assert.rejects(() => MonthClose.deleteMany({ organizationId: ctx.org._id }), /immutable/);
        await assert.rejects(() => MonthClose.findOneAndUpdate({ organizationId: ctx.org._id }, { year: 1999 }), /immutable/);
        const doc = await MonthClose.findOne({ organizationId: ctx.org._id });
        doc.year = 1999;
        await assert.rejects(() => doc.save(), /immutable/);
        assert.equal(await MonthClose.countDocuments({ organizationId: ctx.org._id, year: 2026 }), 3);
    });

    test("an organization with no sales has nothing to close", async () => {
        const ctx = await seedOrg();
        const status = await ctx.api.get("/reports/month-close/status");
        assert.equal(status.body.data.nextToClose, null);
        const res = await close(ctx, 2026, 7);
        assert.equal(res.status, 400);
    });
});
