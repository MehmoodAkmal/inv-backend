// Forms phase 3 (Stock): field-level errors for products, categories, stock in,
// transfers, adjustments and stock counts. Status and message stay exactly as before.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (doc) => String(doc._id);
const fakeId = () => String(new mongoose.Types.ObjectId());

describe("phase 3: duplicates", () => {
    test("duplicate SKU on create: 400, same message, DUPLICATE, errors.sku", async () => {
        const ctx = await seedOrg();
        const first = await createItem(ctx, { name: "Basmati Rice", sku: "RICE-1" });
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Other Rice", sku: "rice-1", costPrice: 1, sellingPrice: 2,
        });
        const message = `SKU "RICE-1" is already in use by item "${first.name}". Please enter a unique SKU.`;
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { success: false, message, code: "DUPLICATE", errors: { sku: message } });
    });

    test("duplicate barcode on create: errors.barcode", async () => {
        const ctx = await seedOrg();
        const first = await createItem(ctx, { name: "Sugar", barcode: "8961000" });
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Sugar 2", barcode: "8961000", costPrice: 1, sellingPrice: 2,
        });
        const message = `Barcode "8961000" is already in use by item "${first.name}".`;
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { success: false, message, code: "DUPLICATE", errors: { barcode: message } });
    });

    test("duplicate SKU and barcode on update: errors.sku / errors.barcode", async () => {
        const ctx = await seedOrg();
        const a = await createItem(ctx, { name: "Daal Mash", sku: "DM-9", barcode: "111" });
        const b = await createItem(ctx, { name: "Daal Chana" });

        const sku = await ctx.api.put(`/items/${b._id}`, { sku: "dm-9" });
        const skuMsg = `SKU "DM-9" is already in use by item "${a.name}". Please enter a unique SKU.`;
        assert.equal(sku.status, 400);
        assert.deepEqual(sku.body, { success: false, message: skuMsg, code: "DUPLICATE", errors: { sku: skuMsg } });

        const bc = await ctx.api.put(`/items/${b._id}`, { barcode: "111" });
        const bcMsg = `Barcode "111" is already in use by item "${a.name}".`;
        assert.equal(bc.status, 400);
        assert.deepEqual(bc.body, { success: false, message: bcMsg, code: "DUPLICATE", errors: { barcode: bcMsg } });
    });

    test("duplicate category name on create and update: 409, same message, errors.name, reason", async () => {
        const ctx = await seedOrg(); // already has "General"
        const message = "A category with this name already exists in your organization";
        const expected = { success: false, message, code: "DUPLICATE", errors: { name: message }, reason: "exists" };

        const dup = await ctx.api.post("/categories", { name: "general" });
        assert.equal(dup.status, 409);
        assert.deepEqual(dup.body, expected);

        const rice = await ctx.api.post("/categories", { name: "Rice" });
        assert.equal(rice.status, 201, rice.body.message);
        const upd = await ctx.api.put(`/categories/${rice.body.data._id}`, { name: "General" });
        assert.equal(upd.status, 409);
        assert.deepEqual(upd.body, expected);
    });
});

describe("phase 3: business rules tagged with a field", () => {
    test("transfer to the same branch: 400, same message, errors.toBranchId", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const res = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(ctx.branch), items: [{ itemId: item._id, quantity: 1 }],
        });
        const message = "Sending and receiving branch must be different";
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { success: false, message, code: "BUSINESS_RULE", errors: { toBranchId: message } });
    });

    test("received more than sent: errors on items.N.receivedQuantity (index in the body)", async () => {
        const ctx = await seedOrg();
        const second = await addBranch(ctx);
        const a = await createItem(ctx, { name: "Atta" });
        const b = await createItem(ctx, { name: "Ghee" });
        await stockIn(ctx, a._id, 10, 100);
        await stockIn(ctx, b._id, 10, 100);
        const sent = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(second),
            items: [{ itemId: a._id, quantity: 3 }, { itemId: b._id, quantity: 2 }],
        });
        assert.equal(sent.status, 201, sent.body.message);

        const res = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, {
            items: [{ itemId: a._id, receivedQuantity: 3 }, { itemId: b._id, receivedQuantity: 5 }],
        });
        const message = 'Received quantity for "Ghee" cannot be more than sent (2)';
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, {
            success: false, message, code: "BUSINESS_RULE", errors: { "items.1.receivedQuantity": message },
        });
    });

    test("adjustment removing more than the stock: errors.quantityChange (applied and pending paths)", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { name: "Chai" });
        await stockIn(ctx, item._id, 3, 100);
        const message = 'Insufficient stock for "Chai" (available: 3)';

        const owner = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: -5, reason: "damaged",
        });
        assert.equal(owner.status, 400);
        assert.deepEqual(owner.body, { success: false, message, code: "BUSINESS_RULE", errors: { quantityChange: message } });

        await mongoose.model("Organization").updateOne({ _id: ctx.org._id }, { $set: { adjustmentApprovalLimit: 100 } });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const pending = await mgr.api.post("/stock/adjustments", { itemId: item._id, quantityChange: -5, reason: "theft" });
        assert.equal(pending.status, 400);
        assert.deepEqual(pending.body, { success: false, message, code: "BUSINESS_RULE", errors: { quantityChange: message } });
    });

    test("submit with nothing counted stays a form error (no field)", async () => {
        const ctx = await seedOrg();
        await createItem(ctx);
        const start = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) });
        assert.equal(start.status, 201, start.body.message);
        const res = await ctx.api.post(`/stock-counts/${start.body.data._id}/submit`, {});
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { success: false, message: "Enter at least one counted quantity before submitting" });
    });
});

