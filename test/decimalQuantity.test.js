// QA Phase 1, step A1: decimal quantities. kg and litre items accept up to 3
// decimals, piece, bag and box stay whole numbers, in every service that
// takes a quantity. Stock never carries float noise (0.1 + 0.2), FIFO lots,
// COGS and the books stay exact.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
    startApp, stopApp, seedOrg, createItem, stockIn, addBranch,
} from "./helpers.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { roundQty, lineAmount, hasValidDecimals, assertQtyForUnit } from "../src/utils/quantity.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `decimal-${Date.now()}-${++n}` });

async function stockQty(ctx, itemId, branchId = ctx.branch._id) {
    const doc = await M("Stock").findOne({ organizationId: ctx.org._id, branchId, itemId }).lean();
    return doc?.quantity ?? 0;
}
async function lots(ctx, itemId, branchId = ctx.branch._id) {
    return M("StockBatch").find({ organizationId: ctx.org._id, branchId, itemId }).sort({ createdAt: 1, _id: 1 }).lean();
}
function sale(ctx, itemId, quantity, price, extra = {}) {
    return {
        branchId: id(ctx.branch), paymentType: "cash",
        items: [{ itemId, quantity, sellingPrice: price }],
        amountPaid: lineAmount(quantity, price), ...extra,
    };
}
const add = (ctx, itemId, quantity, costPrice, extra = {}) =>
    ctx.api.post("/stock/add", { itemId, branchId: id(ctx.branch), quantity, costPrice, ...extra });

describe("quantity helpers", () => {
    test("roundQty removes float noise and negative zero", () => {
        assert.equal(0.1 + 0.2, 0.30000000000000004);
        assert.equal(roundQty(0.1 + 0.2), 0.3);
        assert.equal(roundQty(-1e-15), 0);
        assert.ok(Object.is(roundQty(-1e-15), 0));
        assert.equal(roundQty(12.3754), 12.375);
    });

    test("hasValidDecimals allows 3 decimals only", () => {
        assert.equal(hasValidDecimals(12.375), true);
        assert.equal(hasValidDecimals(0.1 + 0.2), true);
        assert.equal(hasValidDecimals(0.0004), false);
        assert.equal(hasValidDecimals(1.2345), false);
    });

    test("lineAmount keeps whole quantities as before and drops float noise for fractions", () => {
        assert.equal(2.5 * 19.99, 49.974999999999994);
        assert.equal(lineAmount(2.5, 19.99), 49.98);
        assert.equal(lineAmount(3, 10.5), 31.5);
        assert.equal(lineAmount(0.25, 340), 85);
        assert.equal(lineAmount(1.333, 99.9), 133.17);
    });

    test("assertQtyForUnit: whole units refuse fractions, kg and litre accept them", () => {
        assert.throws(() => assertQtyForUnit("piece", 2.5), (e) => e.status === 400 && e.field === "quantity");
        assert.throws(() => assertQtyForUnit("bag", 0.5), (e) => e.code === "VALIDATION_ERROR");
        assert.throws(() => assertQtyForUnit("kg", 1.2345), (e) => e.status === 400);
        assertQtyForUnit("kg", 2.5);
        assertQtyForUnit("litre", 0.001);
        assertQtyForUnit("piece", 3);
        assertQtyForUnit("box", 3.0);
    });
});

