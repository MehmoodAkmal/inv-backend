// Phase 1 gate: sales, stock in and payments stay correct under concurrency
// and roll back completely when any part fails.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, createItem, stockIn, cashSale } from "./helpers.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const Stock = () => mongoose.model("Stock");
const StockBatch = () => mongoose.model("StockBatch");
const StockMovement = () => mongoose.model("StockMovement");
const Sale = () => mongoose.model("Sale");
const Customer = () => mongoose.model("Customer");
const LedgerEntry = () => mongoose.model("LedgerEntry");

async function stockQty(ctx, itemId) {
    const doc = await Stock().findOne({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId }).lean();
    return doc?.quantity ?? 0;
}

describe("sales", () => {
    test("uses FIFO batch cost and records the movement", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        await stockIn(ctx, item._id, 5, 120);

        const res = await ctx.api.post("/sales", cashSale(ctx, item._id, 7));
        assert.equal(res.status, 201, res.body.message);

        const line = res.body.data.items[0];
        assert.equal(line.costPriceAtSale, 740 / 7); // (5×100 + 2×120) / 7, not rounded
        assert.deepEqual(line.batchAllocations.map((b) => b.quantity), [5, 2]);
        assert.equal(await stockQty(ctx, item._id), 3);

        const batches = await StockBatch().find({ itemId: item._id }).sort({ createdAt: 1 }).lean();
        assert.deepEqual(batches.map((b) => [b.remainingQuantity, b.status]), [[0, "depleted"], [3, "active"]]);

        const saleMove = await StockMovement().findOne({ itemId: item._id, type: "sale" }).lean();
        assert.equal(saleMove.previousQuantity, 10);
        assert.equal(saleMove.newQuantity, 3);
    });

    test("20 parallel sales of the last 10 units: exactly 10 succeed, no oversell", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);

        const results = await Promise.all(
            Array.from({ length: 20 }, () => ctx.api.post("/sales", cashSale(ctx, item._id, 1)))
        );
        const ok = results.filter((r) => r.status === 201);
        const refused = results.filter((r) => r.status === 400);

        assert.equal(ok.length, 10);
        assert.equal(refused.length, 10);
        for (const r of refused) assert.match(r.body.message, /Insufficient stock/);

        assert.equal(await stockQty(ctx, item._id), 0);
        const batchLeft = await StockBatch().aggregate([
            { $match: { itemId: new mongoose.Types.ObjectId(item._id) } },
            { $group: { _id: null, left: { $sum: "$remainingQuantity" } } },
        ]);
        assert.equal(batchLeft[0].left, 0);
        assert.equal(await Sale().countDocuments({ organizationId: ctx.org._id }), 10);
        assert.equal(await StockMovement().countDocuments({ itemId: item._id, type: "sale" }), 10);
    });

    test("one short line rolls back the whole sale", async () => {
        const ctx = await seedOrg();
        const a = await createItem(ctx);
        const b = await createItem(ctx);
        await stockIn(ctx, a._id, 5, 100);
        await stockIn(ctx, b._id, 1, 100);

        const res = await ctx.api.post("/sales", {
            branchId: ctx.branch._id.toString(),
            paymentType: "cash",
            items: [
                { itemId: a._id, quantity: 2, sellingPrice: 150 },
                { itemId: b._id, quantity: 3, sellingPrice: 150 },
            ],
            amountPaid: 750,
        });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /Insufficient stock/);

        assert.equal(await stockQty(ctx, a._id), 5, "item A stock must be restored");
        const batchA = await StockBatch().findOne({ itemId: a._id }).lean();
        assert.equal(batchA.remainingQuantity, 5);
        assert.equal(await Sale().countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal(await StockMovement().countDocuments({ organizationId: ctx.org._id, type: "sale" }), 0);
    });

    test("the same Idempotency-Key records the sale once, even in parallel", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);

        const headers = { "Idempotency-Key": "pos-device-1-sale-42" };
        const results = await Promise.all(
            Array.from({ length: 5 }, () => ctx.api.post("/sales", cashSale(ctx, item._id, 2), headers))
        );
        for (const r of results) assert.ok([200, 201].includes(r.status), r.body.message);

        const ids = new Set(results.map((r) => r.body.data._id));
        assert.equal(ids.size, 1);
        assert.equal(results.filter((r) => r.status === 201).length, 1);
        assert.equal(await stockQty(ctx, item._id), 8);
        assert.equal(await Sale().countDocuments({ organizationId: ctx.org._id }), 1);
    });

    test("credit sale with part payment writes both ledger entries and the balance", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const customer = await Customer().create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Aslam" });

        const res = await ctx.api.post("/sales", {
            branchId: ctx.branch._id.toString(),
            paymentType: "credit",
            customerId: customer._id.toString(),
            items: [{ itemId: item._id, quantity: 2, sellingPrice: 250 }],
            amountPaid: 200,
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.balanceDue, 300);

        const fresh = await Customer().findById(customer._id).lean();
        assert.equal(fresh.currentBalance, 300);

        const entries = await LedgerEntry().find({ customerId: customer._id }).sort({ createdAt: 1, _id: 1 }).lean();
        assert.deepEqual(entries.map((e) => [e.type, e.amount, e.balanceAfter]), [
            ["sale", 500, 500],
            ["payment", 200, 300],
        ]);
    });
});

