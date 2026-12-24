// QA phase 1, item 8: purchase cost, margins and batch cost never reach a
// user without cost rights (cashier by default). The right is: owner, or
// stock.addPurchase, or reports.profitLoss. The Counter catalog, receipts,
// returns, the server-side below-cost check and day close keep working.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, cashSale, staffUser, addBranch } from "./helpers.js";
import { canSeeCost, stripSaleCost } from "../src/utils/costVisibility.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const COST_KEYS = new Set([
    "costPrice", "costPriceAtSale", "batchAllocations", "costValue", "totalCost", "writtenOffCost",
    "totalValue", "totalShortfallValue", "shortfallValue", "unitCost", "totalStockValue", "cost",
]);
/** Every cost key found anywhere in a JSON value (path list). */
function costKeys(v, path = "$") {
    if (Array.isArray(v)) return v.flatMap((x, i) => costKeys(x, `${path}[${i}]`));
    if (v && typeof v === "object") {
        return Object.entries(v).flatMap(([k, x]) =>
            (COST_KEYS.has(k) ? [`${path}.${k}`] : []).concat(costKeys(x, `${path}.${k}`)));
    }
    return [];
}
const noCost = (body) => assert.deepEqual(costKeys(body.data ?? body), [], "cost fields leaked");
const grant = async (ctx, user, permissions) => {
    const r = await ctx.api.put(`/permissions/users/${user._id}`, { permissions });
    assert.equal(r.status, 200, r.body.message);
};

async function shop() {
    const ctx = await seedOrg();
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, item._id, 20, 100);
    const sale = await ctx.api.post("/sales", cashSale(ctx, item._id, 3));
    assert.equal(sale.status, 201, sale.body.message);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, item, sale: sale.body.data, cashier, manager };
}

describe("owner and manager keep every cost field", () => {
    test("owner and default manager see items, stock, batches, movements and sales with cost", async () => {
        const { ctx, item, sale, manager } = await shop();
        for (const api of [ctx.api, manager.api]) {
            const items = await api.get("/items");
            assert.equal(items.status, 200);
            assert.equal(items.body.data.find((i) => i._id === item._id.toString()).costPrice, 100);

            const stock = await api.get("/stock?page=1&limit=10");
            assert.equal(stock.status, 200, stock.body.message);
            assert.equal(stock.body.data[0].itemId.costPrice, 100);
            assert.equal(stock.body.summary.totalStockValue, 1700);

            const batches = await api.get("/stock/batches");
            assert.equal(batches.body.data[0].costPrice, 100);
            assert.equal(batches.body.data[0].itemId.costPrice, 100);

            const moves = await api.get("/stock/movements");
            assert.ok(moves.body.data.some((m) => m.costPrice === 100));

            const list = await api.get("/sales");
            assert.equal(list.body.data[0].items[0].costPriceAtSale, 100);
            assert.ok(list.body.data[0].items[0].batchAllocations.length > 0);
            const detail = await api.get(`/sales/${sale._id}`);
            assert.equal(detail.body.data.items[0].costPriceAtSale, 100);
        }
    });

    test("owner and manager dashboards keep the cost of returned goods", async () => {
        const { ctx, manager, sale } = await shop();
        const made = await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: sale.items[0].itemId, quantity: 1 }] });
        assert.equal(made.status, 201, made.body.message);
        for (const api of [ctx.api, manager.api]) {
            const dash = await api.get("/reports/dashboard-summary");
            assert.equal(dash.body.data.today.returns.cost, 100);
            assert.equal(dash.body.data.today.returns.amount, 150);
        }
    });

    test("the sale create response keeps cost for the owner", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", cashSale(ctx, item._id, 1));
        assert.equal(res.status, 201);
        assert.equal(res.body.data.items[0].costPriceAtSale, 100);
    });
});

