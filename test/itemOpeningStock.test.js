// POST /items with openingStock: the product and the stock the shop already
// has are saved together, or not at all.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => (x?._id ?? x).toString();

let n = 0;
const body = (ctx, extra = {}) => {
    n += 1;
    return {
        categoryId: id(ctx.category),
        name: `Opening Item ${n}`,
        unit: "kg",
        costPrice: 200,
        sellingPrice: 260,
        ...extra,
    };
};

const counts = async (ctx) => ({
    items: await M("Item").countDocuments({ organizationId: ctx.org._id }),
    batches: await M("StockBatch").countDocuments({ organizationId: ctx.org._id }),
    movements: await M("StockMovement").countDocuments({ organizationId: ctx.org._id }),
    stocks: await M("Stock").countDocuments({ organizationId: ctx.org._id }),
});

describe("POST /items with openingStock", () => {
    test("creates the item with batches, movements and balances in two branches", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Multan");

        const res = await ctx.api.post("/items", body(ctx, {
            openingStock: [
                { branchId: id(ctx.branch), quantity: 12.5 },
                { branchId: id(b2), quantity: 3 },
            ],
        }));
        assert.equal(res.status, 201, res.body.message);
        const item = res.body.data;
        assert.ok(item._id && item.sku);
        assert.equal(item.clientRequestId, undefined);
        assert.deepEqual(item.openingStock, [
            { branchId: id(ctx.branch), quantity: 12.5 },
            { branchId: id(b2), quantity: 3 },
        ]);

        for (const [branch, qty] of [[ctx.branch, 12.5], [b2, 3]]) {
            const stock = await M("Stock").findOne({ itemId: item._id, branchId: branch._id }).lean();
            assert.equal(stock.quantity, qty);

            const batches = await M("StockBatch").find({ itemId: item._id, branchId: branch._id }).lean();
            assert.equal(batches.length, 1);
            assert.equal(batches[0].costPrice, 200);
            assert.equal(batches[0].initialQuantity, qty);
            assert.equal(batches[0].remainingQuantity, qty);
            assert.equal(batches[0].status, "active");

            const moves = await M("StockMovement").find({ itemId: item._id, branchId: branch._id }).lean();
            assert.equal(moves.length, 1);
            assert.equal(moves[0].type, "purchase");
            assert.equal(moves[0].quantity, qty);
            assert.equal(moves[0].previousQuantity, 0);
            assert.equal(moves[0].newQuantity, qty);
            assert.equal(moves[0].costPrice, 200);
            assert.equal(id(moves[0].batchId), id(batches[0]));
            assert.equal(id(moves[0].createdBy), id(ctx.admin));
        }
    });

    test("an inactive branch in one row creates nothing, not even the item", async () => {
        const ctx = await seedOrg();
        const closed = await M("Branch").create({ organizationId: ctx.org._id, name: "Closed", isActive: false });
        const before = await counts(ctx);

        const res = await ctx.api.post("/items", body(ctx, {
            name: "Never Saved",
            openingStock: [
                { branchId: id(ctx.branch), quantity: 5 },
                { branchId: id(closed), quantity: 2 },
            ],
        }));
        assert.equal(res.status, 400);
        assert.match(res.body.message, /branch/i);
        assert.deepEqual(await counts(ctx), before);
        assert.equal(await M("Item").countDocuments({ organizationId: ctx.org._id, name: "Never Saved" }), 0);
    });

    test("another organization's branch is refused and nothing is saved", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const before = await counts(ctx);
        const res = await ctx.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(other.branch), quantity: 5 }],
        }));
        assert.equal(res.status, 400);
        assert.deepEqual(await counts(ctx), before);
    });

    test("the same branch twice, zero or negative quantities are refused", async () => {
        const ctx = await seedOrg();
        const before = await counts(ctx);

        const dup = await ctx.api.post("/items", body(ctx, {
            openingStock: [
                { branchId: id(ctx.branch), quantity: 1 },
                { branchId: id(ctx.branch), quantity: 2 },
            ],
        }));
        assert.equal(dup.status, 400);
        assert.match(dup.body.message, /only once/);

        for (const quantity of [0, -3, "abc"]) {
            const res = await ctx.api.post("/items", body(ctx, {
                openingStock: [{ branchId: id(ctx.branch), quantity }],
            }));
            assert.equal(res.status, 400, `quantity ${quantity}`);
        }

        const tooMany = await ctx.api.post("/items", body(ctx, {
            openingStock: Array.from({ length: 51 }, () => ({ branchId: new mongoose.Types.ObjectId().toString(), quantity: 1 })),
        }));
        assert.equal(tooMany.status, 400);

        assert.deepEqual(await counts(ctx), before);
    });

    test("a manager without stock.addPurchase gets 403 and no item", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        await M("Permission").create({
            organizationId: ctx.org._id, role: "manager", userId: manager.user._id,
            permissions: { stock: { addPurchase: false } },
        });
        const before = await counts(ctx);

        const res = await manager.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(ctx.branch), quantity: 4 }],
        }));
        assert.equal(res.status, 403);
        assert.match(res.body.message, /permission to add stock/);
        assert.deepEqual(await counts(ctx), before);

        // Without opening stock the same manager can still create the product
        const plain = await manager.api.post("/items", body(ctx));
        assert.equal(plain.status, 201, plain.body.message);
    });

    test("staff can stock only their own branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Lahore");
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const before = await counts(ctx);

        const other = await manager.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(b2), quantity: 4 }],
        }));
        assert.equal(other.status, 403);
        assert.match(other.body.message, /assigned branch/);

        const both = await manager.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(ctx.branch), quantity: 4 }, { branchId: id(b2), quantity: 1 }],
        }));
        assert.equal(both.status, 403);
        assert.deepEqual(await counts(ctx), before);

        const own = await manager.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(ctx.branch), quantity: 4 }],
        }));
        assert.equal(own.status, 201, own.body.message);
        const stock = await M("Stock").findOne({ itemId: own.body.data._id, branchId: ctx.branch._id }).lean();
        assert.equal(stock.quantity, 4);

        // A cashier allowed to create items and add stock is held to the same rule
        const cashier = await staffUser(ctx, "cashier", b2._id);
        await M("Permission").create({
            organizationId: ctx.org._id, role: "cashier", userId: cashier.user._id,
            permissions: { items: { create: true }, stock: { addPurchase: true } },
        });
        const cashOther = await cashier.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(ctx.branch), quantity: 1 }],
        }));
        assert.equal(cashOther.status, 403);
        const cashOwn = await cashier.api.post("/items", body(ctx, {
            openingStock: [{ branchId: id(b2), quantity: 1 }],
        }));
        assert.equal(cashOwn.status, 201, cashOwn.body.message);
    });

    test("the same Idempotency-Key twice creates one item and one set of stock", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Karachi");
        const payload = body(ctx, {
            name: "Double Click Rice",
            openingStock: [{ branchId: id(ctx.branch), quantity: 10 }, { branchId: id(b2), quantity: 2 }],
        });
        const headers = { "Idempotency-Key": "new-item-key-1" };

        const first = await ctx.api.post("/items", payload, headers);
        assert.equal(first.status, 201, first.body.message);
        const second = await ctx.api.post("/items", payload, headers);
        assert.equal(second.status, 200, second.body.message);
        assert.equal(second.body.data._id, first.body.data._id);
        assert.deepEqual(second.body.data.openingStock, first.body.data.openingStock);

        // Both at the same moment
        const [a, b] = await Promise.all([
            ctx.api.post("/items", { ...payload, name: "Race Rice" }, { "Idempotency-Key": "new-item-key-2" }),
            ctx.api.post("/items", { ...payload, name: "Race Rice" }, { "Idempotency-Key": "new-item-key-2" }),
        ]);
        assert.ok([a.status, b.status].includes(201), `${a.status} ${a.body.message} / ${b.status} ${b.body.message}`);
        assert.equal(a.body.data._id, b.body.data._id);

        for (const name of ["Double Click Rice", "Race Rice"]) {
            const items = await M("Item").find({ organizationId: ctx.org._id, name }).lean();
            assert.equal(items.length, 1, name);
            assert.equal(await M("StockBatch").countDocuments({ itemId: items[0]._id }), 2);
            assert.equal(await M("StockMovement").countDocuments({ itemId: items[0]._id }), 2);
            const main = await M("Stock").findOne({ itemId: items[0]._id, branchId: ctx.branch._id }).lean();
            assert.equal(main.quantity, 10);
        }

        // A different key is a different product
        const third = await ctx.api.post("/items", { ...payload, name: "Double Click Rice 2" }, { "Idempotency-Key": "new-item-key-3" });
        assert.equal(third.status, 201, third.body.message);
        assert.notEqual(third.body.data._id, first.body.data._id);
    });

    test("without openingStock the reply and data are as before", async () => {
        const ctx = await seedOrg();
        const before = await counts(ctx);
        const res = await ctx.api.post("/items", body(ctx, { name: "Plain Sugar", sku: "psg-1", barcode: " 123 " }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.message, "Item created successfully");
        assert.equal(res.body.data.name, "Plain Sugar");
        assert.equal(res.body.data.sku, "PSG-1");
        assert.equal(res.body.data.barcode, "123");
        assert.equal(res.body.data.openingStock, undefined);
        const after = await counts(ctx);
        assert.equal(after.items, before.items + 1);
        assert.equal(after.batches, before.batches);
        assert.equal(after.movements, before.movements);
        assert.equal(after.stocks, before.stocks);

        const dupSku = await ctx.api.post("/items", body(ctx, { sku: "PSG-1" }));
        assert.equal(dupSku.status, 400);
        assert.match(dupSku.body.message, /already in use/);

        const empty = await ctx.api.post("/items", body(ctx, { openingStock: [] }));
        assert.equal(empty.status, 201, empty.body.message);
        assert.equal(empty.body.data.openingStock, undefined);

        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const denied = await cashier.api.post("/items", body(ctx));
        assert.equal(denied.status, 403);
    });
});
