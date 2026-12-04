// Only the owner and staff with sales.editPrice may charge a price other than
// the product's price. Online that is refused; an offline sale (the counter
// may have an older cached price) is kept and flagged for review.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const body = (ctx, itemId, sellingPrice, extra = {}) => ({
    branchId: ctx.branch._id.toString(),
    paymentType: "cash",
    items: [{ itemId, quantity: 1, sellingPrice }],
    amountPaid: sellingPrice,
    ...extra,
});

async function shop() {
    const ctx = await seedOrg();
    const item = await createItem(ctx, { sellingPrice: 150 });
    await stockIn(ctx, item._id, 10, 100);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, item, cashier, manager };
}

const stockOf = async (ctx, itemId) =>
    (await mongoose.model("Stock").findOne({ branchId: ctx.branch._id, itemId }).lean()).quantity;

describe("who may change the selling price", () => {
    test("cashier online: a different price is refused and nothing is sold", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, 90));
        assert.equal(res.status, 403);
        assert.match(res.body.message, /can't change the price/);
        assert.equal(await stockOf(ctx, item._id), 10);
    });

    test("cashier online at the product's price is fine", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, 150));
        assert.equal(res.status, 201, res.body.message);
    });

    test("manager (sales.editPrice by default) and owner may change the price", async () => {
        const { ctx, item, manager } = await shop();
        assert.equal((await manager.api.post("/sales", body(ctx, item._id, 140))).status, 201);
        assert.equal((await ctx.api.post("/sales", body(ctx, item._id, 120))).status, 201);
    });

    test("cashier offline with an old price: kept, flagged price_changed with the current price", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post(
            "/sales",
            body(ctx, item._id, 130, { offline: true, soldAt: new Date().toISOString() }),
            { "Idempotency-Key": "offline-old-price-1" }
        );
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.needsReview, true);
        assert.deepEqual(res.body.data.reviewReasons, ["price_changed"]);
        assert.equal(res.body.data.items[0].listPrice, 150);
        assert.equal(res.body.data.items[0].sellingPrice, 130);
    });
});
