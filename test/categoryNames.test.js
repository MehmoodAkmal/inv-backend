// Category names: bulk add (POST /categories/bulk), case/space-insensitive
// duplicates (active or turned off), rename rules and the 409 `reason`.
// Index plan and backfill grouping are covered in categoryNameKeys.test.js.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const Category = () => mongoose.model("Category");
const id = (doc) => String(doc._id);
const EXISTS = "A category with this name already exists in your organization";
const EXISTS_INACTIVE =
    'A category with this name already exists but is turned off. Tick "Show inactive" to find it.';
const NO_COMMA = "A category name can't contain a comma";

const turnedOff = async (ctx, name) =>
    Category().create({ organizationId: ctx.org._id, name, isActive: false });

describe("POST /categories/bulk", () => {
    test("creates every new name, title-cased with spaces collapsed, nameKey set, 201", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/categories/bulk", { names: ["seeds", "  farmer's   dap ", "DAP"] });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.success, true);
        assert.equal(res.body.message, "3 categories created");
        assert.deepEqual(res.body.data.created.map((c) => c.name), ["Seeds", "Farmer's Dap", "DAP"]);
        assert.deepEqual(res.body.data.created.map((c) => c.nameKey), ["seeds", "farmer's dap", "dap"]);
        assert.deepEqual(res.body.data.skipped, []);
        for (const c of res.body.data.created) {
            assert.equal(c.organizationId, id(ctx.org));
            assert.equal(c.isActive, true);
        }
        assert.equal(await Category().countDocuments({ organizationId: ctx.org._id }), 4);
    });

    test("case and space duplicates of saved names are skipped with existingName", async () => {
        const ctx = await seedOrg(); // has "General"
        await ctx.api.post("/categories", { name: "Hybrid Seeds" });
        const res = await ctx.api.post("/categories/bulk", { names: ["GENERAL", "hybrid    SEEDS", "Tools"] });
        assert.equal(res.status, 201);
        assert.equal(res.body.message, "1 category created");
        assert.deepEqual(res.body.data.created.map((c) => c.name), ["Tools"]);
        assert.deepEqual(res.body.data.skipped, [
            { name: "GENERAL", existingName: "General", reason: "exists" },
            { name: "hybrid SEEDS", existingName: "Hybrid Seeds", reason: "exists" },
        ]);
    });

    test("a name repeated in the input is created once, the repeats skipped", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/categories/bulk", { names: ["Seeds", "SEEDS", " seeds ", "Pipes"] });
        assert.equal(res.status, 201);
        assert.deepEqual(res.body.data.created.map((c) => c.name), ["Seeds", "Pipes"]);
        assert.deepEqual(res.body.data.skipped, [
            { name: "SEEDS", reason: "duplicate_in_input" },
            { name: "seeds", reason: "duplicate_in_input" },
        ]);
    });

    test("a turned-off category blocks its name: exists_inactive, never reactivated", async () => {
        const ctx = await seedOrg();
        const old = await turnedOff(ctx, "Old Stock");
        const res = await ctx.api.post("/categories/bulk", { names: ["old stock", "New Stock"] });
        assert.equal(res.status, 201);
        assert.deepEqual(res.body.data.skipped, [{ name: "old stock", existingName: "Old Stock", reason: "exists_inactive" }]);
        assert.equal((await Category().findById(old._id).lean()).isActive, false);
    });

    test("all skipped: 200 with created []", async () => {
        const ctx = await seedOrg();
        await turnedOff(ctx, "Old Stock");
        const res = await ctx.api.post("/categories/bulk", { names: ["general", "OLD STOCK"] });
        assert.equal(res.status, 200);
        assert.equal(res.body.success, true);
        assert.equal(res.body.message, "No new categories were created");
        assert.deepEqual(res.body.data, {
            created: [],
            skipped: [
                { name: "general", existingName: "General", reason: "exists" },
                { name: "OLD STOCK", existingName: "Old Stock", reason: "exists_inactive" },
            ],
        });
    });

    test("another organization may use the same names", async () => {
        const a = await seedOrg();
        const b = await seedOrg();
        await a.api.post("/categories/bulk", { names: ["Seeds", "Tools"] });
        const res = await b.api.post("/categories/bulk", { names: ["seeds", "TOOLS", "General"] });
        assert.equal(res.status, 201);
        assert.deepEqual(res.body.data.created.map((c) => c.name), ["Seeds", "TOOLS"]);
        assert.deepEqual(res.body.data.skipped, [{ name: "General", existingName: "General", reason: "exists" }]);
    });

    test("validation: 400 VALIDATION_ERROR with errors.names / errors['names.N']", async () => {
        const ctx = await seedOrg();
        const post = (body) => ctx.api.post("/categories/bulk", body);
        const expectErrors = (res, keys) => {
            assert.equal(res.status, 400);
            assert.equal(res.body.success, false);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.deepEqual(Object.keys(res.body.errors).sort(), keys);
        };

        const tooMany = await post({ names: Array.from({ length: 21 }, (_, i) => `Name ${i}`) });
        expectErrors(tooMany, ["names"]);
        assert.equal(tooMany.body.errors.names, '"names" must contain less than or equal to 20 items');

        expectErrors(await post({ names: [] }), ["names"]);
        expectErrors(await post({}), ["names"]);
        expectErrors(await post({ names: "Seeds, Tools" }), ["names"]);

        const short = await post({ names: ["Seeds", "A"] });
        expectErrors(short, ["names.1"]);
        assert.match(short.body.errors["names.1"], /at least 2 characters/);

        expectErrors(await post({ names: ["x".repeat(101)] }), ["names.0"]);

        const comma = await post({ names: ["Seeds, Tools", "Ok", "Pipes، Nails"] });
        expectErrors(comma, ["names.0", "names.2"]);
        assert.equal(comma.body.errors["names.0"], NO_COMMA);
        assert.equal(comma.body.errors["names.2"], NO_COMMA);
        assert.equal(comma.body.message, NO_COMMA);

        // Nothing was written by any rejected request.
        assert.equal(await Category().countDocuments({ organizationId: ctx.org._id }), 1);
    });

    test("exactly 20 names is allowed", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/categories/bulk", { names: Array.from({ length: 20 }, (_, i) => `Name ${i}`) });
        assert.equal(res.status, 201);
        assert.equal(res.body.data.created.length, 20);
    });

    test("race: a name saved after the lookup is skipped by the unique index, the rest created", async (t) => {
        const ctx = await seedOrg();
        // Simulate another request saving "Tools" (active) and "Old" (off)
        // between our lookup and our insert: the lookup sees nothing.
        await Category().create({ organizationId: ctx.org._id, name: "Tools" });
        await turnedOff(ctx, "Old");
        const find = t.mock.method(Category(), "find");
        find.mock.mockImplementationOnce(() => ({ lean: async () => [] }));

        const res = await ctx.api.post("/categories/bulk", { names: ["tools", "Pipes", "OLD"] });
        assert.equal(res.status, 201, res.body.message);
        assert.deepEqual(res.body.data.created.map((c) => c.name), ["Pipes"]);
        assert.deepEqual(res.body.data.skipped, [
            { name: "tools", existingName: "Tools", reason: "exists" },
            { name: "OLD", existingName: "Old", reason: "exists_inactive" },
        ]);
        assert.equal(await Category().countDocuments({ organizationId: ctx.org._id, nameKey: "tools" }), 1);
    });

    test("permissions: same as POST /categories (cashier 403, manager allowed)", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const denied = await cashier.api.post("/categories/bulk", { names: ["Seeds"] });
        assert.equal(denied.status, 403);
        const single = await cashier.api.post("/categories", { name: "Seeds" });
        assert.equal(single.status, 403);

        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const ok = await manager.api.post("/categories/bulk", { names: ["Seeds"] });
        assert.equal(ok.status, 201);
        assert.equal(await Category().countDocuments({ organizationId: ctx.org._id, nameKey: "seeds" }), 1);
    });
});

