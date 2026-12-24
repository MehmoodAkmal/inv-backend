// Phase 5A: offline Counter sales on POST /sales (soldAt, offline: true),
// shortages flagged for review, and the review endpoints.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, customer, line } from "./reportFixtures.js";
import { localDateString } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `offline-test-${Date.now()}-${++keyN}` });
const HOUR = 3600 * 1000;

function offlineCash(branchId, itemId, qty, price = 150, soldAt) {
    return {
        branchId: id(branchId), paymentType: "cash", items: [line(itemId, qty, price)],
        amountPaid: qty * price, offline: true, ...(soldAt ? { soldAt } : {}),
    };
}

const stockQty = async (ctx, itemId, branchId = ctx.branch._id) =>
    (await M("Stock").findOne({ organizationId: ctx.org._id, branchId, itemId }).lean())?.quantity ?? 0;

describe("offline sales: soldAt", () => {
    test("soldAt becomes createdAt of the sale, its movements and ledger entries (kept in the database)", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const cust = await customer(ctx, ctx.branch._id, "Offline Buyer");
        const soldAt = new Date(Date.now() - 2 * 24 * HOUR - 17 * 60 * 1000).toISOString();

        const res = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: id(cust),
            items: [line(A._id, 2, 150)], amountPaid: 100, offline: true, soldAt,
        }, key());
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.createdAt, soldAt);
        assert.equal(res.body.data.offline, true);
        assert.equal(res.body.data.soldAtOriginal, null);
        assert.equal(res.body.data.needsReview, false);
        assert.ok(new Date(res.body.data.syncedAt) > new Date(soldAt));

        const saleId = res.body.data._id;
        const stored = await M("Sale").findById(saleId).lean();
        assert.equal(stored.createdAt.toISOString(), soldAt, "Mongoose kept createdAt");
        const moves = await M("StockMovement").find({ refId: stored._id }).lean();
        assert.equal(moves.length, 1);
        assert.equal(moves[0].createdAt.toISOString(), soldAt);
        const entries = await M("LedgerEntry").find({ referenceSaleId: stored._id }).lean();
        assert.deepEqual(entries.map((e) => e.type).sort(), ["payment", "sale"]);
        for (const e of entries) assert.equal(e.createdAt.toISOString(), soldAt);
        assert.equal(entries.find((e) => e.type === "payment").atSale, true);
    });

    test("soldAt inside a closed month: recorded at server time, soldAtOriginal kept with a note", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 10, 100);
        const soldAt = new Date(Date.now() - HOUR);
        const monthKey = localDateString(soldAt).slice(0, 7);
        await M("MonthClose").create({
            organizationId: ctx.org._id, year: +monthKey.slice(0, 4), month: +monthKey.slice(5, 7),
            monthKey, branchId: null, figures: { totals: {} }, closedBy: ctx.admin._id,
        });

        const before = Date.now();
        const res = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 1, 150, soldAt.toISOString()), key());
        assert.equal(res.status, 201, res.body.message);
        const sale = res.body.data;
        assert.ok(Date.parse(sale.createdAt) >= before - 1000, "server time, not soldAt");
        assert.equal(sale.soldAtOriginal, soldAt.toISOString());
        assert.match(sale.offlineNote, new RegExp(`closed month ${monthKey}`));
    });

    test("soldAt too far ahead or back is refused; soldAt needs offline; offline needs an Idempotency-Key", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 10, 100);

        const future = await ctx.api.post("/sales",
            offlineCash(ctx.branch, A._id, 1, 150, new Date(Date.now() + 6 * 60 * 1000).toISOString()), key());
        assert.equal(future.status, 400);
        assert.match(future.body.message, /5 minutes/);

        const nearFuture = await ctx.api.post("/sales",
            offlineCash(ctx.branch, A._id, 1, 150, new Date(Date.now() + 2 * 60 * 1000).toISOString()), key());
        assert.equal(nearFuture.status, 201, "a clock a little ahead is fine");

        const old = await ctx.api.post("/sales",
            offlineCash(ctx.branch, A._id, 1, 150, new Date(Date.now() - 31 * 24 * HOUR).toISOString()), key());
        assert.equal(old.status, 400);
        assert.match(old.body.message, /30 days/);

        const notOffline = { ...offlineCash(ctx.branch, A._id, 1, 150, new Date().toISOString()), offline: false };
        assert.equal((await ctx.api.post("/sales", notOffline, key())).status, 400);

        const noKey = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 1));
        assert.equal(noKey.status, 400);
        assert.match(noKey.body.message, /Idempotency-Key/);

        assert.equal(await stockQty(ctx, A._id), 9, "only the accepted sale took stock");
    });
});

