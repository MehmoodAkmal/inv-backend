// Phase 3A: transfers, adjustments, stock counts, sale returns, reports net
// of returns and the branch plan limit.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
    startApp, stopApp, seedOrg, createItem, stockIn, cashSale, addBranch, staffUser,
} from "./helpers.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => (x?._id ?? x).toString();

async function qty(ctx, itemId, branchId = ctx.branch._id) {
    const doc = await M("Stock").findOne({ organizationId: ctx.org._id, branchId, itemId }).lean();
    return doc?.quantity ?? 0;
}

async function batchLeft(ctx, itemId, branchId = ctx.branch._id) {
    const batches = await M("StockBatch").find({ organizationId: ctx.org._id, branchId, itemId }).lean();
    return batches.reduce((s, b) => s + b.remainingQuantity, 0);
}

async function twoBranches() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx);
    return { ctx, b1: ctx.branch, b2 };
}

function sendBody(from, to, itemId, quantity, extra = {}) {
    return { fromBranchId: id(from), toBranchId: id(to), items: [{ itemId, quantity }], ...extra };
}

// ── Transfers ──────────────────────────────────────────────────────────────

describe("transfers", () => {
    test("send then receive with a shortfall keeps FIFO costs and records it", async () => {
        const { ctx, b1, b2 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        await stockIn(ctx, item._id, 5, 120);

        const sent = await ctx.api.post("/transfers", sendBody(b1, b2, item._id, 7, { note: "weekly" }));
        assert.equal(sent.status, 201, sent.body.message);
        const t = sent.body.data;
        assert.equal(t.status, "sent");
        assert.deepEqual(t.items[0].batchAllocations.map((a) => [a.quantity, a.costPrice]), [[5, 100], [2, 120]]);
        assert.equal(t.items[0].costValue, 740);
        assert.equal(await qty(ctx, item._id, b1._id), 3);
        assert.equal(await qty(ctx, item._id, b2._id), 0, "in transit belongs to no branch");
        const out = await M("StockMovement").findOne({ itemId: item._id, type: "transfer_out" }).lean();
        assert.equal(out.previousQuantity, 10);
        assert.equal(out.newQuantity, 3);

        const rec = await ctx.api.post(`/transfers/${t._id}/receive`, { items: [{ itemId: item._id, receivedQuantity: 6 }] });
        assert.equal(rec.status, 200, rec.body.message);
        const r = rec.body.data;
        assert.equal(r.status, "received");
        assert.equal(r.items[0].receivedQuantity, 6);
        assert.equal(r.items[0].shortfallQuantity, 1);
        assert.equal(r.items[0].shortfallValue, 120);
        assert.equal(r.totalShortfallQuantity, 1);

        assert.equal(await qty(ctx, item._id, b2._id), 6);
        const b2Batches = await M("StockBatch").find({ branchId: b2._id, itemId: item._id }).sort({ createdAt: 1, _id: 1 }).lean();
        assert.deepEqual(b2Batches.map((b) => [b.remainingQuantity, b.costPrice]), [[5, 100], [1, 120]]);
        const inn = await M("StockMovement").findOne({ itemId: item._id, type: "transfer_in" }).lean();
        assert.equal(inn.quantity, 6);
        assert.equal(id(inn.branchId), id(b2));

        // A sale at the receiving branch uses the transferred cost.
        const sale = await ctx.api.post("/sales", { ...cashSale(ctx, item._id, 5), branchId: id(b2) });
        assert.equal(sale.status, 201, sale.body.message);
        assert.equal(sale.body.data.items[0].costPriceAtSale, 100);
    });

    test("cancel returns the stock to the sending branch; receive afterwards is refused", async () => {
        const { ctx, b1, b2 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);

        const sent = await ctx.api.post("/transfers", sendBody(b1, b2, item._id, 4));
        assert.equal(sent.status, 201);
        assert.equal(await qty(ctx, item._id, b1._id), 6);

        const cancel = await ctx.api.post(`/transfers/${sent.body.data._id}/cancel`, { reason: "wrong item" });
        assert.equal(cancel.status, 200, cancel.body.message);
        assert.equal(cancel.body.data.status, "cancelled");
        assert.equal(await qty(ctx, item._id, b1._id), 10);
        assert.equal(await batchLeft(ctx, item._id, b1._id), 10);

        const back = await M("StockMovement").findOne({ itemId: item._id, type: "transfer_in" }).lean();
        assert.match(back.note, /cancelled/);
        assert.equal(id(back.branchId), id(b1));

        const rec = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(rec.status, 409);
        assert.equal(await qty(ctx, item._id, b2._id), 0);
        const again = await ctx.api.post(`/transfers/${sent.body.data._id}/cancel`, {});
        assert.equal(again.status, 409);
    });

    test("receiving twice (also in parallel) books the stock in only once", async () => {
        const { ctx, b1, b2 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const sent = await ctx.api.post("/transfers", sendBody(b1, b2, item._id, 5));
        const tid = sent.body.data._id;

        const results = await Promise.all(Array.from({ length: 4 }, () => ctx.api.post(`/transfers/${tid}/receive`, {})));
        assert.equal(results.filter((r) => r.status === 200).length, 1);
        for (const r of results.filter((x) => x.status !== 200)) assert.equal(r.status, 409);

        const later = await ctx.api.post(`/transfers/${tid}/receive`, {});
        assert.equal(later.status, 409);
        assert.equal(await qty(ctx, item._id, b2._id), 5);
        assert.equal(await M("StockMovement").countDocuments({ itemId: item._id, type: "transfer_in" }), 1);
    });

    test("parallel transfers and sales on the last units never oversell", async () => {
        const { ctx, b1, b2 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);

        const transfers = Array.from({ length: 4 }, () => ctx.api.post("/transfers", sendBody(b1, b2, item._id, 2)));
        const sales = Array.from({ length: 4 }, () => ctx.api.post("/sales", cashSale(ctx, item._id, 1)));
        const [tRes, sRes] = await Promise.all([Promise.all(transfers), Promise.all(sales)]);

        const okTransfers = tRes.filter((r) => r.status === 201).length;
        const okSales = sRes.filter((r) => r.status === 201).length;
        for (const r of [...tRes, ...sRes].filter((x) => x.status !== 201)) {
            assert.equal(r.status, 400);
            assert.match(r.body.message, /Insufficient stock/);
        }
        const taken = okTransfers * 2 + okSales;
        assert.ok(taken <= 5, `took ${taken} of 5`);
        assert.equal(await qty(ctx, item._id, b1._id), 5 - taken);
        assert.equal(await batchLeft(ctx, item._id, b1._id), 5 - taken);
        // Stock only goes down, so a refusal means it was short at that moment.
        if (5 - taken >= 1) assert.equal(okSales, 4, "a sale was refused although stock was left");
        if (5 - taken >= 2) assert.equal(okTransfers, 4, "a transfer was refused although stock was left");
    });

    test("a manager can only send from and receive into their own branch", async () => {
        const { ctx, b1, b2 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const mgr2 = await staffUser(ctx, "manager", b2._id);

        const res = await mgr2.api.post("/transfers", sendBody(b1, b2, item._id, 2));
        assert.equal(res.status, 403);
        assert.equal(await qty(ctx, item._id, b1._id), 10);

        // Owner sends b1 → b2; a manager of b1 cannot receive it, b2's manager can.
        const mgr1 = await staffUser(ctx, "manager", b1._id);
        const sent = await ctx.api.post("/transfers", sendBody(b1, b2, item._id, 2));
        const wrong = await mgr1.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(wrong.status, 403);
        const right = await mgr2.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(right.status, 200, right.body.message);

        // Manager sending from their own branch (fromBranchId defaults to it).
        const own = await mgr1.api.post("/transfers", { toBranchId: id(b2), items: [{ itemId: item._id, quantity: 1 }] });
        assert.equal(own.status, 201, own.body.message);

        // Cashiers have no transfer permission by default.
        const cashier = await staffUser(ctx, "cashier", b1._id);
        const denied = await cashier.api.post("/transfers", sendBody(b1, b2, item._id, 1));
        assert.equal(denied.status, 403);

        // Listing: manager of b1 sees only transfers touching b1.
        const list = await mgr1.api.get("/transfers?status=received");
        assert.equal(list.status, 200);
        assert.equal(list.body.data.length, 1);
        assert.ok(list.body.pagination.total >= 1);
    });

    test("same branch on both sides is refused", async () => {
        const { ctx, b1 } = await twoBranches();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 3, 100);
        const res = await ctx.api.post("/transfers", sendBody(b1, b1, item._id, 1));
        assert.equal(res.status, 400);
    });
});

// ── Adjustments ────────────────────────────────────────────────────────────

describe("adjustments", () => {
    test("negative adjustment removes FIFO and records value and movement", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 2, 90);
        await stockIn(ctx, item._id, 8, 100);

        const res = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: -3, reason: "damaged", note: "water leak",
        });
        assert.equal(res.status, 201, res.body.message);
        const adj = res.body.data;
        assert.equal(adj.status, "applied");
        assert.equal(adj.value, 300);          // 3 × current cost 100
        assert.equal(adj.costValue, 280);      // FIFO: 2×90 + 1×100
        assert.equal(await qty(ctx, item._id), 7);
        assert.equal(await batchLeft(ctx, item._id), 7);

        const mv = await M("StockMovement").findOne({ itemId: item._id, type: "adjustment" }).lean();
        assert.equal(mv.quantity, 3);
        assert.equal(mv.newQuantity, 7);
        assert.match(mv.note, /damaged/);
    });

    test("positive adjustment adds a batch at the item's current cost", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 80 });
        const res = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: 4, reason: "found",
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.value, 320);
        assert.equal(await qty(ctx, item._id), 4);
        const batch = await M("StockBatch").findOne({ itemId: item._id }).lean();
        assert.equal(batch.costPrice, 80);
        assert.equal(batch.remainingQuantity, 4);
    });

    test("removing more than in stock is refused and nothing is saved", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const res = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: -6, reason: "lost",
        });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /Insufficient stock/);
        assert.equal(await qty(ctx, item._id), 5);
        assert.equal(await M("StockAdjustment").countDocuments({ itemId: item._id }), 0);
    });

    test("reason other needs a note; zero change is refused", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const noNote = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: 1, reason: "other",
        });
        assert.equal(noNote.status, 400);
        const zero = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: 0, reason: "found",
        });
        assert.equal(zero.status, 400);
    });

    test("a manager's adjustment above the limit waits for approval; owner approves or rejects", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { adjustmentApprovalLimit: 500 } });
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 20, 100);
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);

        // Under the limit: applies at once.
        const small = await mgr.api.post("/stock/adjustments", { itemId: item._id, quantityChange: -2, reason: "expired" });
        assert.equal(small.status, 201, small.body.message);
        assert.equal(small.body.data.status, "applied");
        assert.equal(await qty(ctx, item._id), 18);

        // Above the limit: pending, no stock change.
        const big = await mgr.api.post("/stock/adjustments", { itemId: item._id, quantityChange: -10, reason: "theft" });
        assert.equal(big.status, 201, big.body.message);
        assert.equal(big.body.data.status, "pending");
        assert.equal(await qty(ctx, item._id), 18);

        const mgrApprove = await mgr.api.post(`/stock/adjustments/${big.body.data._id}/approve`, {});
        assert.equal(mgrApprove.status, 403);

        const ok = await ctx.api.post(`/stock/adjustments/${big.body.data._id}/approve`, {});
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.status, "applied");
        assert.equal(await qty(ctx, item._id), 8);
        const twice = await ctx.api.post(`/stock/adjustments/${big.body.data._id}/approve`, {});
        assert.equal(twice.status, 409);
        assert.equal(await qty(ctx, item._id), 8);

        // Another pending one is rejected: no stock change.
        const other = await mgr.api.post("/stock/adjustments", { itemId: item._id, quantityChange: 6, reason: "found" });
        assert.equal(other.body.data.status, "pending");
        const rej = await ctx.api.post(`/stock/adjustments/${other.body.data._id}/reject`, { reason: "recount first" });
        assert.equal(rej.status, 200);
        assert.equal(rej.body.data.status, "rejected");
        assert.equal(await qty(ctx, item._id), 8);
        const approveRejected = await ctx.api.post(`/stock/adjustments/${other.body.data._id}/approve`, {});
        assert.equal(approveRejected.status, 409);

        // Approval re-checks stock: pending removal of 7, stock then sold down to 3.
        const pend = await mgr.api.post("/stock/adjustments", { itemId: item._id, quantityChange: -7, reason: "lost" });
        assert.equal(pend.body.data.status, "pending");
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 5));
        assert.equal(sale.status, 201);
        const late = await ctx.api.post(`/stock/adjustments/${pend.body.data._id}/approve`, {});
        assert.equal(late.status, 400);
        assert.match(late.body.message, /Insufficient stock/);
        assert.equal((await M("StockAdjustment").findById(pend.body.data._id).lean()).status, "pending");
        assert.equal(await qty(ctx, item._id), 3);

        // Owner's own adjustments always apply at once.
        const owner = await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: 50, reason: "found",
        });
        assert.equal(owner.body.data.status, "applied");

        const list = await ctx.api.get("/stock/adjustments?status=pending");
        assert.equal(list.status, 200);
        assert.equal(list.body.data.length, 1);
    });

    test("a manager cannot adjust another branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const mgr = await staffUser(ctx, "manager", b2._id);
        const res = await mgr.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: item._id, quantityChange: -1, reason: "damaged",
        });
        assert.equal(res.status, 403);
    });
});