describe("cashier gets no cost, margin or batch cost", () => {
    test("GET /items", async () => {
        const { cashier, item } = await shop();
        const res = await cashier.api.get("/items");
        assert.equal(res.status, 200);
        noCost(res.body);
        const row = res.body.data.find((i) => i._id === item._id.toString());
        assert.equal(row.sellingPrice, 150);
        assert.ok(row.name);
        const paged = await cashier.api.get("/items?page=1&limit=5");
        assert.equal(paged.status, 200);
        noCost(paged.body);
        assert.equal(paged.body.data[0].sellingPrice, 150);
    });

    test("GET /stock (list, paginated and not) has no item cost and no stock value", async () => {
        const { cashier } = await shop();
        const all = await cashier.api.get("/stock");
        assert.equal(all.status, 200, all.body.message);
        noCost(all.body);
        assert.equal(all.body.data[0].quantity, 17);
        assert.equal(all.body.data[0].itemId.sellingPrice, 150);
        const paged = await cashier.api.get("/stock?page=1&limit=10");
        assert.equal(paged.status, 200);
        noCost(paged.body);
        assert.equal("totalStockValue" in paged.body.summary, false);
        assert.equal(paged.body.summary.totalSKUs, 1);
        assert.equal(paged.body.data[0].isLowStock, false);
    });

    test("GET /stock/batches and /stock/movements", async () => {
        const { cashier } = await shop();
        const batches = await cashier.api.get("/stock/batches");
        assert.equal(batches.status, 200);
        assert.ok(batches.body.data.length > 0);
        noCost(batches.body);
        assert.equal(batches.body.data[0].remainingQuantity, 17);
        const moves = await cashier.api.get("/stock/movements");
        assert.equal(moves.status, 200);
        assert.ok(moves.body.data.length > 0);
        noCost(moves.body);
    });

    test("GET /sales and /sales/:id keep money fields and drop cost", async () => {
        const { cashier, ctx, item } = await shop();
        // a sale made by the cashier, so it is in their branch anyway
        const sold = await cashier.api.post("/sales", cashSale(ctx, item._id, 2));
        assert.equal(sold.status, 201, sold.body.message);
        noCost(sold.body);                       // create response (receipt)
        assert.equal(sold.body.data.items[0].lineTotal, 300);
        assert.equal(sold.body.data.totalAmount, 300);

        const list = await cashier.api.get("/sales");
        assert.equal(list.status, 200);
        assert.equal(list.body.data.length, 2);
        noCost(list.body);
        const detail = await cashier.api.get(`/sales/${sold.body.data._id}`);
        assert.equal(detail.status, 200);
        noCost(detail.body);
        assert.equal(detail.body.data.items[0].sellingPrice, 150);
        assert.equal(detail.body.data.items[0].quantity, 2);
        assert.equal(detail.body.data.leftOnCreditAtSale, 0);
    });

    test("an idempotent replay of a sale is stripped too", async () => {
        const { cashier, ctx, item } = await shop();
        const headers = { "Idempotency-Key": "cost-vis-replay-1" };
        const a = await cashier.api.post("/sales", cashSale(ctx, item._id, 1), headers);
        assert.equal(a.status, 201, a.body.message);
        const b = await cashier.api.post("/sales", cashSale(ctx, item._id, 1), headers);
        assert.equal(b.status, 200);
        noCost(b.body);
    });

    test("sales review list and decision: cashier granted sales.review sees no cost", async () => {
        const { cashier, ctx, item, manager } = await shop();
        await grant(ctx, cashier.user, { sales: { review: true } });
        // an offline sale of more than the branch has -> needs review
        const off = await cashier.api.post("/sales", {
            ...cashSale(ctx, item._id, 30), offline: true, soldAt: new Date().toISOString(),
        }, { "Idempotency-Key": "cost-vis-offline-1" });
        assert.equal(off.status, 201, off.body.message);
        noCost(off.body);

        const q = await cashier.api.get("/sales/review");
        assert.equal(q.status, 200, q.body.message);
        assert.ok(q.body.data.length >= 1);
        noCost(q.body);
        assert.ok(q.body.data[0].shortLines.length > 0);

        const mq = await manager.api.get("/sales/review");
        assert.ok(costKeys(mq.body.data).length > 0, "manager keeps cost in the review list");

        // Nobody decides their own sale, so the one decided here is a colleague's.
        const theirs = await manager.api.post("/sales", {
            ...cashSale(ctx, item._id, 30), offline: true, soldAt: new Date().toISOString(),
        }, { "Idempotency-Key": "cost-vis-offline-2" });
        assert.equal(theirs.status, 201, theirs.body.message);
        const decided = await cashier.api.post(`/sales/${theirs.body.data._id}/review`, { resolution: "accepted" });
        assert.equal(decided.status, 200, decided.body.message);
        noCost(decided.body);
    });

    test("returns of a sale (list and create) carry no cost", async () => {
        const { cashier, ctx, sale } = await shop();
        const made = await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: sale.items[0].itemId, quantity: 1 }] });
        assert.equal(made.status, 201, made.body.message);
        assert.ok(made.body.data.totalCost > 0, "owner sees the cost");

        const list = await cashier.api.get(`/sales/${sale._id}/returns`);
        assert.equal(list.status, 200);
        assert.equal(list.body.data.length, 1);
        noCost(list.body);
        assert.equal(list.body.data[0].totalRefund, 150);
        assert.equal(list.body.data[0].items[0].refundAmount, 150);

        // a cashier who was allowed to return gets no cost back either
        await grant(ctx, cashier.user, { returns: { create: true } });
        const again = await cashier.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: sale.items[0].itemId, quantity: 1 }] });
        assert.equal(again.status, 201, again.body.message);
        noCost(again.body);
        assert.equal(again.body.data.totalRefund, 150);
    });

    test("transfers and adjustments (granted view) carry no cost; the manager's do", async () => {
        const { cashier, ctx, item, manager } = await shop();
        const second = await addBranch(ctx, "Cost Branch Two");
        const sent = await ctx.api.post("/transfers", {
            fromBranchId: ctx.branch._id.toString(), toBranchId: second._id.toString(),
            items: [{ itemId: item._id.toString(), quantity: 2 }],
        });
        assert.equal(sent.status, 201, sent.body.message);
        assert.ok(sent.body.data.totalValue > 0);
        const adj = await ctx.api.post("/stock/adjustments", {
            branchId: ctx.branch._id.toString(), itemId: item._id.toString(), quantityChange: -1, reason: "damaged",
        });
        assert.equal(adj.status, 201, adj.body.message);

        await grant(ctx, cashier.user, { transfers: { view: true }, adjustments: { view: true } });
        const tl = await cashier.api.get("/transfers");
        assert.equal(tl.status, 200, tl.body.message);
        assert.ok(tl.body.data.length >= 1);
        noCost(tl.body);
        assert.equal(tl.body.data[0].totalQuantity, 2);
        const td = await cashier.api.get(`/transfers/${sent.body.data._id}`);
        assert.equal(td.status, 200, td.body.message);
        noCost(td.body);
        assert.equal(td.body.data.items[0].quantity, 2);

        const al = await cashier.api.get("/stock/adjustments");
        assert.equal(al.status, 200, al.body.message);
        assert.ok(al.body.data.length >= 1);
        noCost(al.body);
        assert.equal(al.body.data[0].quantityChange, -1);
        const ad = await cashier.api.get(`/stock/adjustments/${adj.body.data._id}`);
        noCost(ad.body);

        // the manager still sees the figures
        const mt = await manager.api.get(`/transfers/${sent.body.data._id}`);
        assert.ok(mt.body.data.totalValue > 0);
        assert.ok(mt.body.data.items[0].costValue > 0);
        const ma = await manager.api.get("/stock/adjustments");
        assert.ok(ma.body.data[0].unitCost > 0);
    });

    test("item create and edit responses to a user without cost rights have no cost", async () => {
        const { cashier, ctx, item } = await shop();
        await grant(ctx, cashier.user, { items: { create: true, edit: true } });
        const created = await cashier.api.post("/items", {
            categoryId: ctx.category._id.toString(), name: "Cashier made", costPrice: 10, sellingPrice: 20, unit: "piece",
        });
        assert.equal(created.status, 201, created.body.message);
        noCost(created.body);
        assert.equal(created.body.data.sellingPrice, 20);
        const edited = await cashier.api.put(`/items/${item._id}`, { sellingPrice: 160 });
        assert.equal(edited.status, 200, edited.body.message);
        noCost(edited.body);
        assert.equal(edited.body.data.sellingPrice, 160);
        // the cost was stored, only hidden
        assert.equal((await mongoose.model("Item").findById(created.body.data._id).lean()).costPrice, 10);
    });
});