describe("sales with decimal quantities", () => {
    test("a kg item sells in fractions: stock, line total, cost and movement are exact", async () => {
        const ctx = await seedOrg();
        const rice = await createItem(ctx, { name: "Rice", unit: "kg", costPrice: 200, sellingPrice: 340 });
        await stockIn(ctx, rice._id, 12.5, 200);

        const res = await ctx.api.post("/sales", sale(ctx, rice._id, 0.25, 340));
        assert.equal(res.status, 201, res.body.message);
        const s = res.body.data;
        assert.equal(s.items[0].quantity, 0.25);
        assert.equal(s.items[0].lineTotal, 85);
        assert.equal(s.items[0].costPriceAtSale, 200);
        assert.equal(s.subtotal, 85);
        assert.equal(s.totalAmount, 85);
        assert.equal(await stockQty(ctx, rice._id), 12.25);
        const mv = await M("StockMovement").findOne({ itemId: rice._id, type: "sale" }).lean();
        assert.equal(mv.quantity, 0.25);
        assert.equal(mv.previousQuantity, 12.5);
        assert.equal(mv.newQuantity, 12.25);
    });

    test("a litre item sells 2.5 litre", async () => {
        const ctx = await seedOrg();
        const oil = await createItem(ctx, { name: "Oil", unit: "litre", costPrice: 400, sellingPrice: 550 });
        await stockIn(ctx, oil._id, 10, 400);
        const res = await ctx.api.post("/sales", sale(ctx, oil._id, 2.5, 550));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].lineTotal, 1375);
        assert.equal(await stockQty(ctx, oil._id), 7.5);
    });

    test("2.5 x 19.99 is 49.98 (no float drift in the line total or the subtotal)", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 10, sellingPrice: 19.99 });
        await stockIn(ctx, item._id, 5, 10);
        const res = await ctx.api.post("/sales", sale(ctx, item._id, 2.5, 19.99));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].lineTotal, 49.98);
        assert.equal(res.body.data.totalAmount, 49.98);
    });

    test("bag, piece and box refuse 2.5 with a field error on the line", async () => {
        const ctx = await seedOrg();
        for (const unit of ["bag", "piece", "box"]) {
            const item = await createItem(ctx, { unit, costPrice: 100, sellingPrice: 150 });
            await stockIn(ctx, item._id, 10, 100);
            const res = await ctx.api.post("/sales", sale(ctx, item._id, 2.5, 150));
            assert.equal(res.status, 400, unit);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(res.body.errors["items.0.quantity"], unit);
            assert.equal(await stockQty(ctx, item._id), 10, "nothing was taken");
        }
    });

    test("more than 3 decimals is refused, a quantity below 0.001 too", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 10, 100);
        for (const q of [0.0004, 1.2345, 0]) {
            const res = await ctx.api.post("/sales", sale(ctx, item._id, q, 150, { amountPaid: 0 }));
            assert.equal(res.status, 400, `qty ${q}`);
            assert.ok(res.body.errors["items.0.quantity"], `qty ${q}`);
        }
        assert.equal(await stockQty(ctx, item._id), 10);
    });

    test("0.1 + 0.2 style repeats never leave float noise: ten sales of 0.1 kg empty 1 kg exactly", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 30, sellingPrice: 50 });
        await stockIn(ctx, item._id, 1, 30);
        for (let i = 0; i < 10; i += 1) {
            const res = await ctx.api.post("/sales", sale(ctx, item._id, 0.1, 50));
            assert.equal(res.status, 201, `sale ${i}: ${res.body.message}`);
        }
        assert.equal(await stockQty(ctx, item._id), 0);
        const [batch] = await lots(ctx, item._id);
        assert.equal(batch.remainingQuantity, 0);
        assert.equal(batch.status, "depleted");
        const again = await ctx.api.post("/sales", sale(ctx, item._id, 0.001, 50, { amountPaid: 0.05 }));
        assert.equal(again.status, 400);
        assert.match(again.body.message, /Insufficient stock/);
    });

    test("2.5 litre then 0.1 litre repeatedly: stock is always a clean 3-decimal number", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "litre", costPrice: 100, sellingPrice: 160 });
        await stockIn(ctx, item._id, 3.5, 100);
        assert.equal((await ctx.api.post("/sales", sale(ctx, item._id, 2.5, 160))).status, 201);
        for (let i = 0; i < 10; i += 1) {
            assert.equal((await ctx.api.post("/sales", sale(ctx, item._id, 0.1, 160))).status, 201);
            const q = await stockQty(ctx, item._id);
            assert.equal(q, roundQty(q), `stock ${q} has float noise`);
        }
        assert.equal(await stockQty(ctx, item._id), 0);
    });

    test("selling more than the stock is refused, selling exactly the stock works", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 2.375, 100);
        const over = await ctx.api.post("/sales", sale(ctx, item._id, 2.376, 150));
        assert.equal(over.status, 400);
        assert.match(over.body.message, /available: 2\.375/);
        const ok = await ctx.api.post("/sales", sale(ctx, item._id, 2.375, 150));
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(await stockQty(ctx, item._id), 0);
    });

    test("FIFO across lots with decimals: oldest lot first, exact cost per lot", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 200 });
        await stockIn(ctx, item._id, 1.5, 100);
        await stockIn(ctx, item._id, 2.25, 120);
        await stockIn(ctx, item._id, 1, 150);

        const res = await ctx.api.post("/sales", sale(ctx, item._id, 2.5, 200));
        assert.equal(res.status, 201, res.body.message);
        const line = res.body.data.items[0];
        assert.deepEqual(line.batchAllocations.map((a) => [a.quantity, a.costPrice]), [[1.5, 100], [1, 120]]);
        // 1.5 x 100 + 1 x 120 = 270, so 108 a kg
        assert.equal(line.costPriceAtSale, 108);
        const [b1, b2, b3] = await lots(ctx, item._id);
        assert.deepEqual([b1.remainingQuantity, b1.status], [0, "depleted"]);
        assert.deepEqual([b2.remainingQuantity, b2.status], [1.25, "active"]);
        assert.deepEqual([b3.remainingQuantity, b3.status], [1, "active"]);
        assert.equal(await stockQty(ctx, item._id), 2.25);

        // The rest of lot 2, then 0.5 of lot 3.
        const res2 = await ctx.api.post("/sales", sale(ctx, item._id, 1.75, 200));
        assert.equal(res2.status, 201, res2.body.message);
        assert.deepEqual(res2.body.data.items[0].batchAllocations.map((a) => [a.quantity, a.costPrice]), [[1.25, 120], [0.5, 150]]);
        assert.equal(await stockQty(ctx, item._id), 0.5);
    });

    test("a credit sale with decimals keeps the customer balance exact", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 10, sellingPrice: 19.99 });
        await stockIn(ctx, item._id, 10, 10);
        const cust = (await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Bilal" })).body.data;
        const res = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id,
            items: [{ itemId: item._id, quantity: 2.5, sellingPrice: 19.99 }], amountPaid: 20,
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.balanceDue, 29.98);
        const c = await M("Customer").findById(cust._id).lean();
        assert.equal(c.currentBalance, 29.98);
    });
});

