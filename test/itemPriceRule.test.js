// Forms phase 5b: "Selling price can't be lower than cost price" on product
// create/edit. Equal prices are fine; stock in is never blocked; a legacy
// product already selling below cost can still be renamed.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem } from "./helpers.js";
import Item from "../src/Schemas/item.js";
import StockMovement from "../src/Schemas/stockMovement.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import Stock from "../src/Schemas/stock.js";
import { assertPriceNotBelowCost } from "../src/services/itemService.js";
import { AppError } from "../src/utils/transaction.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (doc) => String(doc._id);
const MESSAGE = "Selling price can't be lower than cost price";
const EXPECTED = { success: false, message: MESSAGE, code: "BUSINESS_RULE", errors: { sellingPrice: MESSAGE } };

/** A product saved before the rule existed (straight through the model). */
async function legacyBadItem(ctx, overrides = {}) {
    return Item.create({
        organizationId: ctx.org._id,
        categoryId: ctx.category._id,
        name: "Old Loss Leader",
        sku: `OLD-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        unit: "piece",
        costPrice: 200,
        sellingPrice: 150,
        ...overrides,
    });
}

describe("assertPriceNotBelowCost", () => {
    test("throws a BUSINESS_RULE AppError tagged sellingPrice when sell < cost", () => {
        assert.throws(() => assertPriceNotBelowCost({ costPrice: 10, sellingPrice: 9.99 }), (err) => {
            assert.ok(err instanceof AppError);
            assert.equal(err.status, 400);
            assert.equal(err.message, MESSAGE);
            assert.equal(err.code, "BUSINESS_RULE");
            assert.equal(err.field, "sellingPrice");
            return true;
        });
    });

    test("allows equal and higher prices", () => {
        assertPriceNotBelowCost({ costPrice: 10, sellingPrice: 10 });
        assertPriceNotBelowCost({ costPrice: 10, sellingPrice: 11 });
        assertPriceNotBelowCost({ costPrice: 0, sellingPrice: 0 });
    });
});

describe("POST /items price rule", () => {
    test("sell < cost: 400 BUSINESS_RULE with errors.sellingPrice, nothing saved", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Cheap Rice", costPrice: 200, sellingPrice: 150,
        });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, EXPECTED);
        assert.equal(await Item.countDocuments({ organizationId: ctx.org._id, name: "Cheap Rice" }), 0);
    });

    test("equal prices: 201", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Break Even", costPrice: 150, sellingPrice: 150,
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.sellingPrice, 150);
    });

    test("with openingStock and sell < cost: 400, no item, movement, batch or stock", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Stocked Loss", costPrice: 300, sellingPrice: 100,
            openingStock: [{ branchId: id(ctx.branch), quantity: 10 }],
        }, { "Idempotency-Key": "price-rule-opening-1" });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, EXPECTED);

        const orgFilter = { organizationId: ctx.org._id };
        assert.equal(await Item.countDocuments(orgFilter), 0);
        assert.equal(await StockMovement.countDocuments(orgFilter), 0);
        assert.equal(await StockBatch.countDocuments(orgFilter), 0);
        assert.equal(await Stock.countDocuments(orgFilter), 0);
    });

    test("a replayed Idempotency-Key still returns the original item", async () => {
        const ctx = await seedOrg();
        const headers = { "Idempotency-Key": "price-rule-replay-1" };
        const body = { categoryId: id(ctx.category), name: "Replay Rice", costPrice: 100, sellingPrice: 120 };
        const first = await ctx.api.post("/items", body, headers);
        assert.equal(first.status, 201, first.body.message);

        // Same key, even with a body that would now break the rule: the first item comes back.
        const again = await ctx.api.post("/items", { ...body, sellingPrice: 50 }, headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data._id, first.body.data._id);
        assert.equal(again.body.data.sellingPrice, 120);
    });
});

describe("PUT /items/:id price rule", () => {
    test("name-only edit on a legacy item selling below cost: 200", async () => {
        const ctx = await seedOrg();
        const legacy = await legacyBadItem(ctx);
        const res = await ctx.api.put(`/items/${legacy._id}`, { name: "Old Loss Leader Renamed" });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.name, "Old Loss Leader Renamed");
    });

    test("both prices sent but unchanged on a legacy bad item: 200", async () => {
        const ctx = await seedOrg();
        const legacy = await legacyBadItem(ctx);
        const res = await ctx.api.put(`/items/${legacy._id}`, {
            name: "Legacy Same Prices", costPrice: 200, sellingPrice: 150,
        });
        assert.equal(res.status, 200, res.body.message);
    });

    test("both prices unchanged on a good item: 200", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const res = await ctx.api.put(`/items/${item._id}`, { costPrice: 100, sellingPrice: 150 });
        assert.equal(res.status, 200, res.body.message);
    });

    test("raising costPrice above the selling price: 400, item unchanged", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const res = await ctx.api.put(`/items/${item._id}`, { costPrice: 160 });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, EXPECTED);
        const saved = await Item.findById(item._id).lean();
        assert.equal(saved.costPrice, 100);
    });

    test("lowering sellingPrice below cost: 400", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const res = await ctx.api.put(`/items/${item._id}`, { sellingPrice: 99 });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, EXPECTED);
    });

    test("changing a price on a legacy item while still below cost: 400", async () => {
        const ctx = await seedOrg();
        const legacy = await legacyBadItem(ctx);
        const res = await ctx.api.put(`/items/${legacy._id}`, { sellingPrice: 180 });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, EXPECTED);
    });

    test("fixing a legacy item's prices: 200", async () => {
        const ctx = await seedOrg();
        const legacy = await legacyBadItem(ctx);
        const res = await ctx.api.put(`/items/${legacy._id}`, { sellingPrice: 200 });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.sellingPrice, 200);
    });
});

describe("POST /stock/add is not blocked", () => {
    test("stock in at a cost above the item's selling price: 201", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const res = await ctx.api.post("/stock/add", {
            itemId: item._id, branchId: id(ctx.branch), quantity: 5, costPrice: 175,
        });
        assert.equal(res.status, 201, res.body.message);
    });
});
