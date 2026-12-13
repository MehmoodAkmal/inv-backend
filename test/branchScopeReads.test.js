// Branch scope of read endpoints: every non-admin (manager AND cashier) only
// sees their own branch, a query branchId is ignored for them, and a
// non-admin without a branch gets 400. The owner sees every branch and can
// filter. Covers GET /reports/profit-loss, /reports/low-stock,
// /stock/movements and /stock/batches.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";
import { M, id } from "./reportFixtures.js";
import { addDays, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const NO_BRANCH = "No branch assigned to your account";

/**
 * Two branches. Main: stock 1 at cost 100, expense 10. Second: stock 2 at
 * cost 777, expense 20. The item's reorder level 5 makes both stocks "low".
 * Cashiers get reports.profitLoss / reports.lowStock by override (stock.view
 * is a cashier default).
 */
async function setup() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx);
    const item = await createItem(ctx, { reorderLevel: 5 });
    await stockIn(ctx, item._id, 1, 100, ctx.branch._id);
    await stockIn(ctx, item._id, 2, 777, b2._id);
    for (const [b, amount] of [[ctx.branch, 10], [b2, 20]]) {
        const r = await ctx.api.post("/expenses", { branchId: id(b), category: "misc", amount });
        assert.equal(r.status, 201, r.body.message);
    }
    await M("Permission").create({
        organizationId: ctx.org._id, role: "cashier", userId: null,
        permissions: { reports: { profitLoss: true, lowStock: true } },
    });
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, b2, item, cashier, manager };
}

const today = todayLocal();
// The old P&L report cuts days in UTC; a range around today covers "now".
const PL = `/reports/profit-loss?startDate=${addDays(today, -1)}&endDate=${addDays(today, 1)}`;
const withBranch = (path, b) => `${path}${path.includes("?") ? "&" : "?"}branchId=${id(b)}`;
const branchIds = (rows) => [...new Set(rows.map((r) => String(r.branchId?._id ?? r.branchId)))].sort();

async function get(who, path) {
    const res = await who.api.get(path);
    assert.equal(res.status, 200, `${path}: ${res.body.message}`);
    return res.body.data;
}

describe("staff see their own branch only", () => {
    test("GET /reports/profit-loss", async () => {
        const { ctx, b2, cashier, manager } = await setup();
        for (const who of [cashier, manager]) {
            for (const path of [PL, withBranch(PL, b2)]) {
                const d = await get(who, path);
                assert.equal(String(d.branchId), id(ctx.branch));
                assert.equal(d.totalExpenses, 10);
            }
        }
        assert.equal((await get(ctx, PL)).totalExpenses, 30);
        const only2 = await get(ctx, withBranch(PL, b2));
        assert.equal(String(only2.branchId), id(b2));
        assert.equal(only2.totalExpenses, 20);
    });

    test("GET /reports/low-stock", async () => {
        const { ctx, b2, cashier, manager } = await setup();
        for (const who of [cashier, manager]) {
            for (const path of ["/reports/low-stock", withBranch("/reports/low-stock", b2)]) {
                const rows = await get(who, path);
                assert.deepEqual(branchIds(rows), [id(ctx.branch)]);
            }
        }
        assert.deepEqual(branchIds(await get(ctx, "/reports/low-stock")), [id(ctx.branch), id(b2)].sort());
        assert.deepEqual(branchIds(await get(ctx, withBranch("/reports/low-stock", b2))), [id(b2)]);
    });

    test("GET /stock/movements", async () => {
        const { ctx, b2, cashier, manager } = await setup();
        for (const who of [cashier, manager]) {
            for (const path of ["/stock/movements", withBranch("/stock/movements", b2)]) {
                const rows = await get(who, path);
                assert.ok(rows.length > 0);
                assert.deepEqual(branchIds(rows), [id(ctx.branch)]);
            }
        }
        assert.deepEqual(branchIds(await get(ctx, "/stock/movements")), [id(ctx.branch), id(b2)].sort());
        assert.deepEqual(branchIds(await get(ctx, withBranch("/stock/movements", b2))), [id(b2)]);
    });

    test("GET /stock/batches: no other branch's batches or cost prices", async () => {
        const { ctx, b2, cashier, manager } = await setup();
        for (const who of [cashier, manager]) {
            for (const path of ["/stock/batches", withBranch("/stock/batches", b2)]) {
                const rows = await get(who, path);
                assert.equal(rows.length, 1);
                assert.deepEqual(branchIds(rows), [id(ctx.branch)]);
                // The batch's own cost. (itemId.costPrice is the shared item
                // master's last purchase cost, the same for every branch.)
                assert.equal(rows[0].costPrice, 100);
                assert.ok(rows.every((r) => r.costPrice !== 777), "another branch's batch cost leaked");
            }
        }
        const all = await get(ctx, "/stock/batches");
        assert.deepEqual(branchIds(all), [id(ctx.branch), id(b2)].sort());
        const only2 = await get(ctx, withBranch("/stock/batches", b2));
        assert.deepEqual(branchIds(only2), [id(b2)]);
        assert.equal(only2[0].costPrice, 777);
    });
});

describe("a non-admin without a branch gets 400", () => {
    test("manager and cashier, all four endpoints", async () => {
        const { ctx } = await setup();
        const paths = [PL, "/reports/low-stock", "/stock/movements", "/stock/batches"];
        for (const role of ["manager", "cashier"]) {
            const who = await staffUser(ctx, role, null);
            for (const path of paths) {
                const res = await who.api.get(path);
                assert.equal(res.status, 400, `${role} ${path}`);
                assert.equal(res.body.success, false);
                assert.equal(res.body.message, NO_BRANCH);
            }
        }
    });
});