// ── Stock counts ───────────────────────────────────────────────────────────

describe("stock counts", () => {
    test("full cycle: draft → lines → submit → approve, with clamping", async () => {
        const ctx = await seedOrg();
        const a = await createItem(ctx);
        const b = await createItem(ctx);
        const c = await createItem(ctx, { costPrice: 50 });
        const d = await createItem(ctx);
        await stockIn(ctx, a._id, 10, 100);
        await stockIn(ctx, b._id, 5, 100);
        await stockIn(ctx, d._id, 4, 100);

        const created = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) });
        assert.equal(created.status, 201, created.body.message);
        const count = created.body.data;
        assert.equal(count.status, "draft");
        assert.equal(count.lines.length, 4);

        const saved = await ctx.api.put(`/stock-counts/${count._id}/lines`, [
            { itemId: a._id, countedQuantity: 8 },
            { itemId: b._id, countedQuantity: 0 },
            { itemId: c._id, countedQuantity: 3 },
        ]);
        assert.equal(saved.status, 200, saved.body.message);

        const submitted = await ctx.api.post(`/stock-counts/${count._id}/submit`, {});
        assert.equal(submitted.status, 200, submitted.body.message);
        const lineOf = (doc, item) => doc.lines.find((l) => l.itemId.toString() === id(item));
        assert.equal(lineOf(submitted.body.data, a).expectedQuantity, 10);
        assert.equal(lineOf(submitted.body.data, b).difference, -5);
        assert.equal(lineOf(submitted.body.data, c).difference, 3);
        assert.equal(lineOf(submitted.body.data, d).difference, null);

        const late = await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: a._id, countedQuantity: 1 }]);
        assert.equal(late.status, 409);

        // Meanwhile 3 of B are sold: only 2 left, so the −5 removal is clamped.
        const sale = await ctx.api.post("/sales", cashSale(ctx, b._id, 3));
        assert.equal(sale.status, 201);

        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const denied = await mgr.api.post(`/stock-counts/${count._id}/approve`, {});
        assert.equal(denied.status, 403);

        const approved = await ctx.api.post(`/stock-counts/${count._id}/approve`, {});
        assert.equal(approved.status, 200, approved.body.message);
        const doc = approved.body.data;
        assert.equal(doc.status, "approved");
        assert.equal(lineOf(doc, a).appliedChange, -2);
        assert.equal(lineOf(doc, b).appliedChange, -2);
        assert.match(lineOf(doc, b).resultNote, /clamped/);
        assert.equal(lineOf(doc, c).appliedChange, 3);

        assert.equal(await qty(ctx, a._id), 8);
        assert.equal(await qty(ctx, b._id), 0);
        assert.equal(await qty(ctx, c._id), 3);
        assert.equal(await qty(ctx, d._id), 4, "uncounted line untouched");

        const adjs = await M("StockAdjustment").find({ stockCountId: count._id }).lean();
        assert.equal(adjs.length, 3);
        for (const adj of adjs) {
            assert.equal(adj.reason, "count_correction");
            assert.equal(adj.status, "applied");
        }
        assert.equal(await M("StockMovement").countDocuments({ organizationId: ctx.org._id, type: "adjustment" }), 3);

        const twice = await ctx.api.post(`/stock-counts/${count._id}/approve`, {});
        assert.equal(twice.status, 409);

        const list = await ctx.api.get("/stock-counts");
        assert.equal(list.status, 200);
        assert.equal(list.body.data[0].countedCount, 3);
    });

    test("a category count only lists that category; reject leaves stock alone", async () => {
        const ctx = await seedOrg();
        const other = await M("Category").create({ organizationId: ctx.org._id, name: "Other" });
        const a = await createItem(ctx);
        await createItem(ctx, { categoryId: other._id.toString() });
        await stockIn(ctx, a._id, 5, 100);

        const created = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch), categoryId: ctx.category._id.toString() });
        assert.equal(created.body.data.lines.length, 1);
        await ctx.api.put(`/stock-counts/${created.body.data._id}/lines`, { lines: [{ itemId: a._id, countedQuantity: 1 }] });
        await ctx.api.post(`/stock-counts/${created.body.data._id}/submit`, {});
        const rej = await ctx.api.post(`/stock-counts/${created.body.data._id}/reject`, { reason: "redo" });
        assert.equal(rej.status, 200);
        assert.equal(rej.body.data.status, "rejected");
        assert.equal(await qty(ctx, a._id), 5);
    });
});