describe("offline sales are never refused for a quantity rule", () => {
    test("an offline sale of 2.5 bags is accepted and recorded (rounded to 3 decimals)", async () => {
        const ctx = await seedOrg();
        const bag = await createItem(ctx, { unit: "bag", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, bag._id, 10, 100);
        const res = await ctx.api.post("/sales", sale(ctx, bag._id, 2.5, 150, { offline: true }), key());
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].quantity, 2.5);
        assert.equal(await stockQty(ctx, bag._id), 7.5);
    });

    test("an offline sale of 1.23456 kg is rounded to 1.235; a replay returns the first sale", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 100 });
        await stockIn(ctx, item._id, 10, 100);
        const k = key();
        const body = sale(ctx, item._id, 1.23456, 100, { offline: true, amountPaid: 123.5 });
        const res = await ctx.api.post("/sales", body, k);
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].quantity, 1.235);
        assert.equal(res.body.data.totalAmount, 123.5);
        assert.equal(await stockQty(ctx, item._id), 8.765);
        const again = await ctx.api.post("/sales", body, k);
        assert.equal(again.status, 200);
        assert.equal(await stockQty(ctx, item._id), 8.765, "no second sale");
    });

    test("an offline sale that sells more than the stock keeps the decimal shortfall and is flagged", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 200 });
        await stockIn(ctx, item._id, 1.25, 100);
        const res = await ctx.api.post("/sales", sale(ctx, item._id, 2, 200, { offline: true }), key());
        assert.equal(res.status, 201, res.body.message);
        const line = res.body.data.items[0];
        assert.equal(line.shortQuantity, 0.75);
        assert.equal(res.body.data.needsReview, true);
        assert.equal(await stockQty(ctx, item._id), 0);
    });

    test("an offline sale of a tiny quantity never becomes zero", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 100 });
        await stockIn(ctx, item._id, 1, 100);
        const res = await ctx.api.post("/sales", sale(ctx, item._id, 0.0004, 100, { offline: true, amountPaid: 0.1 }), key());
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].quantity, 0.001);
    });
});

