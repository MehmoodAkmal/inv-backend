// Only the owner and staff with sales.editPrice (off by default for managers
// and cashiers) may charge a price other than the product's price. Online that
// is refused; an offline sale (the counter may have an older cached price) is
// kept and flagged for review.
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

    test("manager online: a different price is refused with the same message, nothing is sold", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/sales", body(ctx, item._id, 140));
        assert.equal(res.status, 403);
        assert.equal(res.body.message, `You can't change the price of "${item.name}". Its price is 150.`);
        assert.equal(await stockOf(ctx, item._id), 10);
    });

    test("manager online at the product's price is fine", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/sales", body(ctx, item._id, 150));
        assert.equal(res.status, 201, res.body.message);
    });

    test("manager with a user override sales.editPrice=true may change the price", async () => {
        const { ctx, item, manager } = await shop();
        const put = await ctx.api.put(`/permissions/users/${manager.user._id}`, {
            permissions: { sales: { editPrice: true } },
        });
        assert.equal(put.status, 200, put.body.message);
        const res = await manager.api.post("/sales", body(ctx, item._id, 140));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].sellingPrice, 140);
        assert.equal(res.body.data.needsReview, false);
    });

    test("manager role default sales.editPrice=true (org setting) still allows a different price", async () => {
        const { ctx, item, manager } = await shop();
        const put = await ctx.api.put("/permissions/roles/manager", {
            permissions: { sales: { editPrice: true } },
        });
        assert.equal(put.status, 200, put.body.message);
        const res = await manager.api.post("/sales", body(ctx, item._id, 140));
        assert.equal(res.status, 201, res.body.message);
    });

    test("owner may change the price", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", body(ctx, item._id, 120));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].sellingPrice, 120);
    });

    test("manager offline with an old price: kept, flagged price_changed", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post(
            "/sales",
            body(ctx, item._id, 130, { offline: true, soldAt: new Date().toISOString() }),
            { "Idempotency-Key": "offline-old-price-manager-1" }
        );
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.needsReview, true);
        assert.ok(res.body.data.reviewReasons.includes("price_changed"));
        assert.equal(res.body.data.items[0].listPrice, 150);
        assert.equal(res.body.data.items[0].sellingPrice, 130);
    });

    test("cashier at the list price with a discount within the limit is fine; bigger ones are refused (A2)", async () => {
        const { ctx, item, cashier } = await shop();
        const some = await cashier.api.post("/sales", body(ctx, item._id, 150, { discount: 7.5, amountPaid: 142.5 }));
        assert.equal(some.status, 201, some.body.message);
        const over = await cashier.api.post("/sales", body(ctx, item._id, 150, { discount: 20, amountPaid: 130 }));
        assert.equal(over.status, 403);
        assert.equal(over.body.code, "DISCOUNT_LIMIT");
        const all = await cashier.api.post("/sales", body(ctx, item._id, 150, { discount: 150, amountPaid: 0 }));
        assert.equal(all.status, 400);
        assert.equal(all.body.code, "BUSINESS_RULE");
    });

    test("cashier with a discount above the subtotal: 400 errors.discount, nothing sold", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, 150, { discount: 151, amountPaid: 0 }));
        assert.equal(res.status, 400);
        assert.ok(res.body.errors?.discount, JSON.stringify(res.body));
        assert.equal(await stockOf(ctx, item._id), 10);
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
