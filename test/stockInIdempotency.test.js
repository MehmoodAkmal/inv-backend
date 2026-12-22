// STEP E1 (items 36, 37): POST /stock/add Idempotency-Key and the opening
// stock line of the Stock report.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, addBranch, staffUser } from "./helpers.js";
import { INDEX_MODELS } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => (x?._id ?? x).toString();

const add = (ctx, body, key, api = ctx.api) =>
    api.post("/stock/add", body, key ? { "Idempotency-Key": key } : {});

const body = (ctx, item, extra = {}) => ({ itemId: id(item), branchId: id(ctx.branch), quantity: 10, costPrice: 100, ...extra });
const stockOf = async (ctx, item, branch = ctx.branch) =>
    (await M("Stock").findOne({ itemId: item._id, branchId: branch._id }).lean())?.quantity ?? 0;

describe("POST /stock/add Idempotency-Key", () => {
    test("same key and same body replays the first result, stock added once", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const a = await add(ctx, body(ctx, item), "key-aaa-1");
        assert.equal(a.status, 201, a.body.message);
        assert.equal(a.body.replayed, false);
        assert.equal(a.body.data.replayed, false);

        const b = await add(ctx, body(ctx, item), "key-aaa-1");
        assert.equal(b.status, 200, b.body.message);
        assert.equal(b.body.replayed, true);
        assert.equal(b.body.data.replayed, true);
        assert.equal(b.body.data.batch._id, a.body.data.batch._id);
        assert.equal(b.body.data.movement._id, a.body.data.movement._id);
        assert.equal(b.body.data.stock.quantity, 10);

        assert.equal(await stockOf(ctx, item), 10);
        assert.equal(await M("StockBatch").countDocuments({ itemId: item._id }), 1);
        assert.equal(await M("StockMovement").countDocuments({ itemId: item._id, type: "purchase" }), 1);
    });

    test("same key, different body: 409 IDEMPOTENCY_KEY_REUSED and nothing written", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await add(ctx, body(ctx, item), "key-bbb-1");
        for (const other of [{ quantity: 11 }, { costPrice: 101 }, { note: "x" }]) {
            const r = await add(ctx, body(ctx, item, other), "key-bbb-1");
            assert.equal(r.status, 409, JSON.stringify(other));
            assert.equal(r.body.code, "IDEMPOTENCY_KEY_REUSED");
        }
        assert.equal(await stockOf(ctx, item), 10);
        assert.equal(await M("StockBatch").countDocuments({ itemId: item._id }), 1);
    });

    test("no key keeps working and adds every time", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const a = await add(ctx, body(ctx, item));
        const b = await add(ctx, body(ctx, item));
        assert.equal(a.status, 201);
        assert.equal(b.status, 201);
        assert.equal(a.body.replayed, false);
        assert.equal(await stockOf(ctx, item), 20);
        const batch = await M("StockBatch").findOne({ _id: a.body.data.batch._id }).lean();
        assert.equal(batch.clientRequestId, undefined);
    });

    test("two parallel calls with the same key save once", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await M("StockBatch").syncIndexes();
        const [a, b, c] = await Promise.all([1, 2, 3].map(() => add(ctx, body(ctx, item), "key-par-1")));
        const statuses = [a, b, c].map((r) => r.status).sort();
        assert.ok(statuses.every((s) => s === 200 || s === 201), statuses.join());
        assert.equal(statuses.filter((s) => s === 201).length, 1);
        assert.equal(new Set([a, b, c].map((r) => r.body.data.batch._id)).size, 1);
        assert.equal(await stockOf(ctx, item), 10);
        assert.equal(await M("StockBatch").countDocuments({ itemId: item._id }), 1);
    });

    test("another organization can use the same key", async () => {
        const one = await seedOrg();
        const two = await seedOrg();
        const i1 = await createItem(one);
        const i2 = await createItem(two);
        const a = await add(one, body(one, i1), "key-shared");
        const b = await add(two, body(two, i2), "key-shared");
        assert.equal(a.status, 201);
        assert.equal(b.status, 201);
        assert.equal(await stockOf(one, i1), 10);
        assert.equal(await stockOf(two, i2), 10);
    });

    test("replay with a supplier: same batch, supplier owed once", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const sup = await ctx.api.post("/suppliers", { name: "Key Supplier" });
        assert.equal(sup.status, 201, sup.body.message);
        const sid = sup.body.data._id;
        const req = body(ctx, item, { supplierId: sid, paidAmount: 300 });
        const a = await add(ctx, req, "key-sup-1");
        const b = await add(ctx, req, "key-sup-1");
        assert.equal(a.status, 201, a.body.message);
        assert.equal(b.status, 200);
        assert.equal(b.body.data.supplier.currentBalance, 700);
        assert.equal((await M("Supplier").findById(sid).lean()).currentBalance, 700);
        assert.equal(await M("SupplierLedger").countDocuments({ supplierId: sid, type: "purchase" }), 1);
    });

    test("a refused request (price right) does not use up the key", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const r1 = await add(ctx, body(ctx, item, { sellingPrice: 200 }), "key-ref-1", mgr.api);
        assert.equal(r1.status, 403);
        const r2 = await add(ctx, body(ctx, item), "key-ref-1", mgr.api);
        assert.equal(r2.status, 201, r2.body.message);
        assert.equal(await stockOf(ctx, item), 10);
    });

    test("without the index the lookup still replays (safe fallback)", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        try { await M("StockBatch").collection.dropIndex("organizationId_1_clientRequestId_1"); } catch { /* not built yet */ }
        const a = await add(ctx, body(ctx, item), "key-noidx");
        const b = await add(ctx, body(ctx, item), "key-noidx");
        assert.equal(a.status, 201);
        assert.equal(b.status, 200);
        assert.equal(await stockOf(ctx, item), 10);
        await M("StockBatch").syncIndexes();
    });

    test("opening flag is part of the request fingerprint", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await add(ctx, body(ctx, item), "key-open-fp");
        const r = await add(ctx, body(ctx, item, { opening: true }), "key-open-fp");
        assert.equal(r.status, 409);
    });
});

