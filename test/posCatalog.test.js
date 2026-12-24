// Phase 5A: the Counter's offline catalog (GET /pos/catalog).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, customer, line, credit } from "./reportFixtures.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const pause = (ms = 15) => new Promise((r) => setTimeout(r, ms));

async function shop() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const A = await createItem(ctx, { name: "Alpha", sku: "ALP-1", barcode: "111", costPrice: 100, sellingPrice: 150 });
    const B = await createItem(ctx, { name: "Bravo", costPrice: 50, sellingPrice: 80 });
    const C = await createItem(ctx, { name: "Charlie", costPrice: 10, sellingPrice: 20 });
    const Off = await createItem(ctx, { name: "Old Item", costPrice: 10, sellingPrice: 20 });
    await stockIn(ctx, A._id, 10, 100);
    await stockIn(ctx, B._id, 4, 50, b2._id); // only in the second branch
    await M("Item").updateOne({ _id: Off._id }, { $set: { isActive: false } });
    const cust = await customer(ctx, ctx.branch._id, "Kamran");
    const sale = await ctx.api.post("/sales", credit(ctx.branch._id, cust._id, [line(A._id, 2, 150)], 100));
    assert.equal(sale.status, 201, sale.body.message);
    return { ctx, b2, A, B, C, Off, cust };
}

describe("GET /pos/catalog", () => {
    test("full catalog: active items with branch stock, categories, customers with balance, currency", async () => {
        const { ctx, b2, A, B, Off, cust } = await shop();

        const noBranch = await ctx.api.get("/pos/catalog");
        assert.equal(noBranch.status, 400, "owner must pass branchId");

        const res = await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}`);
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.full, true);
        assert.equal(d.branchId, id(ctx.branch));
        assert.ok(!Number.isNaN(Date.parse(d.serverTime)));
        assert.deepEqual(d.currency, { code: "PKR", symbol: "Rs." });
        assert.equal(d.deactivated, null);

        const a = d.items.find((i) => i.id === id(A));
        assert.deepEqual(a, {
            id: id(A), name: "Alpha", sku: "ALP-1", barcode: "111", unit: "piece", sellingPrice: 150, reorderLevel: 0,
            categoryId: id(ctx.category), categoryName: "General", stock: 8,
        });
        assert.equal(d.items.find((i) => i.id === id(B)).stock, 0, "B's stock is in the other branch");
        assert.equal(d.items.some((i) => i.id === id(Off)), false, "inactive items are left out");
        assert.equal("costPrice" in a, false, "no cost on the Counter");

        assert.deepEqual(d.categories, [{ id: id(ctx.category), name: "General" }]);
        assert.deepEqual(d.customers, [{ id: id(cust), name: "Kamran", phone: null, balance: 200 }]);

        const other = await ctx.api.get(`/pos/catalog?branchId=${id(b2)}`);
        assert.equal(other.body.data.items.find((i) => i.id === id(B)).stock, 4);
    });

    test("staff are locked to their branch; cashier without sales.create is refused", async () => {
        const { ctx, b2 } = await shop();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const own = await cashier.api.get("/pos/catalog");
        assert.equal(own.status, 200, own.body.message);
        assert.equal(own.body.data.branchId, id(ctx.branch));

        const other = await cashier.api.get(`/pos/catalog?branchId=${id(b2)}`);
        assert.equal(other.status, 403);

        await M("Permission").create({
            organizationId: ctx.org._id, role: "cashier", userId: null,
            permissions: { sales: { create: false } },
        });
        const refused = await cashier.api.get("/pos/catalog");
        assert.equal(refused.status, 403);
    });

    test("since: only what changed (item, its stock, customers) plus deactivated ids", async () => {
        const { ctx, A, B, C, cust } = await shop();
        const full = await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}`);
        const since = full.body.data.serverTime;
        await pause();

        // A: stock changes (a sale). B: price changes. C: untouched.
        const sale = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "cash", items: [line(A._id, 1, 150)], amountPaid: 150,
        });
        assert.equal(sale.status, 201, sale.body.message);
        assert.equal((await ctx.api.put(`/items/${id(B)}`, { sellingPrice: 90 })).status, 200);
        const deact = await ctx.api.put(`/items/${id(C)}`, { isActive: false });
        assert.equal(deact.status, 200, deact.body.message);
        const newCust = await customer(ctx, ctx.branch._id, "Naveed");
        assert.equal((await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Temp" })).status, 201);
        const temp = await M("Customer").findOne({ organizationId: ctx.org._id, name: "Temp" });
        await M("Customer").updateOne({ _id: temp._id }, { $set: { isActive: false } });

        const res = await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}&since=${encodeURIComponent(since)}`);
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.full, false);
        assert.deepEqual(d.items.map((i) => i.name).sort(), ["Alpha", "Bravo"]);
        assert.equal(d.items.find((i) => i.id === id(A)).stock, 7);
        assert.equal(d.items.find((i) => i.id === id(B)).sellingPrice, 90);
        assert.deepEqual(d.customers.map((c) => c.id), [id(newCust)], "Kamran did not change");
        assert.deepEqual(d.deactivated.items, [id(C)]);
        assert.deepEqual(d.deactivated.customers, [id(temp)]);
        assert.equal(d.categories.length, 1, "categories always in full");
        assert.ok(new Date(d.serverTime) > new Date(since));

        // A payment changes Kamran's balance → he is in the next delta.
        const next = d.serverTime;
        await pause();
        const pay = await ctx.api.post("/payments", { customerId: id(cust), branchId: id(ctx.branch), amount: 50 });
        assert.equal(pay.status, 201, pay.body.message);
        const again = await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}&since=${encodeURIComponent(next)}`);
        assert.deepEqual(again.body.data.customers, [{ id: id(cust), name: "Kamran", phone: null, balance: 150 }]);
        assert.deepEqual(again.body.data.items, []);

        const bad = await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}&since=yesterday`);
        assert.equal(bad.status, 400);
    });
});