// ── Sale returns ───────────────────────────────────────────────────────────

describe("sale returns", () => {
    test("cash sale: partial then full return, refund net of discount, stock back at sale cost", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        await stockIn(ctx, item._id, 5, 120);
        // 7 sold: 5@100 + 2@120. Subtotal 1050, discount 105, total 945.
        const sale = await ctx.api.post("/sales", {
            ...cashSale(ctx, item._id, 7), discount: 105, amountPaid: 945,
        });
        assert.equal(sale.status, 201, sale.body.message);
        const saleId = sale.body.data._id;
        assert.equal(await qty(ctx, item._id), 3);

        const r1 = await ctx.api.post(`/sales/${saleId}/returns`, { items: [{ itemId: item._id, quantity: 3 }], reason: "faulty" });
        assert.equal(r1.status, 201, r1.body.message);
        const ret = r1.body.data;
        assert.equal(ret.subtotal, 450);
        assert.equal(ret.discountShare, 45);
        assert.equal(ret.totalRefund, 405);
        assert.equal(ret.cashRefund, 405);
        assert.equal(ret.creditApplied, 0);
        // Newest allocation first: 2@120 then 1@100.
        assert.equal(ret.totalCost, 340);
        assert.deepEqual(ret.items[0].batchAllocations.map((b) => [b.quantity, b.costPrice]), [[2, 120], [1, 100]]);
        assert.equal(await qty(ctx, item._id), 6);
        assert.equal(await batchLeft(ctx, item._id), 6);

        const mv = await M("StockMovement").findOne({ itemId: item._id, type: "sale_return" }).lean();
        assert.equal(mv.quantity, 3);
        assert.equal(mv.newQuantity, 6);

        let saleDoc = await M("Sale").findById(saleId).lean();
        assert.equal(saleDoc.items[0].returnedQuantity, 3);
        assert.equal(saleDoc.returnStatus, "partial");

        const r2 = await ctx.api.post(`/sales/${saleId}/returns`, { items: [{ itemId: item._id, quantity: 4 }] });
        assert.equal(r2.status, 201, r2.body.message);
        assert.equal(r2.body.data.totalRefund, 540); // 945 − 405
        assert.equal(r2.body.data.totalCost, 400);   // 4@100
        saleDoc = await M("Sale").findById(saleId).lean();
        assert.equal(saleDoc.returnStatus, "full");
        assert.equal(saleDoc.returnedAmount, 945);

        const list = await ctx.api.get(`/sales/${saleId}/returns`);
        assert.equal(list.status, 200);
        assert.equal(list.body.data.length, 2);
    });

    test("credit sale: balance goes down (never below 0), the rest is cash, ledger has a return entry", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const customer = await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Aslam" });

        const sale = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: id(customer),
            items: [{ itemId: item._id, quantity: 2, sellingPrice: 250 }], amountPaid: 200,
        });
        assert.equal(sale.status, 201, sale.body.message);
        assert.equal((await M("Customer").findById(customer._id).lean()).currentBalance, 300);

        const r1 = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }] });
        assert.equal(r1.status, 201, r1.body.message);
        assert.equal(r1.body.data.creditApplied, 250);
        assert.equal(r1.body.data.cashRefund, 0);
        assert.equal((await M("Customer").findById(customer._id).lean()).currentBalance, 50);

        const r2 = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }] });
        assert.equal(r2.status, 201, r2.body.message);
        assert.equal(r2.body.data.creditApplied, 50);
        assert.equal(r2.body.data.cashRefund, 200);
        assert.equal((await M("Customer").findById(customer._id).lean()).currentBalance, 0);

        const entries = await M("LedgerEntry").find({ customerId: customer._id }).sort({ createdAt: 1, _id: 1 }).lean();
        assert.deepEqual(entries.map((e) => [e.type, e.amount, e.balanceAfter]), [
            ["sale", 500, 500],
            ["payment", 200, 300],
            ["return", 250, 50],
            ["return", 50, 0],
        ]);

        const ledger = await ctx.api.get(`/payments/customer/${id(customer)}`);
        assert.equal(ledger.status, 200);
        assert.ok(ledger.body.data.entries.some((e) => e.type === "return"));
    });

    test("returning more than sold (minus already returned) is refused", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 4));
        const over = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 5 }] });
        assert.equal(over.status, 400);
        await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 3 }] });
        const again = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 2 }] });
        assert.equal(again.status, 400);
        assert.match(again.body.message, /only 1 left/);
        assert.equal(await qty(ctx, item._id), 9);

        const notInSale = await createItem(ctx);
        const wrong = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: notInSale._id, quantity: 1 }] });
        assert.equal(wrong.status, 400);
    });

    test("parallel returns of the same sale never exceed the sold quantity", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 4));
        const saleId = sale.body.data._id;

        const results = await Promise.all(Array.from({ length: 8 }, () =>
            ctx.api.post(`/sales/${saleId}/returns`, { items: [{ itemId: item._id, quantity: 1 }] })));
        assert.equal(results.filter((r) => r.status === 201).length, 4);
        for (const r of results.filter((x) => x.status !== 201)) assert.ok([400, 409].includes(r.status), r.body.message);

        const doc = await M("Sale").findById(saleId).lean();
        assert.equal(doc.items[0].returnedQuantity, 4);
        assert.equal(doc.returnStatus, "full");
        assert.equal(doc.returnedAmount, 600);
        assert.equal(await qty(ctx, item._id), 10);
        assert.equal(await M("SaleReturn").countDocuments({ saleId }), 4);
    });

    test("the same Idempotency-Key records the return once", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 4));
        const headers = { "Idempotency-Key": "return-device-1-7" };
        const body = { items: [{ itemId: item._id, quantity: 1 }] };

        const results = await Promise.all(Array.from({ length: 4 }, () =>
            ctx.api.post(`/sales/${sale.body.data._id}/returns`, body, headers)));
        for (const r of results) assert.ok([200, 201].includes(r.status), r.body.message);
        assert.equal(new Set(results.map((r) => r.body.data._id)).size, 1);
        assert.equal(results.filter((r) => r.status === 201).length, 1);
        assert.equal(await qty(ctx, item._id), 7);
        assert.equal(await M("SaleReturn").countDocuments({ saleId: sale.body.data._id }), 1);
    });

    test("a cashier of another branch cannot return the sale", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 2));
        const mgr = await staffUser(ctx, "manager", b2._id);
        const res = await mgr.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }] });
        assert.equal(res.status, 404);
    });
});