describe("returns with decimal quantities", () => {
    test("return 1.25 of 2.5 kg, then the rest: stock, refund and lots are exact", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 200 });
        await stockIn(ctx, item._id, 5, 100);
        const s = (await ctx.api.post("/sales", sale(ctx, item._id, 2.5, 200))).body.data;
        assert.equal(await stockQty(ctx, item._id), 2.5);

        const r1 = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: item._id, quantity: 1.25 }] });
        assert.equal(r1.status, 201, r1.body.message);
        assert.equal(r1.body.data.items[0].quantity, 1.25);
        assert.equal(r1.body.data.totalRefund, 250);
        assert.equal(r1.body.data.totalCost, 125);
        assert.equal(await stockQty(ctx, item._id), 3.75);
        let saleDoc = await M("Sale").findById(s._id).lean();
        assert.equal(saleDoc.items[0].returnedQuantity, 1.25);
        assert.equal(saleDoc.returnStatus, "partial");

        const tooMuch = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: item._id, quantity: 1.251 }] });
        assert.equal(tooMuch.status, 400);
        assert.match(tooMuch.body.message, /only 1\.25 left to return/);

        const r2 = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: item._id, quantity: 1.25 }] });
        assert.equal(r2.status, 201, r2.body.message);
        saleDoc = await M("Sale").findById(s._id).lean();
        assert.equal(saleDoc.items[0].returnedQuantity, 2.5);
        assert.equal(saleDoc.returnStatus, "full");
        assert.equal(await stockQty(ctx, item._id), 5);
        const mv = await M("StockMovement").find({ itemId: item._id, type: "sale_return" }).sort({ _id: 1 }).lean();
        assert.deepEqual(mv.map((m) => [m.quantity, m.newQuantity]), [[1.25, 3.75], [1.25, 5]]);
    });

    test("three returns of 0.1 of a 0.3 kg sale add up exactly (no 0.30000000000000004)", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 100 });
        await stockIn(ctx, item._id, 1, 100);
        const s = (await ctx.api.post("/sales", sale(ctx, item._id, 0.3, 100))).body.data;
        for (let i = 0; i < 3; i += 1) {
            const r = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: item._id, quantity: 0.1 }] });
            assert.equal(r.status, 201, `return ${i}: ${r.body.message}`);
        }
        const saleDoc = await M("Sale").findById(s._id).lean();
        assert.equal(saleDoc.items[0].returnedQuantity, 0.3);
        assert.equal(saleDoc.returnStatus, "full");
        assert.equal(await stockQty(ctx, item._id), 1);
        const more = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: item._id, quantity: 0.001 }] });
        assert.equal(more.status, 400);
    });

    test("a piece item cannot be returned in fractions; more than 3 decimals is refused", async () => {
        const ctx = await seedOrg();
        const piece = await createItem(ctx, { unit: "piece", costPrice: 100, sellingPrice: 150 });
        const kg = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, piece._id, 10, 100);
        await stockIn(ctx, kg._id, 10, 100);
        const s = (await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "cash", amountPaid: 600,
            items: [{ itemId: piece._id, quantity: 2, sellingPrice: 150 }, { itemId: kg._id, quantity: 2, sellingPrice: 150 }],
        })).body.data;
        const a = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: piece._id, quantity: 0.5 }] });
        assert.equal(a.status, 400);
        assert.ok(a.body.errors["items.0.quantity"]);
        const b = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: kg._id, quantity: 0.5555 }] });
        assert.equal(b.status, 400);
        assert.equal(b.body.code, "VALIDATION_ERROR");
        const ok = await ctx.api.post(`/sales/${s._id}/returns`, { items: [{ itemId: kg._id, quantity: 0.555 }] });
        assert.equal(ok.status, 201, ok.body.message);
    });
});