describe("POST /categories (single)", () => {
    test('"GENERAL" next to "General": 409 exists', async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/categories", { name: "  GENERAL " });
        assert.equal(res.status, 409);
        assert.deepEqual(res.body, {
            success: false, message: EXISTS, code: "DUPLICATE", errors: { name: EXISTS }, reason: "exists",
        });
    });

    test("a turned-off category with the name: 409 exists_inactive", async () => {
        const ctx = await seedOrg();
        await turnedOff(ctx, "Old Stock");
        const res = await ctx.api.post("/categories", { name: "old   stock" });
        assert.equal(res.status, 409);
        assert.deepEqual(res.body, {
            success: false, message: EXISTS_INACTIVE, code: "DUPLICATE",
            errors: { name: EXISTS_INACTIVE }, reason: "exists_inactive",
        });
    });

    test("comma or Urdu comma in the name: 400 errors.name", async () => {
        const ctx = await seedOrg();
        for (const name of ["Seeds, Fertilizer", "Seeds، Fertilizer"]) {
            const res = await ctx.api.post("/categories", { name });
            assert.equal(res.status, 400);
            assert.deepEqual(res.body, { success: false, message: NO_COMMA, code: "VALIDATION_ERROR", errors: { name: NO_COMMA } });
        }
    });

    test("title-case keeps apostrophes and upper-case words; inner spaces collapsed", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/categories", { name: "farmer's   DAP" });
        assert.equal(res.status, 201);
        assert.equal(res.body.data.name, "Farmer's DAP");
        assert.equal(res.body.data.nameKey, "farmer's dap");
    });

    test("race: the E11000 backstop still returns the right reason", async (t) => {
        const ctx = await seedOrg();
        await turnedOff(ctx, "Old Stock");
        const findOne = t.mock.method(Category(), "findOne");
        findOne.mock.mockImplementationOnce(() => ({ lean: async () => null })); // the pre-check misses it
        const res = await ctx.api.post("/categories", { name: "OLD STOCK" });
        assert.equal(res.status, 409);
        assert.equal(res.body.reason, "exists_inactive");
        assert.equal(res.body.message, EXISTS_INACTIVE);
    });
});