describe("schema", () => {
    test("StockBatch has the partial unique index and is in INDEX_MODELS", async () => {
        assert.ok(INDEX_MODELS.includes(M("StockBatch")));
        const idx = M("StockBatch").schema.indexes()
            .find(([k]) => k.clientRequestId === 1 && k.organizationId === 1);
        assert.ok(idx);
        assert.equal(idx[1].unique, true);
        assert.deepEqual(idx[1].partialFilterExpression, { clientRequestId: { $type: "string" } });
    });
});

describe("opening stock line in the Stock report", () => {
    const report = async (api) => {
        const r = await api.get("/reports/period/stock?period=day");
        assert.equal(r.status, 200, r.body.message);
        return r.body.data.movements;
    };

    test("opening stock is its own line, not in Bought in", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        // product created with opening stock (itemService)
        const made = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Opening Rice", unit: "kg", costPrice: 50, sellingPrice: 70,
            openingStock: [{ branchId: id(ctx.branch), quantity: 4 }, { branchId: id(b2), quantity: 2.5 }],
        });
        assert.equal(made.status, 201, made.body.message);
        // setup Opening stock step: stock/add with opening:true
        const other = await createItem(ctx, { costPrice: 20 });
        const o = await add(ctx, body(ctx, other, { quantity: 5, costPrice: 20, opening: true }));
        assert.equal(o.status, 201, o.body.message);
        assert.equal(o.body.data.movement.kind, "opening");
        // a normal purchase
        const p = await add(ctx, body(ctx, other, { quantity: 3, costPrice: 20 }));
        assert.equal(p.body.data.movement.kind, undefined);

        const mv = await report(ctx.api);
        assert.deepEqual(mv.total.openingStock, { units: 11.5, value: 4 * 50 + 2.5 * 50 + 100 });
        assert.deepEqual(mv.total.purchased, { units: 3, value: 60 });
        const row2 = mv.branches.find((b) => b.branchId === id(b2));
        assert.deepEqual(row2.openingStock, { units: 2.5, value: 125 });
        assert.deepEqual(row2.purchased, { units: 0, value: 0 });

        const m = await M("StockMovement").find({ itemId: made.body.data._id }).lean();
        assert.ok(m.every((x) => x.type === "purchase" && x.kind === "opening"));
    });

    test("old movements without kind stay in Bought in; empty report has the zero line", async () => {
        const ctx = await seedOrg();
        const mv0 = await report(ctx.api);
        assert.deepEqual(mv0.total.openingStock, { units: 0, value: 0 });
        const item = await createItem(ctx);
        await add(ctx, body(ctx, item));
        await M("StockMovement").collection.updateMany({ organizationId: ctx.org._id }, { $unset: { kind: "" } });
        const mv = await report(ctx.api);
        assert.deepEqual(mv.total.purchased, { units: 10, value: 1000 });
        assert.deepEqual(mv.total.openingStock, { units: 0, value: 0 });
    });

    test("opening flag does not change stock, batch, value or the books", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const r = await add(ctx, body(ctx, item, { opening: true }));
        assert.equal(r.status, 201);
        assert.equal(await stockOf(ctx, item), 10);
        const batch = await M("StockBatch").findById(r.body.data.batch._id).lean();
        assert.equal(batch.remainingQuantity, 10);
        const snap = (await ctx.api.get("/reports/period/stock?period=day")).body.data.onHand;
        assert.equal(snap.stockValue, 1000);
    });

    test("opening must be a boolean", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const r = await add(ctx, body(ctx, item, { opening: "maybe" }));
        assert.equal(r.status, 400);
    });
});