describe("the rule: owner, stock.addPurchase or reports.profitLoss", () => {
    test("granting stock.addPurchase to a cashier gives cost back", async () => {
        const { cashier, ctx, item } = await shop();
        await grant(ctx, cashier.user, { stock: { addPurchase: true } });
        const items = await cashier.api.get("/items");
        assert.equal(items.body.data.find((i) => i._id === item._id.toString()).costPrice, 100);
    });

    test("granting reports.profitLoss to a cashier gives cost back", async () => {
        const { cashier, ctx, sale } = await shop();
        await grant(ctx, cashier.user, { reports: { profitLoss: true } });
        const detail = await cashier.api.get(`/sales/${sale._id}`);
        assert.equal(detail.body.data.items[0].costPriceAtSale, 100);
        const batches = await cashier.api.get("/stock/batches");
        assert.equal(batches.body.data[0].costPrice, 100);
    });

    test("manager with addPurchase and profitLoss both off loses cost; switching one back on restores it", async () => {
        const { manager, ctx } = await shop();
        await grant(ctx, manager.user, { stock: { addPurchase: false }, reports: { profitLoss: false } });
        const items = await manager.api.get("/items");
        noCost(items.body);
        const batches = await manager.api.get("/stock/batches");
        noCost(batches.body);
        const sales = await manager.api.get("/sales");
        noCost(sales.body);

        await grant(ctx, manager.user, { reports: { profitLoss: true } });
        const again = await manager.api.get("/stock/batches");
        assert.equal(again.body.data[0].costPrice, 100);
    });

    test("a role default turned off for cashiers works the same as a user override", async () => {
        const { cashier, ctx } = await shop();
        assert.equal((await ctx.api.put("/permissions/roles/cashier", { permissions: { reports: { profitLoss: true } } })).status, 200);
        const batches = await cashier.api.get("/stock/batches");
        assert.equal(batches.body.data[0].costPrice, 100);
        assert.equal((await ctx.api.put("/permissions/roles/cashier", { permissions: { reports: { profitLoss: false } } })).status, 200);
        const hidden = await cashier.api.get("/stock/batches");
        noCost(hidden.body);
    });

    test("canSeeCost falls back to the resolved permissions when a route did not run checkPermission", async () => {
        const { cashier, manager, ctx } = await shop();
        const req = (u, role) => ({ user: { id: u.user._id, role, organizationId: ctx.org._id } });
        assert.equal(await canSeeCost(req(cashier, "cashier")), false);
        assert.equal(await canSeeCost(req(manager, "manager")), true);
        assert.equal(await canSeeCost({ user: { role: "admin" } }), true);
        assert.equal(await canSeeCost({ user: { role: "superAdmin" } }), true);
    });

    test("stripSaleCost does not mutate its input and leaves the other fields", () => {
        const sale = { totalAmount: 10, items: [{ itemId: "a", sellingPrice: 5, costPriceAtSale: 3, batchAllocations: [{ costPrice: 3 }] }] };
        const out = stripSaleCost(sale);
        assert.equal(sale.items[0].costPriceAtSale, 3);
        assert.deepEqual(out, { totalAmount: 10, items: [{ itemId: "a", sellingPrice: 5 }] });
    });
});