describe("phase 3: migrated body validation", () => {
    const expectMap = (res, message, keys) => {
        assert.equal(res.status, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, message);
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), keys);
    };

    test("item create and update", async () => {
        const ctx = await seedOrg();
        const create = await ctx.api.post("/items", {
            name: "A", costPrice: -1, openingStock: [{ branchId: "bad", quantity: 0 }],
        });
        expectMap(create, '"categoryId" is required',
            ["categoryId", "costPrice", "name", "openingStock.0.branchId", "openingStock.0.quantity", "sellingPrice"]);

        const item = await createItem(ctx);
        const update = await ctx.api.put(`/items/${item._id}`, { name: "A", unit: "ton" });
        expectMap(update, '"name" length must be at least 2 characters long', ["name", "unit"]);
    });

    test("category create and update", async () => {
        const ctx = await seedOrg();
        expectMap(await ctx.api.post("/categories", { name: "x" }),
            '"name" length must be at least 2 characters long', ["name"]);
        expectMap(await ctx.api.put(`/categories/${id(ctx.category)}`, { name: "x", isActive: "maybe" }),
            '"name" length must be at least 2 characters long', ["isActive", "name"]);
    });

    test("stock in", async () => {
        const ctx = await seedOrg();
        expectMap(await ctx.api.post("/stock/add", { branchId: id(ctx.branch), quantity: 0, paidAmount: -1 }),
            '"itemId" is required', ["itemId", "paidAmount", "quantity"]);
    });

    test("transfer send, receive and cancel (nested item paths)", async () => {
        const ctx = await seedOrg();
        const send = await ctx.api.post("/transfers", {
            toBranchId: "bad", items: [{ itemId: fakeId(), quantity: 0 }],
        });
        expectMap(send, '"toBranchId" length must be 24 characters long', ["items.0.quantity", "toBranchId"]);

        const receive = await ctx.api.post(`/transfers/${fakeId()}/receive`, {
            items: [{ itemId: fakeId(), receivedQuantity: -1 }], note: "x".repeat(501),
        });
        expectMap(receive, '"items[0].receivedQuantity" must be greater than or equal to 0',
            ["items.0.receivedQuantity", "note"]);

        const cancel = await ctx.api.post(`/transfers/${fakeId()}/cancel`, { reason: "x".repeat(501) });
        expectMap(cancel, '"reason" length must be less than or equal to 500 characters long', ["reason"]);
    });

    test("adjustment create and reject", async () => {
        const ctx = await seedOrg();
        const create = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), quantityChange: 0, reason: "other",
        });
        expectMap(create, '"itemId" is required', ["itemId", "note", "quantityChange"]);
        assert.equal(create.body.errors.quantityChange, "quantityChange must not be zero");
        assert.equal(create.body.errors.note, 'A note is required when the reason is "other"');

        const reject = await ctx.api.post(`/stock/adjustments/${fakeId()}/reject`, { reason: "x".repeat(501) });
        expectMap(reject, '"reason" length must be less than or equal to 500 characters long', ["reason"]);
    });

    test("stock count create, lines (lines.N.x paths, array or { lines }) and reject", async () => {
        const ctx = await seedOrg();
        const create = await ctx.api.post("/stock-counts", { branchId: "bad", note: "x".repeat(501) });
        expectMap(create, '"branchId" length must be 24 characters long', ["branchId", "note"]);

        const wrapped = await ctx.api.put(`/stock-counts/${fakeId()}/lines`, {
            lines: [{ itemId: fakeId(), countedQuantity: 2 }, { itemId: "bad", countedQuantity: -1 }],
        });
        expectMap(wrapped, '"[1].itemId" length must be 24 characters long',
            ["lines.1.countedQuantity", "lines.1.itemId"]);

        const bare = await ctx.api.put(`/stock-counts/${fakeId()}/lines`, [{ itemId: fakeId(), countedQuantity: 1.2345 }]);
        expectMap(bare, "Quantity can have at most 3 decimal places", ["lines.0.countedQuantity"]);

        const empty = await ctx.api.put(`/stock-counts/${fakeId()}/lines`, { lines: [] });
        expectMap(empty, '"value" must contain at least 1 items', ["lines"]);

        const reject = await ctx.api.post(`/stock-counts/${fakeId()}/reject`, { reason: "x".repeat(501) });
        expectMap(reject, '"reason" length must be less than or equal to 500 characters long', ["reason"]);
    });
});