describe("PUT /categories/:id (rename)", () => {
    test("rename onto another category's name: 409 exists / exists_inactive", async () => {
        const ctx = await seedOrg();
        const rice = (await ctx.api.post("/categories", { name: "Rice" })).body.data;
        const active = await ctx.api.put(`/categories/${rice._id}`, { name: "general" });
        assert.equal(active.status, 409);
        assert.equal(active.body.reason, "exists");
        assert.equal(active.body.message, EXISTS);

        await turnedOff(ctx, "Old Stock");
        const off = await ctx.api.put(`/categories/${rice._id}`, { name: "OLD stock" });
        assert.equal(off.status, 409);
        assert.equal(off.body.reason, "exists_inactive");
        assert.deepEqual(off.body.errors, { name: EXISTS_INACTIVE });
        assert.equal((await Category().findById(rice._id).lean()).name, "Rice");
    });

    test("changing only the case or spacing of its own name is allowed", async () => {
        const ctx = await seedOrg();
        const upper = await ctx.api.put(`/categories/${id(ctx.category)}`, { name: "GENERAL" });
        assert.equal(upper.status, 200, upper.body.message);
        assert.equal(upper.body.data.name, "GENERAL");
        assert.equal(upper.body.data.nameKey, "general");

        const lower = await ctx.api.put(`/categories/${id(ctx.category)}`, { name: " general " });
        assert.equal(lower.status, 200);
        assert.equal(lower.body.data.name, "General");
    });

    test("a real rename updates name and nameKey", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.put(`/categories/${id(ctx.category)}`, { name: "general   store" });
        assert.equal(res.status, 200);
        assert.equal(res.body.data.name, "General Store");
        const raw = await Category().findById(ctx.category._id).lean();
        assert.equal(raw.nameKey, "general store");
    });

    test("comma in the new name: 400 errors.name", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.put(`/categories/${id(ctx.category)}`, { name: "Seeds, Tools" });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body.errors, { name: NO_COMMA });
    });

    test("turn on (isActive: true) works and needs no name check", async () => {
        const ctx = await seedOrg();
        const old = await turnedOff(ctx, "Old Stock");
        const res = await ctx.api.put(`/categories/${old._id}`, { isActive: true });
        assert.equal(res.status, 200);
        assert.equal(res.body.data.isActive, true);
        assert.equal(res.body.data.name, "Old Stock");
    });

    test("another organization's category or a bad id: 404, nothing changed", async () => {
        const a = await seedOrg();
        const b = await seedOrg();
        const res = await b.api.put(`/categories/${id(a.category)}`, { name: "Hacked" });
        assert.equal(res.status, 404);
        assert.equal((await Category().findById(a.category._id).lean()).name, "General");
        const bad = await b.api.put("/categories/not-an-id", { name: "Hacked" });
        assert.equal(bad.status, 404);
    });

    test("another organization may rename to a name used elsewhere", async () => {
        const a = await seedOrg();
        const b = await seedOrg();
        await a.api.post("/categories", { name: "Seeds" });
        const res = await b.api.put(`/categories/${id(b.category)}`, { name: "Seeds" });
        assert.equal(res.status, 200);
    });
});

describe("GET /categories", () => {
    test("sorted by nameKey, so case does not split the list", async () => {
        const ctx = await seedOrg();
        await ctx.api.post("/categories/bulk", { names: ["banana", "APPLE", "Cherry", "DAP"] });
        const res = await ctx.api.get("/categories");
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.data.map((c) => c.name), ["APPLE", "Banana", "Cherry", "DAP", "General"]);
    });
});