describe("stock in, opening stock, adjustments, counts, transfers", () => {
    test("stock in 12.5 kg: batch, stock, movement and the supplier value use decimals", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 19.99, sellingPrice: 30 });
        const supplier = (await ctx.api.post("/suppliers", { name: "Mill" })).body.data;
        const res = await add(ctx, item._id, 12.5, 19.99, { supplierId: supplier._id, paidAmount: 100 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.batch.initialQuantity, 12.5);
        assert.equal(await stockQty(ctx, item._id), 12.5);
        // 12.5 x 19.99 = 249.875 -> 249.88, 100 paid
        const sup = await M("Supplier").findById(supplier._id).lean();
        assert.equal(sup.currentBalance, 149.88);

        const over = await add(ctx, item._id, 1.5, 10, { supplierId: supplier._id, paidAmount: 15.01 });
        assert.equal(over.status, 400);
        assert.equal(over.body.errors.paidAmount !== undefined, true);
    });

    test("stock in refuses fractions for a piece item and more than 3 decimals for a kg item", async () => {
        const ctx = await seedOrg();
        const piece = await createItem(ctx, { unit: "piece" });
        const kg = await createItem(ctx, { unit: "kg" });
        const a = await add(ctx, piece._id, 2.5, 100);
        assert.equal(a.status, 400);
        assert.equal(a.body.code, "VALIDATION_ERROR");
        assert.ok(a.body.errors.quantity);
        const b = await add(ctx, kg._id, 1.2345, 100);
        assert.equal(b.status, 400);
        assert.ok(b.body.errors.quantity);
        assert.equal(await stockQty(ctx, piece._id), 0);
    });

    test("stock added in small pieces sums exactly (0.1 + 0.2)", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 10, sellingPrice: 20 });
        assert.equal((await add(ctx, item._id, 0.1, 10)).status, 201);
        assert.equal((await add(ctx, item._id, 0.2, 10)).status, 201);
        assert.equal(await stockQty(ctx, item._id), 0.3);
        const mv = await M("StockMovement").find({ itemId: item._id, type: "purchase" }).sort({ _id: 1 }).lean();
        assert.deepEqual(mv.map((m) => [m.previousQuantity, m.newQuantity]), [[0, 0.1], [0.1, 0.3]]);
    });

    test("opening stock of a new kg product takes decimals; a piece product refuses them", async () => {
        const ctx = await seedOrg();
        const ok = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Sugar", unit: "kg", costPrice: 100, sellingPrice: 150,
            openingStock: [{ branchId: id(ctx.branch), quantity: 7.125 }],
        });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(await stockQty(ctx, ok.body.data._id), 7.125);

        const bad = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Cups", unit: "piece", costPrice: 100, sellingPrice: 150,
            openingStock: [{ branchId: id(ctx.branch), quantity: 7.5 }],
        });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.ok(bad.body.errors["openingStock.0.quantity"]);
        assert.equal(await M("Item").countDocuments({ organizationId: ctx.org._id, name: "Cups" }), 0, "product not created");
    });

    test("adjustments: remove 0.75 kg and add 0.5 kg; fractions refused for pieces; zero refused", async () => {
        const ctx = await seedOrg();
        const kg = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        const piece = await createItem(ctx, { unit: "piece", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, kg._id, 3, 100);
        await stockIn(ctx, piece._id, 3, 100);

        const out = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: kg._id, quantityChange: -0.75, reason: "damaged" });
        assert.equal(out.status, 201, out.body.message);
        assert.equal(out.body.data.status, "applied");
        assert.equal(out.body.data.costValue, 75);
        assert.equal(await stockQty(ctx, kg._id), 2.25);

        const inn = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: kg._id, quantityChange: 0.5, reason: "found" });
        assert.equal(inn.status, 201, inn.body.message);
        assert.equal(await stockQty(ctx, kg._id), 2.75);

        const tooMuch = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: kg._id, quantityChange: -2.751, reason: "lost" });
        assert.equal(tooMuch.status, 400);
        assert.equal(tooMuch.body.errors.quantityChange !== undefined, true);

        const frac = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: piece._id, quantityChange: -0.5, reason: "damaged" });
        assert.equal(frac.status, 400);
        assert.equal(frac.body.code, "VALIDATION_ERROR");
        assert.ok(frac.body.errors.quantityChange);

        const zero = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: kg._id, quantityChange: 0, reason: "lost" });
        assert.equal(zero.status, 400);
        const dec = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: kg._id, quantityChange: 0.1234, reason: "found" });
        assert.equal(dec.status, 400);
        assert.ok(dec.body.errors.quantityChange);
    });

    test("a pending adjustment of decimals is applied on approval", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", costPrice: 100000, sellingPrice: 150000 });
        await stockIn(ctx, item._id, 3, 100000);
        const { staffUser } = await import("./helpers.js");
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const req = await manager.api.post("/stock/adjustments", { itemId: item._id, quantityChange: -0.75, reason: "damaged" });
        assert.equal(req.status, 201, req.body.message);
        assert.equal(req.body.data.status, "pending");
        assert.equal(req.body.data.quantityChange, -0.75);
        assert.equal(req.body.data.value, 75000);
        assert.equal(await stockQty(ctx, item._id), 3);
        const ok = await ctx.api.post(`/stock/adjustments/${req.body.data._id}/approve`, {});
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(await stockQty(ctx, item._id), 2.25);
    });

    test("stock count of 12.375: counted, submitted and approved with exact differences", async () => {
        const ctx = await seedOrg();
        const kg = await createItem(ctx, { name: "Count kg", unit: "kg", costPrice: 100, sellingPrice: 150 });
        const bag = await createItem(ctx, { name: "Count bag", unit: "bag", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, kg._id, 12.5, 100);
        await stockIn(ctx, bag._id, 10, 100);

        const count = (await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) })).body.data;
        const bad = await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: bag._id, countedQuantity: 9.5 }]);
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.ok(Object.keys(bad.body.errors).some((k) => k.endsWith("countedQuantity")), JSON.stringify(bad.body));
        const bad2 = await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: kg._id, countedQuantity: 12.3751 }]);
        assert.equal(bad2.status, 400);

        const saved = await ctx.api.put(`/stock-counts/${count._id}/lines`, [
            { itemId: kg._id, countedQuantity: 12.375 }, { itemId: bag._id, countedQuantity: 10 },
        ]);
        assert.equal(saved.status, 200, saved.body.message);
        const sub = await ctx.api.post(`/stock-counts/${count._id}/submit`, {});
        assert.equal(sub.status, 200, sub.body.message);
        const kgLine = sub.body.data.lines.find((l) => id(l.itemId) === id(kg._id));
        assert.equal(kgLine.expectedQuantity, 12.5);
        assert.equal(kgLine.difference, -0.125);

        const appr = await ctx.api.post(`/stock-counts/${count._id}/approve`, {});
        assert.equal(appr.status, 200, appr.body.message);
        assert.equal(await stockQty(ctx, kg._id), 12.375);
        assert.equal(await stockQty(ctx, bag._id), 10);
        const adj = await M("StockAdjustment").findOne({ itemId: kg._id, reason: "count_correction" }).lean();
        assert.equal(adj.quantityChange, -0.125);
        assert.equal(adj.costValue, 12.5);
    });

    test("a count removal larger than the stock now is clamped to the exact stock", async () => {
        const ctx = await seedOrg();
        const kg = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, kg._id, 2, 100);
        const count = (await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) })).body.data;
        await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: kg._id, countedQuantity: 0.5 }]);
        await ctx.api.post(`/stock-counts/${count._id}/submit`, {});
        // 1.75 kg is sold before the owner approves: only 0.25 left, the -1.5 is clamped.
        assert.equal((await ctx.api.post("/sales", sale(ctx, kg._id, 1.75, 150))).status, 201);
        const appr = await ctx.api.post(`/stock-counts/${count._id}/approve`, {});
        assert.equal(appr.status, 200, appr.body.message);
        assert.equal(await stockQty(ctx, kg._id), 0);
        const line = appr.body.data.lines[0];
        assert.equal(line.appliedChange, -0.25);
        assert.match(line.resultNote, /clamped to 0\.25/);
    });

    test("transfer 2.5 kg: send, receive 2.125 (short 0.375), FIFO costs and totals exact", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const item = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 1.5, 100);
        await stockIn(ctx, item._id, 2, 120);

        const sent = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: item._id, quantity: 2.5 }],
        });
        assert.equal(sent.status, 201, sent.body.message);
        const t = sent.body.data;
        assert.deepEqual(t.items[0].batchAllocations.map((a) => [a.quantity, a.costPrice]), [[1.5, 100], [1, 120]]);
        assert.equal(t.items[0].costValue, 270);
        assert.equal(t.totalQuantity, 2.5);
        assert.equal(await stockQty(ctx, item._id), 1);

        const rec = await ctx.api.post(`/transfers/${t._id}/receive`, { items: [{ itemId: item._id, receivedQuantity: 2.125 }] });
        assert.equal(rec.status, 200, rec.body.message);
        const r = rec.body.data;
        assert.equal(r.totalReceivedQuantity, 2.125);
        assert.equal(r.totalShortfallQuantity, 0.375);
        // the shortfall comes off the newest lot: 0.375 x 120 = 45
        assert.equal(r.totalShortfallValue, 45);
        assert.equal(await stockQty(ctx, item._id, b2._id), 2.125);
        const lotsB2 = await lots(ctx, item._id, b2._id);
        assert.deepEqual(lotsB2.map((l) => [l.initialQuantity, l.costPrice]), [[1.5, 100], [0.625, 120]]);

        const more = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: item._id, quantity: 1.001 }],
        });
        assert.equal(more.status, 400);
    });

    test("transfer cancel puts decimals back; fractions refused for a bag; receive more than sent refused", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const kg = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 150 });
        const bag = await createItem(ctx, { unit: "bag", costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, kg._id, 5, 100);
        await stockIn(ctx, bag._id, 5, 100);

        const badSend = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: bag._id, quantity: 1.5 }],
        });
        assert.equal(badSend.status, 400);
        assert.equal(badSend.body.code, "VALIDATION_ERROR");
        assert.ok(badSend.body.errors["items.0.quantity"]);

        const sent = (await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(b2),
            items: [{ itemId: kg._id, quantity: 1.1 }, { itemId: bag._id, quantity: 2 }],
        })).body.data;
        const tooMany = await ctx.api.post(`/transfers/${sent._id}/receive`, { items: [{ itemId: kg._id, receivedQuantity: 1.101 }] });
        assert.equal(tooMany.status, 400);
        assert.ok(tooMany.body.errors["items.0.receivedQuantity"]);
        const badRec = await ctx.api.post(`/transfers/${sent._id}/receive`, { items: [{ itemId: bag._id, receivedQuantity: 1.5 }] });
        assert.equal(badRec.status, 400);
        assert.ok(badRec.body.errors["items.0.receivedQuantity"]);

        const cancel = await ctx.api.post(`/transfers/${sent._id}/cancel`, { reason: "oops" });
        assert.equal(cancel.status, 200, cancel.body.message);
        assert.equal(await stockQty(ctx, kg._id), 5);
        assert.equal(await stockQty(ctx, bag._id), 5);
    });
});

