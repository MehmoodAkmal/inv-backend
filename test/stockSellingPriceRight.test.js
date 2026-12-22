// Stock in needs stock.addPurchase, but changing the selling price is an
// Items: Edit act (QA phase 1, item 7). A price in the body is REFUSED (403,
// errors.sellingPrice), never silently ignored, unless the user is the owner
// or has items.edit. The purchase cost stays allowed.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, staffUser } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

async function shop() {
    const ctx = await seedOrg();
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, item, manager };
}

const body = (ctx, item, extra = {}) => ({
    itemId: item._id.toString(), branchId: ctx.branch._id.toString(), quantity: 5, ...extra,
});
const priceOf = async (item) => (await mongoose.model("Item").findById(item._id).lean());
const stockOf = async (ctx, item) =>
    (await mongoose.model("Stock").findOne({ branchId: ctx.branch._id, itemId: item._id }).lean())?.quantity ?? 0;
const batchCount = (item) => mongoose.model("StockBatch").countDocuments({ itemId: item._id });
const override = (ctx, user, permissions) => ctx.api.put(`/permissions/users/${user._id}`, { permissions });

describe("POST /stock/add: selling price needs items.edit", () => {
    test("manager (items.edit off by default) with a sellingPrice is refused with 403 and nothing changes", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/stock/add", body(ctx, item, { costPrice: 100, sellingPrice: 200 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.success, false);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.match(res.body.errors.sellingPrice, /Items: Edit/);
        assert.equal(res.body.message, res.body.errors.sellingPrice);
        // price unchanged, no stock, no batch
        assert.equal((await priceOf(item)).sellingPrice, 150);
        assert.equal(await stockOf(ctx, item), 0);
        assert.equal(await batchCount(item), 0);
    });

    test("manager is refused even when the price is the same as today's (refuse, never ignore)", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/stock/add", body(ctx, item, { sellingPrice: 150 }));
        assert.equal(res.status, 403);
        assert.equal(await stockOf(ctx, item), 0);
    });

    test("manager without a sellingPrice can still add stock (cost price allowed)", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/stock/add", body(ctx, item, { costPrice: 120 }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(await stockOf(ctx, item), 5);
        const after = await priceOf(item);
        assert.equal(after.costPrice, 120);
        assert.equal(after.sellingPrice, 150);
    });

    test("a manager with the items.edit user override may change the price", async () => {
        const { ctx, item, manager } = await shop();
        const put = await override(ctx, manager.user, { items: { edit: true } });
        assert.equal(put.status, 200, put.body.message);
        const res = await manager.api.post("/stock/add", body(ctx, item, { costPrice: 110, sellingPrice: 210 }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal((await priceOf(item)).sellingPrice, 210);
        assert.equal(await stockOf(ctx, item), 5);
    });

    test("the manager role default items.edit=true (org setting) allows it, switching it off refuses again", async () => {
        const { ctx, item, manager } = await shop();
        assert.equal((await ctx.api.put("/permissions/roles/manager", { permissions: { items: { edit: true } } })).status, 200);
        const ok = await manager.api.post("/stock/add", body(ctx, item, { sellingPrice: 180 }));
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal((await priceOf(item)).sellingPrice, 180);

        assert.equal((await override(ctx, manager.user, { items: { edit: false } })).status, 200);
        const refused = await manager.api.post("/stock/add", body(ctx, item, { sellingPrice: 190 }));
        assert.equal(refused.status, 403);
        assert.equal((await priceOf(item)).sellingPrice, 180);
    });

    test("owner may always change the price", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/stock/add", body(ctx, item, { costPrice: 100, sellingPrice: 175 }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal((await priceOf(item)).sellingPrice, 175);
    });

    test("a cashier granted stock.addPurchase but not items.edit is refused too", async () => {
        const { ctx, item } = await shop();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await override(ctx, cashier.user, { stock: { addPurchase: true } })).status, 200);
        const refused = await cashier.api.post("/stock/add", body(ctx, item, { sellingPrice: 999 }));
        assert.equal(refused.status, 403);
        assert.equal((await priceOf(item)).sellingPrice, 150);
        const ok = await cashier.api.post("/stock/add", body(ctx, item));
        assert.equal(ok.status, 201, ok.body.message);
    });

    test("default cashier cannot reach stock in at all", async () => {
        const { ctx, item } = await shop();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.post("/stock/add", body(ctx, item, { sellingPrice: 999 }));
        assert.equal(res.status, 403);
        assert.equal((await priceOf(item)).sellingPrice, 150);
    });

    test("another branch with a price is still 403", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/stock/add", {
            itemId: item._id.toString(), branchId: new mongoose.Types.ObjectId().toString(), quantity: 1, sellingPrice: 160,
        });
        assert.equal(res.status, 403);
    });
});