describe("payments", () => {
    async function customerOwing(ctx, amount) {
        return Customer().create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Bashir",
            openingBalance: amount, currentBalance: amount,
        });
    }

    test("parallel payments can never take a balance below zero", async () => {
        const ctx = await seedOrg();
        const customer = await customerOwing(ctx, 100);

        const results = await Promise.all(
            Array.from({ length: 5 }, () => ctx.api.post("/payments", {
                customerId: customer._id.toString(),
                branchId: ctx.branch._id.toString(),
                amount: 30,
            }))
        );
        const ok = results.filter((r) => r.status === 201).length;
        assert.equal(ok, 3);

        const fresh = await Customer().findById(customer._id).lean();
        assert.equal(fresh.currentBalance, 10);
        assert.equal(await LedgerEntry().countDocuments({ customerId: customer._id, type: "payment" }), 3);
    });

    test("overpayment is refused and nothing is written", async () => {
        const ctx = await seedOrg();
        const customer = await customerOwing(ctx, 50);

        const res = await ctx.api.post("/payments", {
            customerId: customer._id.toString(), branchId: ctx.branch._id.toString(), amount: 80,
        });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /exceeds outstanding balance/);
        assert.equal((await Customer().findById(customer._id).lean()).currentBalance, 50);
        assert.equal(await LedgerEntry().countDocuments({ customerId: customer._id }), 0);
    });

    test("the same Idempotency-Key records the payment once", async () => {
        const ctx = await seedOrg();
        const customer = await customerOwing(ctx, 100);
        const body = { customerId: customer._id.toString(), branchId: ctx.branch._id.toString(), amount: 40 };
        const headers = { "Idempotency-Key": "payment-abc" };

        const first = await ctx.api.post("/payments", body, headers);
        const second = await ctx.api.post("/payments", body, headers);
        assert.equal(first.status, 201);
        assert.equal(second.status, 200);
        assert.equal(second.body.data.entry._id, first.body.data.entry._id);
        assert.equal((await Customer().findById(customer._id).lean()).currentBalance, 60);
    });
});

describe("stock in", () => {
    test("parallel stock-in on a new item adds up in one stock record", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);

        const results = await Promise.all(
            Array.from({ length: 5 }, () => ctx.api.post("/stock/add", {
                itemId: item._id, branchId: ctx.branch._id.toString(), quantity: 2,
            }))
        );
        for (const r of results) assert.equal(r.status, 201, r.body.message);

        const docs = await Stock().find({ itemId: item._id }).lean();
        assert.equal(docs.length, 1);
        assert.equal(docs[0].quantity, 10);
        assert.equal(await StockBatch().countDocuments({ itemId: item._id }), 5);
    });

    test("items without a barcode can be created side by side", async () => {
        const ctx = await seedOrg();
        await createItem(ctx);
        await createItem(ctx); // throws if the barcode index treats two blanks as duplicates
    });
});

describe("authentication", () => {
    test("missing or invalid token returns 401", async () => {
        const none = await request(app).get("/api/v1/sales");
        assert.equal(none.status, 401);

        const bad = await request(app).get("/api/v1/sales").set("Authorization", "Bearer not-a-real-token");
        assert.equal(bad.status, 401);
    });
});
