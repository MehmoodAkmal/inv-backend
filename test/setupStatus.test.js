// Guided setup progress (GET /account/setup-status) and skipping optional steps.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser, cashSale } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const stepMap = (body) => Object.fromEntries(body.data.steps.map((s) => [s.key, s]));

describe("GET /account/setup-status", () => {
    test("a new business with one branch and nothing else", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.get("/account/setup-status");
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.business.name, ctx.org.name);
        assert.equal(d.business.currencySet, true);
        assert.deepEqual(d.counts, { branches: 1, categories: 1, items: 0, branchesWithStock: 0, staff: 0, sales: 0 });
        assert.deepEqual(d.steps.map((s) => s.key), ["business", "branches", "products", "openingStock", "team", "firstSale"]);
        const s = stepMap(res.body);
        assert.equal(s.business.done, true);
        assert.equal(s.branches.done, true);
        assert.equal(s.products.done, false);
        assert.equal(s.openingStock.done, false);
        assert.equal(s.team.optional, true);
        assert.equal(s.products.optional, false);
        assert.equal(d.complete, false);
    });

    test("no branches: branches and opening stock are not done", async () => {
        const ctx = await seedOrg();
        await M("Branch").updateMany({ organizationId: ctx.org._id }, { isActive: false });
        const res = await ctx.api.get("/account/setup-status");
        const s = stepMap(res.body);
        assert.equal(res.body.data.counts.branches, 0);
        assert.equal(s.branches.done, false);
        assert.equal(s.openingStock.done, false);
    });

    test("opening stock is done only when every active branch has stock", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Multan");
        await M("Branch").create({ organizationId: ctx.org._id, name: "Closed", isActive: false });
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);

        let res = await ctx.api.get("/account/setup-status");
        assert.equal(res.body.data.counts.branchesWithStock, 1);
        assert.equal(stepMap(res.body).products.done, true);
        assert.equal(stepMap(res.body).openingStock.done, false);

        await stockIn(ctx, item._id, 3, 100, b2._id);
        res = await ctx.api.get("/account/setup-status");
        assert.equal(res.body.data.counts.branchesWithStock, 2);
        assert.equal(stepMap(res.body).openingStock.done, true);
    });

    test("team and first sale come from staff and sales; all done means complete", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        await staffUser(ctx, "cashier", ctx.branch._id);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 1));
        assert.equal(sale.status, 201, sale.body.message);

        const res = await ctx.api.get("/account/setup-status");
        const s = stepMap(res.body);
        assert.equal(res.body.data.counts.staff, 1);
        assert.equal(res.body.data.counts.sales, 1);
        assert.equal(s.team.done, true);
        assert.equal(s.firstSale.done, true);
        assert.equal(res.body.data.complete, true);
    });

    test("inactive staff do not count", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        await M("User").updateOne({ _id: cashier.user._id }, { isActive: false });
        const res = await ctx.api.get("/account/setup-status");
        assert.equal(res.body.data.counts.staff, 0);
        assert.equal(stepMap(res.body).team.done, false);
    });

    test("only the owner can see it, and only for their own business", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        await createItem(other);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const denied = await manager.api.get("/account/setup-status");
        assert.equal(denied.status, 403);

        const res = await ctx.api.get("/account/setup-status");
        assert.equal(res.body.data.counts.items, 0);
    });
});

describe("PUT /account/setup-status/skip", () => {
    test("skipping team and first sale completes setup once the rest is done", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);

        let res = await ctx.api.put("/account/setup-status/skip", { step: "team" });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(stepMap(res.body).team.skipped, true);
        assert.equal(stepMap(res.body).team.done, false);
        assert.equal(res.body.data.complete, false);

        // Skipping twice keeps one entry
        await ctx.api.put("/account/setup-status/skip", { step: "team" });
        res = await ctx.api.put("/account/setup-status/skip", { step: "firstSale" });
        assert.equal(res.body.data.complete, true);
        const org = await M("Organization").findById(ctx.org._id).lean();
        assert.deepEqual(org.setupSkippedSteps.sort(), ["firstSale", "team"]);
    });

    test("required steps can't be skipped", async () => {
        const ctx = await seedOrg();
        for (const step of ["business", "branches", "products", "openingStock", "nonsense"]) {
            const res = await ctx.api.put("/account/setup-status/skip", { step });
            assert.equal(res.status, 400, step);
            assert.match(res.body.message, /team and first sale/);
        }
        const missing = await ctx.api.put("/account/setup-status/skip", {});
        assert.equal(missing.status, 400);
    });

    test("a skipped step that is later done shows as done, not skipped", async () => {
        const ctx = await seedOrg();
        await ctx.api.put("/account/setup-status/skip", { step: "team" });
        await staffUser(ctx, "manager", ctx.branch._id);
        const res = await ctx.api.get("/account/setup-status");
        assert.equal(stepMap(res.body).team.done, true);
        assert.equal(stepMap(res.body).team.skipped, false);
    });

    test("staff can't skip steps", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.put("/account/setup-status/skip", { step: "team" });
        assert.equal(res.status, 403);
    });
});

describe("branch address (used by the setup wizard and Branches page)", () => {
    test("can be left empty or cleared", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, { maxBranches: 5 });
        const created = await ctx.api.post("/branches", { name: "Godown", address: "" });
        assert.equal(created.status, 201, created.body.message);
        const id = created.body.data._id;
        await ctx.api.put(`/branches/${id}`, { address: "Circular Road" });
        const cleared = await ctx.api.put(`/branches/${id}`, { name: "Godown", address: "" });
        assert.equal(cleared.status, 200, cleared.body.message);
        assert.equal(cleared.body.data.address, "");
    });
});
