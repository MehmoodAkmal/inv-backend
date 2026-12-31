// Home (plans/better-home.md, B2): gross profit in the dashboard summary and
// GET /reports/home-balances. Every figure must equal its report page to the
// paisa, and a viewer without the right gets no cost or profit, not even a key.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";
import { M, id, line, cash, credit, saleAt, returnAt, customer } from "./reportFixtures.js";
import { FEATURE_KEYS } from "../src/utils/features.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = (x) => new mongoose.Types.ObjectId(id(x));
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const set = (model, _id, fields) => M(model).collection.updateOne({ _id: oid(_id) }, { $set: fields });
const summaryOf = async (api, q = "") => ok(await api.get(`/reports/dashboard-summary${q}`));
const balancesOf = async (api, q = "") => ok(await api.get(`/reports/home-balances${q}`));
/** Only these features are off. */
const turnOff = async (ctx, ...off) => {
    const org = await M("Organization").findById(ctx.org._id);
    org.enabledFeatures = FEATURE_KEYS.filter((k) => !off.includes(k));
    await org.save();
};
const grant = async (ctx, person, permissions) => ok(await ctx.api.put(`/permissions/users/${person.user._id}`, { permissions }));

/** Every key anywhere in a JSON value. */
const keysOf = (v) => (v && typeof v === "object"
    ? Object.entries(v).flatMap(([k, x]) => (Array.isArray(v) ? [] : [k]).concat(keysOf(x))) : []);
const COST_KEYS = ["grossProfit", "stockValue", "cost", "costOfGoods", "writtenOffCost", "netProfit"];
const costKeys = (v) => keysOf(v).filter((k) => COST_KEYS.includes(k));

/** Every read while `fn` runs: { coll, args }. */
async function readsOf(fn) {
    const seen = [];
    mongoose.set("debug", (coll, method, ...args) => { if (/^(find|findOne|aggregate)$/.test(method)) seen.push({ coll, args: JSON.stringify(args) }); });
    try { await fn(); } finally { mongoose.set("debug", false); }
    return seen;
}
const collection = (model) => M(model).collection.collectionName;

/** Two branches with costs in parts of a paisa, returns, dues, an advance, old stock without lots, goods on the way. */
async function shop() {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    const rice = await createItem(ctx, { unit: "kg", costPrice: 183.33, sellingPrice: 240 });
    const soap = await createItem(ctx, { costPrice: 33.33, sellingPrice: 50 });
    const oil = await createItem(ctx, { unit: "litre", costPrice: 412.55, sellingPrice: 520 });
    for (const b of [B1, B2]) {
        await stockIn(ctx, rice._id, 25.375, 183.33, b._id);
        await stockIn(ctx, rice._id, 10.125, 190.07, b._id);
        await stockIn(ctx, soap._id, 40, 33.33, b._id);
        await stockIn(ctx, oil._id, 7.777, 412.55, b._id);
    }
    // Thirds of a rupee, as a bill in packs saves them
    await M("StockBatch").collection.updateMany({ organizationId: ctx.org._id, itemId: { $in: [oid(soap), oid(oil)] } }, { $mul: { costPrice: 1.0001 } });

    const yesterday = new Date(localMidnight(todayLocal()).getTime() - 3 * 3600 * 1000);
    const ali = await customer(ctx, B1._id, "Ali", 1500.55);
    const bilal = await customer(ctx, B2._id, "Bilal", 700.1);
    const off = await customer(ctx, B2._id, "Switched off", 99.99);
    await set("Customer", off, { isActive: false });
    await customer(ctx, B1._id, "Owes nothing");

    for (const [b, who] of [[B1, ali], [B2, bilal]]) {
        for (const when of [null, yesterday]) {
            const sale = await saleAt(ctx, cash(b, [line(rice._id, 1.375, 240), line(soap._id, 3, 50)]), when);
            await saleAt(ctx, credit(b, who, [line(oil._id, 0.333, 520), line(soap._id, 2, 50)], 50, 7.77), when);
            await returnAt(ctx, sale._id, [{ itemId: id(rice), quantity: 0.375 }], when);
            // 0.4 of a paisa more cost in each branch: rounded per branch it is
            // gone, rounded once for both it would be a paisa
            await M("Sale").collection.updateOne({ _id: oid(sale) }, { $inc: { "items.1.costPriceAtSale": 0.004 / 3 } });
        }
    }

    for (const [name, openingBalance] of [["Mill", 12000.45], ["Traders", 800.05], ["Paid ahead", 0]]) {
        const s = ok(await ctx.api.post("/suppliers", { name, openingBalance }), 201);
        if (name === "Paid ahead") await set("Supplier", s, { currentBalance: -5000 });
        if (name === "Traders") await set("Supplier", s, { isActive: false });
    }

    // Stock from before lots, a sold-out product, a switched-off product, goods on the way
    await M("Stock").collection.updateOne({ organizationId: ctx.org._id, branchId: B2._id, itemId: oid(rice) }, { $inc: { quantity: 4.5 } });
    const gone = await createItem(ctx, { costPrice: 77 });
    await stockIn(ctx, gone._id, 1, 77);
    await saleAt(ctx, cash(B1, [line(gone._id, 1, 150)]));
    await set("Item", soap, { isActive: false });
    ok(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: id(oil), quantity: 2.5 }] }), 201);
    return { ctx, B1, B2, yesterday: addDays(todayLocal(), -1) };
}

