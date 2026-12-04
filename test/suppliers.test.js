// Phase 5A: suppliers, what we owe them, stock in from a supplier, payments,
// supplier dues report and owedToSuppliers on the business summary.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, staffUser } from "./helpers.js";
import supertest from "supertest";
import { M, id } from "./reportFixtures.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `supplier-test-${Date.now()}-${++keyN}` });

async function newSupplier(ctx, name, openingBalance = 0, api = ctx.api) {
    const res = await api.post("/suppliers", { name, phone: "0300-1234567", openingBalance });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

const balance = async (s) => (await M("Supplier").findById(id(s)).lean()).currentBalance;
const ledger = (s) => M("SupplierLedger").find({ supplierId: id(s) }).sort({ createdAt: 1, _id: 1 }).lean();

describe("suppliers", () => {
    test("create with opening balance; stock in with a partial payment raises the balance by value − paid", async () => {
        const ctx = await seedOrg();
        const sup = await newSupplier(ctx, "Kissan Seeds", 1000);
        assert.equal(sup.currentBalance, 1000);
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });

        const res = await ctx.api.post("/stock/add", {
            itemId: id(A), branchId: id(ctx.branch), quantity: 10, costPrice: 100,
            supplierId: id(sup), paidAmount: 400,
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.supplier.currentBalance, 1600);
        assert.equal(res.body.data.batch.supplierId, id(sup));
        assert.equal(res.body.data.movement.supplierId, id(sup));
        assert.equal(await balance(sup), 1600);

        const entries = await ledger(sup);
        assert.deepEqual(entries.map((e) => [e.type, e.amount, e.balanceAfter]), [
            ["opening", 1000, 1000],
            ["purchase", 1000, 2000],
            ["payment", 400, 1600],
        ]);
        assert.equal(String(entries[1].refId), res.body.data.batch._id);
        assert.equal(entries[1].refType, "StockBatch");
        assert.equal(String(entries[1].branchId), id(ctx.branch));

        // Fully on credit (no paidAmount) → purchase entry only.
        const credit = await ctx.api.post("/stock/add", {
            itemId: id(A), branchId: id(ctx.branch), quantity: 2, costPrice: 100, supplierId: id(sup),
        });
        assert.equal(credit.status, 201, credit.body.message);
        assert.equal(await balance(sup), 1800);
        assert.equal((await ledger(sup)).length, 4);

        // Plain stock in still works with no supplier.
        const plain = await ctx.api.post("/stock/add", { itemId: id(A), branchId: id(ctx.branch), quantity: 1 });
        assert.equal(plain.status, 201, plain.body.message);
        assert.equal(plain.body.data.batch.supplierId, null);
    });

    test("bad stock in changes nothing: paidAmount over value, paidAmount without supplier, inactive supplier", async () => {
        const ctx = await seedOrg();
        const sup = await newSupplier(ctx, "Agro Chem");
        const A = await createItem(ctx);
        const add = (extra) => ctx.api.post("/stock/add", { itemId: id(A), branchId: id(ctx.branch), quantity: 5, costPrice: 100, ...extra });

        assert.equal((await add({ supplierId: id(sup), paidAmount: 501 })).status, 400);
        assert.equal((await add({ paidAmount: 100 })).status, 400);
        await M("Supplier").updateOne({ _id: sup._id }, { $set: { isActive: false } });
        assert.equal((await add({ supplierId: id(sup), paidAmount: 0 })).status, 400);

        assert.equal(await balance(sup), 0);
        assert.equal((await ledger(sup)).length, 0);
        assert.equal(await M("StockBatch").countDocuments({ itemId: A._id }), 0);
    });

    test("stock in that fails after the supplier was charged rolls everything back", async () => {
        const ctx = await seedOrg();
        const sup = await newSupplier(ctx, "Rollback Traders", 200);
        const A = await createItem(ctx);

        const StockMovement = M("StockMovement");
        const original = StockMovement.create;
        StockMovement.create = async function () { throw new Error("disk full (test)"); };
        let res;
        try {
            res = await ctx.api.post("/stock/add", {
                itemId: id(A), branchId: id(ctx.branch), quantity: 5, costPrice: 100,
                supplierId: id(sup), paidAmount: 100,
            });
        } finally {
            StockMovement.create = original;
        }
        assert.equal(res.status, 500);
        assert.equal(await balance(sup), 200);
        assert.deepEqual((await ledger(sup)).map((e) => e.type), ["opening"]);
        assert.equal(await M("StockBatch").countDocuments({ itemId: A._id }), 0);
        assert.equal(await M("Stock").countDocuments({ itemId: A._id }), 0);
    });

    test("payments: can't pay more than owed unless allowAdvance; Idempotency-Key replays", async () => {
        const ctx = await seedOrg();
        const sup = await newSupplier(ctx, "Pay Me", 1000);

        const over = await ctx.api.post(`/suppliers/${id(sup)}/payments`, { amount: 1000.5, branchId: id(ctx.branch) });
        assert.equal(over.status, 400);
        assert.match(over.body.message, /exceeds/);
        assert.equal((await ctx.api.post(`/suppliers/${id(sup)}/payments`, { amount: 10 })).status, 400, "owner: branchId required");

        const headers = key();
        const body = { amount: 600, branchId: id(ctx.branch), note: "Cash" };
        const [p1, p2] = await Promise.all([
            ctx.api.post(`/suppliers/${id(sup)}/payments`, body, headers),
            ctx.api.post(`/suppliers/${id(sup)}/payments`, body, headers),
        ]);
        assert.deepEqual([p1.status, p2.status].sort(), [200, 201]);
        assert.equal(p1.body.data.entry._id, p2.body.data.entry._id);
        assert.equal(await balance(sup), 400);

        const advance = await ctx.api.post(`/suppliers/${id(sup)}/payments`, { amount: 500, branchId: id(ctx.branch), allowAdvance: true });
        assert.equal(advance.status, 201, advance.body.message);
        assert.equal(advance.body.data.currentBalance, -100);
        assert.deepEqual((await ledger(sup)).map((e) => [e.type, e.amount, e.balanceAfter]), [
            ["opening", 1000, 1000], ["payment", 600, 400], ["payment", 500, -100],
        ]);

        const page = await ctx.api.get(`/suppliers/${id(sup)}/ledger?limit=2`);
        assert.equal(page.status, 200, page.body.message);
        assert.equal(page.body.data.entries.length, 2);
        assert.equal(page.body.data.entries[0].amount, 500, "newest first");
        assert.equal(page.body.pagination.total, 3);
        assert.equal(page.body.data.supplier.currentBalance, -100);

        await assert.rejects(() => M("SupplierLedger").updateOne({ supplierId: sup._id }, { $set: { amount: 1 } }), /immutable/);
        await assert.rejects(() => M("SupplierLedger").deleteMany({ supplierId: sup._id }), /immutable/);
    });

    test("permissions: manager views/creates/pays but can't edit; cashier has no access; CRUD", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const sup = await newSupplier(ctx, "Manager Made", 300, manager.api);
        assert.equal((await manager.api.get("/suppliers")).body.data.length, 1);
        assert.equal((await manager.api.put(`/suppliers/${id(sup)}`, { name: "Renamed" })).status, 403);
        const pay = await manager.api.post(`/suppliers/${id(sup)}/payments`, { amount: 100 });
        assert.equal(pay.status, 201, pay.body.message);
        assert.equal(String(pay.body.data.entry.branchId), id(ctx.branch), "manager pays from own branch");
        assert.equal((await cashier.api.get("/suppliers")).status, 403);
        assert.equal((await cashier.api.post("/suppliers", { name: "X" })).status, 403);

        const upd = await ctx.api.put(`/suppliers/${id(sup)}`, { name: "Renamed", address: "Multan" });
        assert.equal(upd.status, 200, upd.body.message);
        assert.equal(upd.body.data.name, "Renamed");
        assert.equal(upd.body.data.currentBalance, 200);
        assert.equal((await ctx.api.put(`/suppliers/${id(sup)}`, { currentBalance: 0 })).status, 400);
        assert.equal((await ctx.api.get("/suppliers/123")).status, 404);

        const del = await request(ctx, "delete", `/suppliers/${id(sup)}`);
        assert.equal(del.status, 200, del.body.message);
        assert.equal((await ctx.api.get("/suppliers")).body.data.length, 0);
        assert.equal((await ctx.api.get("/suppliers?includeInactive=true")).body.data.length, 1);
    });

    test("supplier dues report and owedToSuppliers on the business summary (profit viewers only)", async () => {
        const ctx = await seedOrg();
        const big = await newSupplier(ctx, "Big Debt", 1600);
        const small = await newSupplier(ctx, "Small Debt", 300);
        await newSupplier(ctx, "Settled", 0);
        const adv = await newSupplier(ctx, "Advance Paid", 0);
        const p = await ctx.api.post(`/suppliers/${id(adv)}/payments`, { amount: 50, branchId: id(ctx.branch), allowAdvance: true });
        assert.equal(p.status, 201, p.body.message);

        const res = await ctx.api.get("/reports/period/supplier-dues");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.period, null);
        const d = res.body.data;
        assert.deepEqual(d.suppliers.map((s) => [s.name, s.balance]), [["Big Debt", 1600], ["Small Debt", 300], ["Advance Paid", -50]]);
        assert.equal(d.totalOwed, 1900);
        assert.equal(d.totalAdvance, 50);
        assert.equal(d.supplierCount, 2);
        assert.ok(d.suppliers.find((s) => s.name === "Advance Paid").lastPaymentAt);
        assert.equal(d.suppliers[0].supplierId, id(big));
        assert.notEqual(d.suppliers[1].supplierId, id(big));
        void small;

        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await manager.api.get("/reports/period/supplier-dues")).status, 200);
        assert.equal((await cashier.api.get("/reports/period/supplier-dues")).status, 403);

        const owner = await ctx.api.get("/reports/period/business-summary?period=month");
        assert.equal(owner.status, 200, owner.body.message);
        assert.equal(owner.body.data.owedToSuppliers, 1900);
        assert.equal(owner.body.compare.owedToSuppliers, 1900);
        const branchView = await ctx.api.get(`/reports/period/business-summary?period=month&branchId=${id(ctx.branch)}`);
        assert.equal(branchView.body.data.owedToSuppliers, 1900, "branch-agnostic");
        const mgr = await manager.api.get("/reports/period/business-summary?period=month");
        assert.equal(mgr.body.data.owedToSuppliers, 1900);
        const csh = await cashier.api.get("/reports/period/business-summary?period=month");
        assert.equal(csh.status, 200, csh.body.message);
        assert.equal("owedToSuppliers" in csh.body.data, false);
    });
});

// helpers.js has no delete(); go through supertest directly (app from startApp,
// never imported statically: that would load .env before NODE_ENV=test).
function request(ctx, method, path) {
    return supertest(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${ctx.token}`);
}