describe("what the cashier still needs keeps working", () => {
    test("pos catalog has no cost and keeps every field the Counter reads", async () => {
        const { cashier, ctx, item } = await shop();
        const res = await cashier.api.get(`/pos/catalog?branchId=${ctx.branch._id}`);
        assert.equal(res.status, 200, res.body.message);
        noCost(res.body);
        const row = res.body.data.items.find((i) => i.id === item._id.toString());
        for (const k of ["id", "name", "sku", "barcode", "unit", "sellingPrice", "categoryId", "categoryName", "stock"]) {
            assert.ok(k in row, `catalog item keeps ${k}`);
        }
        assert.equal(row.sellingPrice, 150);
        assert.equal(row.stock, 17);
        for (const k of ["serverTime", "currency", "categories", "customers", "full"]) assert.ok(k in res.body.data);
    });

    test("the below-cost refusal still runs server-side for a cashier who cannot see the cost", async () => {
        const { cashier, ctx } = await shop();
        // cost 100, price 102, 5% discount (the cashier limit) = 96.90: below cost
        const thin = await createItem(ctx, { costPrice: 100, sellingPrice: 102 });
        await stockIn(ctx, thin._id, 5, 100);
        const res = await cashier.api.post("/sales", { ...cashSale(ctx, thin._id, 1, 102), discount: 5.1, amountPaid: 96.9 });
        assert.equal(res.status, 403, res.body.message);
        assert.equal(res.body.code, "BELOW_COST");
        assert.equal(await mongoose.model("Sale").countDocuments({ "items.itemId": thin._id }), 0);
    });

    test("cost is stored untouched in the database for the cashier's sale (only hidden in the response)", async () => {
        const { cashier, ctx, item } = await shop();
        const sold = await cashier.api.post("/sales", cashSale(ctx, item._id, 2));
        assert.equal(sold.status, 201, sold.body.message);
        const saved = await mongoose.model("Sale").findById(sold.body.data._id).lean();
        assert.equal(saved.items[0].costPriceAtSale, 100);
        assert.ok(saved.items[0].batchAllocations.length > 0);
    });

    test("cashier day close, dashboard and low stock responses have no cost keys", async () => {
        const { cashier } = await shop();
        const dash = await cashier.api.get("/reports/dashboard-summary");
        assert.equal(dash.status, 200, dash.body.message);
        noCost(dash.body);
        assert.equal(dash.body.data.today.returns.count, 0);
        assert.equal("amount" in dash.body.data.today.returns, true);
        const exp = await cashier.api.get("/day-close/expected");
        assert.equal(exp.status, 200, exp.body.message);
        noCost(exp.body);
    });

    test("cashier period reports stay free of cost and profit (existing rule)", async () => {
        const { cashier } = await shop();
        const res = await cashier.api.get("/reports/period/business-summary?period=month");
        assert.equal(res.status, 200, res.body.message);
        assert.equal("costOfGoods" in res.body.data, false);
        assert.equal("grossProfit" in res.body.data, false);
    });
});