describe("offline sales: stock", () => {
    test("oversell: takes what the branch has (FIFO), records shortQuantity, flags for review, stock stays at 0", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 2, 80);
        await stockIn(ctx, A._id, 1, 90);
        await M("Item").updateOne({ _id: A._id }, { $set: { costPrice: 120 } }); // cost for the short units

        const res = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 5), key());
        assert.equal(res.status, 201, res.body.message);
        const sale = res.body.data;
        assert.equal(sale.needsReview, true);
        assert.equal(sale.reviewStatus, "pending");
        const l = sale.items[0];
        assert.equal(l.quantity, 5);
        assert.equal(l.shortQuantity, 2);
        assert.deepEqual(l.batchAllocations.map((b) => [b.quantity, b.costPrice]), [[2, 80], [1, 90]]);
        assert.equal(l.costPriceAtSale, 98); // (2×80 + 1×90 + 2×120) / 5
        assert.equal(await stockQty(ctx, A._id), 0);

        const moves = await M("StockMovement").find({ refId: sale._id }).lean();
        assert.deepEqual(moves.map((m) => [m.quantity, m.previousQuantity, m.newQuantity]), [[3, 3, 0]]);

        // Nothing left at all: no movement, stock still 0, never negative.
        const again = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 2), key());
        assert.equal(again.status, 201, again.body.message);
        assert.equal(again.body.data.items[0].shortQuantity, 2);
        assert.equal(again.body.data.items[0].costPriceAtSale, 120);
        assert.equal(await M("StockMovement").countDocuments({ refId: again.body.data._id }), 0);
        assert.equal(await stockQty(ctx, A._id), 0);
        const batches = await M("StockBatch").find({ itemId: A._id }).lean();
        assert.ok(batches.every((b) => b.remainingQuantity === 0 && b.status === "depleted"));

        // An item never stocked in this branch at all.
        const B = await createItem(ctx, { costPrice: 30, sellingPrice: 50 });
        const never = await ctx.api.post("/sales", offlineCash(ctx.branch, B._id, 1, 50), key());
        assert.equal(never.status, 201, never.body.message);
        assert.equal(never.body.data.items[0].shortQuantity, 1);
        assert.equal(await M("Stock").countDocuments({ itemId: B._id }), 0);
    });

    test("online sale is still refused when stock is short", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 1, 100);
        const res = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "cash", items: [line(A._id, 2, 150)], amountPaid: 300,
        });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /Insufficient stock/);
        assert.equal(await stockQty(ctx, A._id), 1);
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 0);
    });

    test("replaying an offline sale with the same Idempotency-Key returns the original, stock taken once", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 2, 100);
        const headers = key();
        const body = offlineCash(ctx.branch, A._id, 3, 150, new Date(Date.now() - HOUR).toISOString());

        const first = await ctx.api.post("/sales", body, headers);
        assert.equal(first.status, 201, first.body.message);
        const [second, third] = await Promise.all([
            ctx.api.post("/sales", body, headers),
            ctx.api.post("/sales", body, headers),
        ]);
        for (const r of [second, third]) {
            assert.equal(r.status, 200, r.body.message);
            assert.equal(r.body.data._id, first.body.data._id);
        }
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 1);
        assert.equal(await stockQty(ctx, A._id), 0);
    });

    test("an item deactivated after the Counter synced is still accepted offline (not online)", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 5, 100);
        await M("Item").updateOne({ _id: A._id }, { $set: { isActive: false } });
        const online = await ctx.api.post("/sales", { ...offlineCash(ctx.branch, A._id, 1), offline: false });
        assert.equal(online.status, 400);
        const offline = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 1), key());
        assert.equal(offline.status, 201, offline.body.message);
    });
});