describe("the figures of Home equal the report pages", () => {
    test("all branches and each branch: profit, money to receive and to pay, stock value", async () => {
        const { ctx, B1, B2, yesterday } = await shop();
        const report = async (name, q) => ok(await ctx.api.get(`/reports/period/${name}?${q}`));
        const seen = [];
        for (const branch of [null, B1, B2]) {
            const q = branch ? `branchId=${id(branch)}` : "";
            const day = async (date) => (await report("profit-loss", `period=day&date=${date}&compare=none&${q}`)).total;
            const summary = await summaryOf(ctx.api, `?${q}`);
            for (const [part, date] of [["today", todayLocal()], ["yesterday", yesterday]]) {
                const pl = await day(date);
                assert.ok(pl.returns > 0 && pl.costOfGoods > 0);
                assert.equal(summary[part].grossProfit, pl.grossProfit, `${part} ${q}`);
                assert.equal(summary[part].totalAmount, pl.netSales, `${part} ${q}`);
            }

            const dues = await report("customer-dues", q);
            const data = await balancesOf(ctx.api, `?${q}`);
            assert.deepEqual(data, {
                branchId: branch ? id(branch) : null,
                toReceive: { amount: dues.totalOwed, customers: dues.customerCount },
                toPay: { amount: (await report("supplier-dues", q)).totalOwed, allBranches: true },
                stockValue: { amount: (await report("stock", q)).onHand.stockValue },
            });
            assert.equal(data.toPay.amount, 12800.5, "an advance is not netted off, a switched-off supplier counts");
            seen.push({ profit: summary.today.grossProfit, owed: data.toReceive, stock: data.stockValue.amount });
        }
        const [all, one, two] = seen;
        for (const pick of [(s) => s.profit, (s) => s.owed.amount, (s) => s.stock]) {
            assert.ok(pick(one) > 0 && pick(two) > 0);
            assert.equal(Math.round(pick(all) * 100), Math.round(pick(one) * 100) + Math.round(pick(two) * 100));
        }
        assert.deepEqual([all.owed.customers, one.owed.customers, two.owed.customers], [3, 1, 2]);
    });

    test("a day sold below cost is a loss, an empty shop is all zeros", async () => {
        const ctx = await seedOrg();
        const summary = await summaryOf(ctx.api);
        assert.deepEqual([summary.today.grossProfit, summary.yesterday.grossProfit], [0, 0]);
        assert.deepEqual(await balancesOf(ctx.api, "?branchId=all"), {
            branchId: null, toReceive: { amount: 0, customers: 0 }, toPay: { amount: 0, allBranches: true }, stockValue: { amount: 0 },
        });
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 5, 100);
        await saleAt(ctx, cash(ctx.branch, [line(item._id, 2, 90)]));
        assert.equal((await summaryOf(ctx.api)).today.grossProfit, -20);
    });

    test("another shop's money never mixes in", async () => {
        await shop();
        const ctx = await seedOrg();
        assert.equal((await balancesOf(ctx.api)).toReceive.amount, 0);
    });
});