describe("sale list and detail show the money account name", () => {
    test("a JazzCash sale returns the account name, and a cashier still gets no cost", async () => {
        const ctx = await seedOrg();
        const jazz = await ctx.api.post("/money-accounts", { name: "JazzCash Shop", moneyKind: "jazzcash", branchId: ctx.branch._id.toString(), last4: "4321" });
        assert.equal(jazz.status, 201, jazz.body.message);
        const item = await createItem(ctx, { costPrice: 5, sellingPrice: 10 });
        await stockIn(ctx, item._id, 10, 5);
        const sale = await ctx.api.post("/sales", { ...cashSale(ctx, item._id, 1, 10), moneyAccountId: jazz.body.data._id });
        assert.equal(sale.status, 201, sale.body.message);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        for (const api of [ctx.api, cashier.api]) {
            const list = await api.get("/sales");
            assert.equal(list.status, 200, list.body.message);
            assert.equal(list.body.data[0].moneyAccountId.name, "JazzCash Shop");
            const one = await api.get(`/sales/${sale.body.data._id}`);
            assert.equal(one.status, 200, one.body.message);
            assert.equal(one.body.data.moneyAccountId.name, "JazzCash Shop");
            assert.equal(one.body.data.moneyAccountId.last4, "4321");
        }
        noCost((await cashier.api.get("/sales")).body);
    });
});