describe("sales review", () => {
    async function flagged() {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second Branch");
        const A = await createItem(ctx);
        const s1 = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 2), key());
        const s2 = await ctx.api.post("/sales", offlineCash(b2, A._id, 1), key());
        assert.equal(s1.status, 201, s1.body.message);
        assert.equal(s2.status, 201, s2.body.message);
        await stockIn(ctx, A._id, 5, 100);
        const fine = await ctx.api.post("/sales", offlineCash(ctx.branch, A._id, 1), key());
        assert.equal(fine.body.data.needsReview, false);
        return { ctx, b2, s1: s1.body.data, s2: s2.body.data };
    }

    test("owner sees every branch; manager only theirs; cashier is refused", async () => {
        const { ctx, b2, s1, s2 } = await flagged();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const all = await ctx.api.get("/sales/review");
        assert.equal(all.status, 200, all.body.message);
        assert.deepEqual(all.body.data.map((s) => s._id).sort(), [s1._id, s2._id].sort());
        assert.deepEqual(all.body.data.find((s) => s._id === s1._id).shortLines.map((l) => l.shortQuantity), [2]);

        const onlyB2 = await ctx.api.get(`/sales/review?branchId=${id(b2)}`);
        assert.deepEqual(onlyB2.body.data.map((s) => s._id), [s2._id]);

        const mine = await manager.api.get(`/sales/review?branchId=${id(b2)}`);
        assert.equal(mine.status, 200, mine.body.message);
        assert.deepEqual(mine.body.data.map((s) => s._id), [s1._id], "branchId ignored for managers");

        assert.equal((await cashier.api.get("/sales/review")).status, 403);
        assert.equal((await cashier.api.post(`/sales/${s1._id}/review`, { resolution: "accepted" })).status, 403);
    });

    test("review records who and when; only once; managers only in their branch", async () => {
        const { ctx, s1, s2 } = await flagged();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);

        const bad = await manager.api.post(`/sales/${s1._id}/review`, { resolution: "fixed" });
        assert.equal(bad.status, 400);

        const otherBranch = await manager.api.post(`/sales/${s2._id}/review`, { resolution: "accepted" });
        assert.equal(otherBranch.status, 404);

        const ok = await manager.api.post(`/sales/${s1._id}/review`, { resolution: "stock_corrected", note: "Counted shelf" });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.reviewStatus, "stock_corrected");
        assert.equal(ok.body.data.reviewedBy, id(manager.user));
        assert.equal(ok.body.data.reviewNote, "Counted shelf");
        assert.ok(ok.body.data.reviewedAt);

        const twice = await ctx.api.post(`/sales/${s1._id}/review`, { resolution: "accepted" });
        assert.equal(twice.status, 409);

        const pending = await ctx.api.get("/sales/review");
        assert.deepEqual(pending.body.data.map((s) => s._id), [s2._id]);
        const reviewed = await ctx.api.get("/sales/review?status=reviewed");
        assert.deepEqual(reviewed.body.data.map((s) => s._id), [s1._id]);

        const owner = await ctx.api.post(`/sales/${s2._id}/review`, { resolution: "accepted" });
        assert.equal(owner.status, 200, owner.body.message);
        assert.equal((await ctx.api.post("/sales/not-an-id/review", { resolution: "accepted" })).status, 404);
    });
});