describe("who sees what", () => {
    test("a default cashier: money to receive only, no cost or profit key, and nothing else is read", async () => {
        const { ctx, B1 } = await shop();
        const cashier = await staffUser(ctx, "cashier", B1._id);
        assert.deepEqual(costKeys(await summaryOf(cashier.api)), []);
        let data;
        const reads = await readsOf(async () => { data = await balancesOf(cashier.api); });
        assert.deepEqual(Object.keys(data), ["branchId", "toReceive"]);
        assert.deepEqual(costKeys(data), []);
        const collections = reads.map((r) => r.coll);
        assert.ok(collections.includes(collection("Customer")));
        for (const model of ["Stock", "StockBatch", "Item", "Supplier"]) assert.equal(collections.includes(collection(model)), false, model);
        // The daily sales are read without their cost
        const salesReads = (await readsOf(() => summaryOf(cashier.api))).filter((r) => r.coll === collection("Sale"));
        assert.ok(salesReads.length > 0 && salesReads.every((r) => !r.args.includes("costPriceAtSale")));
    });

    test("the right to profit, to stock value and to low stock each count on their own", async () => {
        const { ctx, B1 } = await shop();
        const parts = async (person) => {
            const [summary, data] = [await summaryOf(person.api), await balancesOf(person.api)];
            assert.equal("grossProfit" in summary.today, "grossProfit" in summary.yesterday);
            return { profit: "grossProfit" in summary.today, parts: Object.keys(data).slice(1) };
        };
        const ALL = ["toReceive", "toPay", "stockValue"];
        const manager = await staffUser(ctx, "manager", B1._id);
        assert.deepEqual(await parts(manager), { profit: true, parts: ALL });
        await grant(ctx, manager, { reports: { profitLoss: false } }); // still adds purchases, so knows the cost
        assert.deepEqual(await parts(manager), { profit: false, parts: ALL });
        await grant(ctx, manager, { reports: { profitLoss: false }, stock: { addPurchase: false } });
        assert.deepEqual(await parts(manager), { profit: false, parts: ["toReceive", "toPay"] });
        await grant(ctx, manager, { reports: { lowStock: false }, suppliers: { view: false }, payments: { viewLedger: false } });
        assert.deepEqual(await parts(manager), { profit: true, parts: [] });

        // The stock report opens with lowStock, its value needs a cost right too
        const cashier = await staffUser(ctx, "cashier", B1._id);
        await grant(ctx, cashier, { reports: { lowStock: true } });
        assert.deepEqual(await parts(cashier), { profit: false, parts: ["toReceive"] });
        await grant(ctx, cashier, { reports: { lowStock: true, profitLoss: true } });
        assert.deepEqual(await parts(cashier), { profit: true, parts: ["toReceive", "stockValue"] });
        await grant(ctx, cashier, { reports: { dashboard: false } });
        assert.equal((await cashier.api.get("/reports/home-balances")).status, 403);
    });

    test("staff get their own branch, whatever they ask for", async () => {
        const { ctx, B1, B2 } = await shop();
        const manager = await staffUser(ctx, "manager", B2._id);
        assert.deepEqual(await balancesOf(manager.api, `?branchId=${id(B1)}`), await balancesOf(ctx.api, `?branchId=${id(B2)}`));
        const [mine, owners] = [await summaryOf(manager.api, `?branchId=${id(B1)}`), await summaryOf(ctx.api, `?branchId=${id(B2)}`)];
        assert.equal(mine.today.grossProfit, owners.today.grossProfit);
    });

    test("a feature that is off takes its part away, for the owner too", async () => {
        const { ctx } = await shop();
        for (const [feature, part] of [["udhaar", "toReceive"], ["suppliers", "toPay"], ["reports", "stockValue"]]) {
            await turnOff(ctx, feature);
            const data = await balancesOf(ctx.api);
            assert.deepEqual(["toReceive", "toPay", "stockValue"].filter((k) => !(k in data)), [part], feature);
            assert.equal("grossProfit" in (await summaryOf(ctx.api)).today, true);
        }
        await turnOff(ctx, "profitReports");
        assert.equal(keysOf(await summaryOf(ctx.api)).includes("grossProfit"), false);
        assert.equal("stockValue" in await balancesOf(ctx.api), true);
    });

    test("a bad branch, or one of another shop, is refused", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        for (const bad of ["nonsense", id(other.branch)]) assert.equal((await ctx.api.get(`/reports/home-balances?branchId=${bad}`)).status, 400);
    });
});