describe("the books stay exact with decimal quantities", () => {
    test("a day with kg and litre sales, return, transfer, adjustment and count: invariants and Checks are green", async () => {
        const ctx = await seedOrg();
        const B1 = ctx.branch;
        const B2 = await addBranch(ctx, "Gulshan");
        await startLedger({
            // Before today, so the period and sources checks below have today in their window
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 2.2 * 86400 * 1000),
            openingLines: [
                { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
            ],
        });
        const rice = await createItem(ctx, { name: "Rice", unit: "kg", costPrice: 183.33, sellingPrice: 240 });
        const oil = await createItem(ctx, { name: "Oil", unit: "litre", costPrice: 412.5, sellingPrice: 520 });
        const soap = await createItem(ctx, { name: "Soap", unit: "piece", costPrice: 40, sellingPrice: 60 });

        const supplier = (await ctx.api.post("/suppliers", { name: "Mill" })).body.data;
        for (const [it, q, c] of [[rice, 25.5, 183.33], [rice, 10.25, 190], [oil, 18.75, 412.5], [soap, 20, 40]]) {
            assert.equal((await add(ctx, it._id, q, c, { supplierId: supplier._id, paidAmount: 100 })).status, 201);
        }
        assert.equal((await ctx.api.post("/sales", {
            branchId: id(B1), paymentType: "cash", amountPaid: lineAmount(1.375, 240) + lineAmount(2.5, 520) + 120,
            items: [
                { itemId: rice._id, quantity: 1.375, sellingPrice: 240 },
                { itemId: oil._id, quantity: 2.5, sellingPrice: 520 },
                { itemId: soap._id, quantity: 2, sellingPrice: 60 },
            ],
        })).status, 201);
        const big = (await ctx.api.post("/sales", sale(ctx, rice._id, 27.125, 240))).body.data;
        assert.equal((await ctx.api.post(`/sales/${big._id}/returns`, { items: [{ itemId: rice._id, quantity: 3.333 }] })).status, 201);
        assert.equal((await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: oil._id, quantityChange: -0.125, reason: "damaged" })).status, 201);
        assert.equal((await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: rice._id, quantityChange: 0.4, reason: "found" })).status, 201);

        const sent = (await ctx.api.post("/transfers", {
            fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: oil._id, quantity: 4.5 }, { itemId: rice._id, quantity: 2.2 }],
        })).body.data;
        assert.equal((await ctx.api.post(`/transfers/${sent._id}/receive`, {
            items: [{ itemId: oil._id, receivedQuantity: 4.375 }, { itemId: rice._id, receivedQuantity: 2.2 }],
        })).status, 200);

        const count = (await ctx.api.post("/stock-counts", { branchId: id(B1) })).body.data;
        const now = await stockQty(ctx, oil._id);
        assert.equal((await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: oil._id, countedQuantity: roundQty(now - 0.2) }])).status, 200);
        assert.equal((await ctx.api.post(`/stock-counts/${count._id}/submit`, {})).status, 200);
        assert.equal((await ctx.api.post(`/stock-counts/${count._id}/approve`, {})).status, 200);

        // Offline sale with decimals too.
        assert.equal((await ctx.api.post("/sales", sale(ctx, oil._id, 0.3, 520, { offline: true }), key())).status, 201);

        await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });

        // Stock and lots carry no float noise anywhere.
        for (const s of await M("Stock").find({ organizationId: ctx.org._id }).lean()) {
            assert.equal(s.quantity, roundQty(s.quantity), `stock ${s.quantity}`);
        }
        for (const b of await M("StockBatch").find({ organizationId: ctx.org._id }).lean()) {
            assert.equal(b.remainingQuantity, roundQty(b.remainingQuantity), `lot ${b.remainingQuantity}`);
            assert.equal(b.initialQuantity, roundQty(b.initialQuantity));
        }
        // Lots add up to stock.
        for (const s of await M("Stock").find({ organizationId: ctx.org._id }).lean()) {
            const sum = (await M("StockBatch").find({ organizationId: ctx.org._id, branchId: s.branchId, itemId: s.itemId }).lean())
                .reduce((a, b) => a + b.remainingQuantity, 0);
            assert.equal(roundQty(sum), s.quantity, `lots vs stock of ${s.itemId}`);
        }

        const books = await ctx.api.get("/ledger/checks?section=books");
        assert.equal(books.status, 200, books.body.message);
        for (const c of books.body.data.checks) assert.notEqual(c.status, "fail", `${c.key}: ${c.problems.join("; ")}`);
        for (const name of ["period", "sources"]) {
            const out = await ctx.api.get(`/ledger/checks?section=${name}`);
            assert.equal(out.status, 200, out.body.message);
            for (const c of out.body.data.checks) assert.equal(c.status, "ok", `${name}/${c.key}: ${c.problems?.join("; ")}`);
        }
    });
});
