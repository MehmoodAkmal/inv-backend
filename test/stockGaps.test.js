// Fixes found while building the Phase 3B screens.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { localDateStamp } from "../src/services/transferService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => (x?._id ?? x).toString();

describe("branch directory", () => {
    test("a manager gets branch names (for transfers) but not the full branch list", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Multan");
        await M("Branch").create({ organizationId: ctx.org._id, name: "Closed", isActive: false });
        const manager = await staffUser(ctx, "manager", ctx.branch._id);

        const full = await manager.api.get("/branches");
        assert.equal(full.status, 403);

        const dir = await manager.api.get("/branches/directory");
        assert.equal(dir.status, 200, dir.body.message);
        assert.deepEqual(dir.body.data.map((b) => b.name), ["Main Branch", "Multan"]);
        assert.deepEqual(Object.keys(dir.body.data[0]).sort(), ["_id", "createdAt", "isActive", "name"]);
        assert.ok(dir.body.data.some((b) => id(b) === id(b2)));
    });

    test("is limited to the caller's organization", async () => {
        const a = await seedOrg();
        const b = await seedOrg();
        await addBranch(b, "Other org branch");
        const dir = await a.api.get("/branches/directory");
        assert.deepEqual(dir.body.data.map((x) => x.name), ["Main Branch"]);
    });
});

describe("credit return lowers what is still owed on the sale", () => {
    test("balance due shrinks by the refund, never below zero", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const customer = await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Aslam" });

        const sale = await ctx.api.post("/sales", {
            branchId: id(ctx.branch),
            paymentType: "credit",
            customerId: id(customer),
            items: [{ itemId: item._id, quantity: 4, sellingPrice: 250 }],
            amountPaid: 400,
        });
        assert.equal(sale.status, 201, sale.body.message);
        assert.equal(sale.body.data.balanceDue, 600);

        const r1 = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }], reason: "Damaged" });
        assert.equal(r1.status, 201, r1.body.message);
        let fresh = await M("Sale").findById(sale.body.data._id).lean();
        assert.equal(fresh.balanceDue, 350);

        // Returning the rest refunds 750, but only 350 was still owed on the sale
        const r2 = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 3 }], reason: "Damaged" });
        assert.equal(r2.status, 201, r2.body.message);
        fresh = await M("Sale").findById(sale.body.data._id).lean();
        assert.equal(fresh.balanceDue, 0);
    });
});

describe("stock count replies keep names", () => {
    test("start, save and submit return the branch name", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);

        const start = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) });
        assert.equal(start.status, 201, start.body.message);
        assert.equal(start.body.data.branchId.name, "Main Branch");

        const countId = start.body.data._id;
        const saved = await ctx.api.put(`/stock-counts/${countId}/lines`, { lines: [{ itemId: item._id, countedQuantity: 4 }] });
        assert.equal(saved.status, 200, saved.body.message);
        assert.equal(saved.body.data.branchId.name, "Main Branch");

        const submitted = await ctx.api.post(`/stock-counts/${countId}/submit`, {});
        assert.equal(submitted.status, 200, submitted.body.message);
        assert.equal(submitted.body.data.branchId.name, "Main Branch");
        assert.equal(submitted.body.data.createdBy.firstName, "Owner");
    });
});

describe("transfers", () => {
    test("received stock says which branch it came from", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Multan");
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);

        const sent = await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: item._id, quantity: 2 }],
        });
        assert.equal(sent.status, 201, sent.body.message);
        const received = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(received.status, 200, received.body.message);

        const move = await M("StockMovement").findOne({ branchId: b2._id, type: "transfer_in" }).lean();
        assert.match(move.note, /received from Main Branch/);
    });

    test("transfer numbers use the business's local date", () => {
        // 21:30 UTC on 3 Dec is 02:30 on 4 Dec in Pakistan
        assert.equal(localDateStamp(new Date("2026-12-03T21:30:00Z"), "Asia/Karachi"), "20261204");
        assert.equal(localDateStamp(new Date("2026-12-03T21:30:00Z"), "Not/AZone"), "20261203");
    });
});