// ── Reports net of returns ─────────────────────────────────────────────────

describe("reports subtract returns", () => {
    test("profit & loss, dashboard, branch comparison and comprehensive report", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 4)); // 600 revenue, 400 cost
        await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }] });

        const today = new Date().toISOString().slice(0, 10);
        const pl = await ctx.api.get(`/reports/profit-loss?startDate=${today}&endDate=${today}`);
        assert.equal(pl.status, 200, pl.body.message);
        assert.equal(pl.body.data.totalRevenue, 450);
        assert.equal(pl.body.data.totalCashSales, 450);
        assert.equal(pl.body.data.totalCOGS, 300);
        assert.equal(pl.body.data.grossProfit, 150);
        assert.equal(pl.body.data.netProfit, 150);
        assert.equal(pl.body.data.totalReturns, 150);
        assert.equal(pl.body.data.salesBeforeReturns, 600);
        assert.equal(pl.body.data.saleCount, 1);

        const dash = await ctx.api.get("/reports/dashboard-summary");
        assert.equal(dash.status, 200);
        assert.equal(dash.body.data.today.totalAmount, 450);
        assert.equal(dash.body.data.today.cashSales, 450);
        assert.equal(dash.body.data.today.returns.amount, 150);
        assert.equal(dash.body.data.thisMonth.totalAmount, 450);
        // The dashboard cuts days in the business time zone (Phase 5A); the
        // other endpoints here still use UTC days.
        assert.equal(dash.body.data.trend7Days.find((d) => d.date === todayLocal())?.total, 450);

        const cmp = await ctx.api.get(`/reports/branch-comparison?startDate=${today}&endDate=${today}`);
        assert.equal(cmp.status, 200);
        const row = cmp.body.data.branches.find((b) => b.branchId === id(ctx.branch));
        assert.equal(row.totalRevenue, 450);
        assert.equal(row.grossProfit, 150);

        const comp = await ctx.api.get(`/reports/comprehensive?interval=daily&date=${today}`);
        assert.equal(comp.status, 200, comp.body.message);
        assert.equal(comp.body.data.financials.totalRevenue, 450);
        assert.equal(comp.body.data.financials.totalCOGS, 300);
        assert.equal(comp.body.data.sales.totalUnitsSold, 3);
        assert.equal(comp.body.data.topItems[0].quantitySold, 3);
        assert.equal(comp.body.data.topItems[0].revenueGenerated, 450);
        assert.equal(comp.body.data.categoryBreakdown[0].revenue, 450);
        assert.equal(comp.body.data.branchBreakdown[0].revenue, 450);
    });
});

// ── Plan limit ─────────────────────────────────────────────────────────────

describe("branch plan limit", () => {
    test("creating a branch beyond maxBranches is refused with 400", async () => {
        const ctx = await seedOrg(); // maxBranches defaults to 1 and the org has 1 branch
        const refused = await ctx.api.post("/branches", { name: "Overflow" });
        assert.equal(refused.status, 400);
        assert.match(refused.body.message, /plan allows 1 active branch/);

        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches: 2 } });
        const ok = await ctx.api.post("/branches", { name: "Second" });
        assert.equal(ok.status, 201, ok.body.message);
        const again = await ctx.api.post("/branches", { name: "Third" });
        assert.equal(again.status, 400);
    });
});
