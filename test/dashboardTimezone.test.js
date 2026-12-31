// Phase 5A: GET /reports/dashboard-summary cuts days in the business time
// zone (BUSINESS_TIMEZONE, default Asia/Karachi), not UTC.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn } from "./helpers.js";
import { saleAt, line, cash } from "./reportFixtures.js";
import { addDays, businessTimeZone, localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

describe("dashboard summary day cut", () => {
    test("a sale at 20:30 UTC counts on the next local day (Karachi)", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 20, 100);

        const today = todayLocal();
        const yesterday = addDays(today, -1);
        const midnight = localMidnight(today);
        // 01:30 local today and 23:30 local yesterday.
        const earlyToday = new Date(midnight.getTime() + 90 * 60 * 1000);
        const lateYesterday = new Date(midnight.getTime() - 30 * 60 * 1000);
        if (businessTimeZone() === "Asia/Karachi") {
            assert.equal(earlyToday.toISOString(), `${yesterday}T20:30:00.000Z`);
        }

        await saleAt(ctx, cash(ctx.branch, [line(A._id, 2, 150)]), earlyToday);    // 300 today
        await saleAt(ctx, cash(ctx.branch, [line(A._id, 1, 150)]), lateYesterday); // 150 yesterday
        await saleAt(ctx, cash(ctx.branch, [line(A._id, 1, 150)]), new Date(localMidnight(addDays(today, -7)).getTime() + 3600e3)); // outside the trend

        const res = await ctx.api.get("/reports/dashboard-summary");
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;

        // Exact shape (drawerNow and grossProfit were added for Home)
        assert.deepEqual(Object.keys(d).sort(), [
            "branchId", "lowStockItemCount", "outstandingCreditTotal", "thisMonth", "today", "trend7Days", "yesterday",
        ]);
        assert.deepEqual(Object.keys(d.today).sort(), ["cashSales", "creditSales", "drawerNow", "grossProfit", "returns", "saleCount", "till", "totalAmount"]);

        assert.equal(d.today.saleCount, 1);
        assert.equal(d.today.totalAmount, 300);
        assert.equal(d.yesterday.saleCount, 1);
        assert.equal(d.yesterday.totalAmount, 150);

        assert.equal(d.trend7Days.length, 7);
        assert.equal(d.trend7Days[6].date, today);
        assert.equal(d.trend7Days[6].total, 300);
        assert.equal(d.trend7Days[5].date, yesterday);
        assert.equal(d.trend7Days[5].total, 150);
        assert.equal(d.trend7Days[0].date, addDays(today, -6));
        assert.deepEqual(Object.keys(d.trend7Days[6]).sort(), ["cash", "count", "credit", "date", "label", "returns", "total"]);
        const weekday = new Date(`${today}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
        assert.equal(d.trend7Days[6].label, weekday);
        assert.equal(d.trend7Days.reduce((s, p) => s + p.count, 0), 2);

        // This month (local): today's sale always; yesterday's when it is the same month.
        const expectedMonth = 300 + (yesterday.slice(0, 7) === today.slice(0, 7) ? 150 : 0)
            + (addDays(today, -7).slice(0, 7) === today.slice(0, 7) ? 150 : 0);
        assert.equal(d.thisMonth.totalAmount, expectedMonth);
    });
});
