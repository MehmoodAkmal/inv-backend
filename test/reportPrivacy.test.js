// Cashiers can see sales figures but never cost or profit (product rule:
// counter staff must not see margins). Owners and managers with
// reports.profitLoss see everything.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, cashSale, staffUser } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const HIDDEN = ["costOfGoods", "grossProfit", "netProfit", "expenses", "salaries", "grossMarginPct"];

async function shopWithASale() {
    const ctx = await seedOrg();
    const item = await createItem(ctx);
    await stockIn(ctx, item._id, 10, 100);
    const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 2));
    assert.equal(sale.status, 201, sale.body.message);
    return ctx;
}

describe("period reports hide cost and profit from staff without profit rights", () => {
    test("cashier: business summary has sales but no cost or profit", async () => {
        const ctx = await shopWithASale();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.get("/reports/period/business-summary?period=month");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.netSales, 300);
        for (const key of HIDDEN) assert.equal(key in res.body.data, false, `${key} should be hidden`);
        assert.equal("grossProfit" in (res.body.data.series?.[0] ?? {}), false);
    });

    test("cashier: product sales has units and sales but no cost, profit or profit rankings", async () => {
        const ctx = await shopWithASale();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.get("/reports/period/product-sales?period=month");
        assert.equal(res.status, 200, res.body.message);
        const p = res.body.data.products[0];
        assert.equal(p.unitsSold, 2);
        for (const key of ["costOfGoods", "grossProfit", "marginPct"]) assert.equal(key in p, false);
        assert.equal("topByProfit" in res.body.data, false);
        assert.ok(Array.isArray(res.body.data.topByUnits));
    });

    test("manager (reports.profitLoss by default) and owner see cost and profit", async () => {
        const ctx = await shopWithASale();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        for (const api of [manager.api, ctx.api]) {
            const res = await api.get("/reports/period/business-summary?period=month");
            assert.equal(res.status, 200, res.body.message);
            assert.equal(res.body.data.costOfGoods, 200);
            assert.equal(res.body.data.grossProfit, 100);
        }
    });
});
