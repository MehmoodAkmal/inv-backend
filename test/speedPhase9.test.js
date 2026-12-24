// Phase 9: faster Home and long sales. The answers must be the same as before:
//  - low stock (count and list) compared with the old pipelines on random data
//  - "all branches" sales list: closed branches, order, paging, pagination fields
//  - movement rows of a 10-line sale, saved with one insert
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, staffUser, cashSale } from "./helpers.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { runInTransaction } from "../src/utils/transaction.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { saveMovements } from "../src/services/inventoryCore.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body; };
const plain = (v) => JSON.parse(JSON.stringify(v));

/** The commands sent to MongoDB while `fn` runs. */
async function commandsOf(fn) {
    const seen = [];
    const listen = (e) => { if (e.command[e.commandName] && typeof e.command[e.commandName] === "string") seen.push(e.command); };
    const debug = mongoose.get("debug");
    mongoose.set("debug", (coll, method, ...args) => listen({ commandName: method, command: { [method]: coll, args } }));
    try { await fn(); } finally { mongoose.set("debug", debug ?? false); }
    return seen;
}

// The pipelines from before Phase 9, word for word.
const oldLow = (match) => [
    { $match: match },
    { $lookup: { from: "items", localField: "itemId", foreignField: "_id", as: "item" } },
    { $unwind: "$item" },
    { $match: { "item.isActive": true, $expr: { $lte: ["$quantity", "$item.reorderLevel"] } } },
];
const oldCount = async (match) => (await M("Stock").aggregate([...oldLow(match), { $count: "total" }]))[0]?.total ?? 0;
const oldList = (match) => M("Stock").aggregate([
    ...oldLow(match),
    { $lookup: { from: "branches", localField: "branchId", foreignField: "_id", as: "branch" } },
    { $unwind: { path: "$branch", preserveNullAndEmptyArrays: true } },
    { $project: {
        _id: 0, itemId: "$item._id", itemName: "$item.name", sku: "$item.sku", unit: "$item.unit",
        branchId: 1, branchName: "$branch.name", currentQuantity: "$quantity", reorderLevel: "$item.reorderLevel",
    } },
    { $sort: { currentQuantity: 1 } },
]);

/** Small repeatable random numbers, so a failure can be run again. */
function randomFrom(seed) {
    let s = seed;
    return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
}

async function assertSameLowStock(ctx, branches, label) {
    for (const branch of [null, ...branches]) {
        const match = { organizationId: ctx.org._id, ...(branch ? { branchId: branch._id } : {}) };
        const q = branch ? `?branchId=${branch._id}` : "";
        const list = ok(await ctx.api.get(`/reports/low-stock${q}`)).data;
        const want = plain(await oldList(match));
        assert.deepEqual(list, want, `${label}: list ${branch?.name ?? "all"}`); // rows, fields and order, ties too
        const summary = ok(await ctx.api.get(`/reports/dashboard-summary${q}`)).data;
        assert.equal(summary.lowStockItemCount, await oldCount(match), `${label}: count`);
        assert.equal(summary.lowStockItemCount, list.length);
    }
}

describe("low stock: same answer as the old pipelines", () => {
    for (const seed of [1, 22, 333, 4444]) {
        test(`random shop ${seed}`, async () => {
            const rnd = randomFrom(seed);
            const ctx = await seedOrg();
            const other = await seedOrg(); // another shop's high level and low stock must not matter
            const b2 = await addBranch(ctx, "Second");
            const closed = await M("Branch").create({ organizationId: ctx.org._id, name: "Closed", isActive: false });
            const levels = [0, 0, 0, 2.5, 5, 12.125, 40];
            const quantities = [0, 0, 0.001, 2.5, 2.501, 5, 12.125, 12.126, 39, 41, 500];
            const pick = (list) => list[Math.floor(rnd() * list.length)];
            const itemDoc = (org, category, i) => ({
                _id: new mongoose.Types.ObjectId(), organizationId: org._id, categoryId: category._id, name: `P${i}`,
                unit: "kg", costPrice: 1, sellingPrice: 2, reorderLevel: pick(levels), isActive: rnd() > 0.2,
            });
            const items = Array.from({ length: 120 }, (_, i) => itemDoc(ctx.org, ctx.category, i));
            items.push({ ...itemDoc(ctx.org, ctx.category, "off"), reorderLevel: 9000, isActive: false });
            const foreign = { ...itemDoc(other.org, other.category, "x"), reorderLevel: 9999, isActive: true };
            await M("Item").insertMany([...items, foreign]);
            // An old product saved before reorder levels existed.
            await M("Item").collection.updateOne({ _id: items[0]._id }, { $unset: { reorderLevel: "" }, $set: { isActive: true } });
            const rows = [];
            for (const b of [ctx.branch, b2, closed]) {
                for (const it of items) if (rnd() > 0.15) rows.push({ organizationId: ctx.org._id, branchId: b._id, itemId: it._id, quantity: pick(quantities) });
            }
            // A stock row whose product no longer exists.
            rows.push({ organizationId: ctx.org._id, branchId: b2._id, itemId: new mongoose.Types.ObjectId(), quantity: 0 });
            rows.sort(() => rnd() - 0.5);
            await M("Stock").insertMany([...rows, { organizationId: other.org._id, branchId: other.branch._id, itemId: foreign._id, quantity: 0 }]);

            const all = await oldList({ organizationId: ctx.org._id });
            assert.ok(all.length > 20 && all.some((r) => r.reorderLevel === 0) && all.some((r) => r.branchName === "Closed"));
            await assertSameLowStock(ctx, [ctx.branch, b2, closed], `seed ${seed}`);

            // Staff get their own branch only.
            const manager = await staffUser(ctx, "manager", b2._id);
            const mine = ok(await manager.api.get(`/reports/low-stock?branchId=${ctx.branch._id}`)).data;
            assert.deepEqual(mine, plain(await oldList({ organizationId: ctx.org._id, branchId: b2._id })));
        });
    }

    test("no products, no stock rows, every level 0, every product switched off", async () => {
        const ctx = await seedOrg();
        await assertSameLowStock(ctx, [ctx.branch], "empty shop");
        const a = await createItem(ctx);
        await assertSameLowStock(ctx, [ctx.branch], "no stock row");
        await stockIn(ctx, a._id, 2, 100);
        const b = await createItem(ctx, { unit: "kg" });
        await stockIn(ctx, b._id, 0.5, 100);
        await assertSameLowStock(ctx, [ctx.branch], "level 0, in stock");
        ok(await ctx.api.post("/sales", cashSale(ctx, a._id, 2)), 201);
        await assertSameLowStock(ctx, [ctx.branch], "level 0, sold out");
        assert.equal(ok(await ctx.api.get("/reports/low-stock")).data.length, 1);
        await M("Item").updateMany({ organizationId: ctx.org._id }, { isActive: false });
        await assertSameLowStock(ctx, [ctx.branch], "all off");
        assert.deepEqual(ok(await ctx.api.get("/reports/low-stock")).data, []);
    });
});

describe("GET /sales for all branches", () => {
    async function shop() {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const closed = await addBranch(ctx, "Closing soon");
        const item = new mongoose.Types.ObjectId();
        const start = Date.now() - 60 * 60000;
        const branches = [ctx.branch, b2, closed];
        const sales = Array.from({ length: 25 }, (_, i) => ({
            organizationId: ctx.org._id, branchId: branches[i % 3]._id, paymentType: "cash",
            items: [{ itemId: item, itemName: "X", quantity: 1, sellingPrice: i + 1, costPriceAtSale: 1, lineTotal: i + 1 }],
            subtotal: i + 1, totalAmount: i + 1, amountPaid: i + 1, balanceDue: 0, createdBy: ctx.admin._id,
            createdAt: new Date(start + i * 60000),
        }));
        await M("Sale").insertMany(sales);
        await M("Branch").updateOne({ _id: closed._id }, { isActive: false });
        return { ctx, b2, closed };
    }
    const amounts = (body) => body.data.map((s) => s.totalAmount);
    const down = (from, n) => Array.from({ length: n }, (_, i) => from - i);

    test("closed branches stay in the list, newest first, with exact pages", async () => {
        const { ctx, closed } = await shop();
        const page1 = ok(await ctx.api.get("/sales?page=1&limit=10"));
        assert.deepEqual(amounts(page1), down(25, 10));
        assert.ok(page1.data.some((s) => s.branchId === String(closed._id)));
        assert.deepEqual(page1.pagination, { total: 25, page: 1, limit: 10, totalPages: 3 });
        const page3 = ok(await ctx.api.get("/sales?page=3&limit=10"));
        assert.deepEqual(amounts(page3), down(5, 5));
        assert.deepEqual(page3.pagination, { total: 25, page: 3, limit: 10, totalPages: 3 });
        assert.equal(ok(await ctx.api.get(`/sales?page=1&branchId=${closed._id}`)).pagination.total, 8);
    });

    test("the latest few: same rows and fields, sales are not counted", async () => {
        const { ctx, b2 } = await shop();
        let body;
        const commands = await commandsOf(async () => { body = ok(await ctx.api.get("/sales?limit=6")); });
        assert.deepEqual(amounts(body), down(25, 6));
        assert.deepEqual(body.pagination, { total: 7, page: 1, limit: 6, totalPages: 2, hasMore: true });
        assert.ok(commands.some((c) => c.find === "sales"), "the listener works");
        assert.equal(commands.some((c) => c.countDocuments === "sales"), false);

        const all = ok(await ctx.api.get("/sales?limit=100"));
        assert.deepEqual(all.pagination, { total: 25, page: 1, limit: 100, totalPages: 1, hasMore: false });
        const one = ok(await ctx.api.get(`/sales?limit=5&branchId=${b2._id}`));
        assert.equal(one.data.length, 5);
        assert.ok(one.data.every((s) => s.branchId === String(b2._id)));

        const manager = await staffUser(ctx, "manager", b2._id);
        const mine = ok(await manager.api.get("/sales?limit=100"));
        assert.equal(mine.pagination.total, 8);
        assert.ok(mine.data.every((s) => s.branchId === String(b2._id)));
    });

    test("a filter keeps the exact total, also without a page", async () => {
        const { ctx } = await shop();
        const from = new Date(Date.now() - 24 * 3600000).toISOString();
        for (const q of [`startDate=${encodeURIComponent(from)}`, "paymentType=cash"]) {
            const body = ok(await ctx.api.get(`/sales?limit=5&${q}`));
            assert.deepEqual(body.pagination, { total: 25, page: 1, limit: 5, totalPages: 5 }, q);
        }
        const none = await seedOrg();
        const customer = await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Ali" });
        await M("Sale").updateMany({ organizationId: ctx.org._id, totalAmount: { $lte: 7 } }, { customerId: customer._id });
        const his = ok(await ctx.api.get(`/sales?limit=5&customerId=${customer._id}`));
        assert.deepEqual(amounts(his), [7, 6, 5, 4, 3]);
        assert.equal(his.pagination.total, 7);
        assert.deepEqual(ok(await none.api.get("/sales")).pagination, { total: 0, page: 1, limit: 20, totalPages: 0, hasMore: false });
    });

    test("the latest few come from the index without a sort", async () => {
        const { ctx } = await shop();
        const ids = await M("Branch").find({ organizationId: ctx.org._id }).distinct("_id");
        const plan = await M("Sale").find({ organizationId: ctx.org._id, branchId: { $in: ids } }).sort({ createdAt: -1 }).limit(7).explain("executionStats");
        const text = JSON.stringify(plan.queryPlanner.winningPlan);
        assert.match(text, /SORT_MERGE/);
        assert.doesNotMatch(text, /"stage":"SORT"/);
        assert.ok(plan.executionStats.totalDocsExamined <= 7 + ids.length);
    });
});

describe("setup status", () => {
    test("items and sales are 1 or 0, stock is checked per open branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const items = [await createItem(ctx), await createItem(ctx), await createItem(ctx)];
        await stockIn(ctx, items[0]._id, 5, 100);
        await M("Stock").create({ organizationId: ctx.org._id, branchId: b2._id, itemId: items[1]._id, quantity: 0 });
        ok(await ctx.api.post("/sales", cashSale(ctx, items[0]._id, 1)), 201);
        ok(await ctx.api.post("/sales", cashSale(ctx, items[0]._id, 1)), 201);
        const { counts, steps } = ok(await ctx.api.get("/account/setup-status")).data;
        assert.deepEqual(counts, { branches: 2, categories: 1, items: 1, branchesWithStock: 1, staff: 0, sales: 1 });
        const done = Object.fromEntries(steps.map((s) => [s.key, s.done]));
        assert.deepEqual([done.products, done.openingStock, done.firstSale], [true, false, true]);
    });
});

describe("month close status: first sale month", () => {
    const status = async (ctx) => ok(await ctx.api.get("/reports/month-close/status")).data;
    const saleAt = (ctx, branch, day) => M("Sale").create({
        organizationId: ctx.org._id, branchId: branch._id, paymentType: "cash",
        items: [{ itemId: new mongoose.Types.ObjectId(), itemName: "X", quantity: 1, sellingPrice: 10, costPriceAtSale: 5, lineTotal: 10 }],
        subtotal: 10, totalAmount: 10, amountPaid: 10, balanceDue: 0, createdBy: ctx.admin._id, createdAt: new Date(day),
    });

    test("no sales", async () => {
        const ctx = await seedOrg();
        const s = await status(ctx);
        assert.deepEqual([s.firstSaleMonth, s.nextToClose, s.lastClosed], [null, null, null]);
        const res = await ctx.api.post("/reports/month-close", { year: 2026, month: 5 });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /no sales yet/);
    });

    test("only sales are in a closed branch; the month can be closed", async () => {
        const ctx = await seedOrg();
        const closed = await addBranch(ctx, "Closed");
        await saleAt(ctx, closed, "2026-06-10T07:00:00Z");
        await saleAt(ctx, closed, "2026-04-30T20:00:00Z"); // 1 May in Karachi
        await M("Branch").updateOne({ _id: closed._id }, { isActive: false });
        const s = await status(ctx);
        assert.equal(s.firstSaleMonth, "2026-05");
        assert.deepEqual([s.nextToClose.key, s.nextToClose.canClose, s.nextToClose.reason], ["2026-05", true, null]);
        assert.match((await ctx.api.post("/reports/month-close", { year: 2026, month: 6 })).body.message, /Close May 2026 first/);
        ok(await ctx.api.post("/reports/month-close", { year: 2026, month: 5 }), 201);
        const after = await status(ctx);
        assert.deepEqual([after.firstSaleMonth, after.lastClosed.key, after.nextToClose.key], ["2026-05", "2026-05", "2026-06"]);
    });

    test("the earliest of several branches, asked once, without a sort", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        await saleAt(ctx, ctx.branch, "2026-07-02T07:00:00Z");
        await saleAt(ctx, b2, "2026-03-02T07:00:00Z");
        await saleAt(ctx, ctx.branch, "2026-05-02T07:00:00Z");
        let s;
        const commands = await commandsOf(async () => { s = await status(ctx); });
        assert.equal(s.firstSaleMonth, "2026-03");
        assert.equal(commands.filter((c) => c.findOne === "sales").length, 1);
        const plan = await M("Sale").findOne({ organizationId: ctx.org._id, branchId: { $in: [ctx.branch._id, b2._id] } }).sort({ createdAt: 1 }).explain("queryPlanner");
        assert.doesNotMatch(JSON.stringify(plan.queryPlanner.winningPlan), /"stage":"SORT"/);
    });
});

test("CORS: the preflight answer is remembered for 10 minutes", async () => {
    const res = await request(app).options("/api/v1/sales")
        .set("Origin", "http://localhost:5173")
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "authorization,idempotency-key");
    assert.equal(res.status, 204);
    assert.equal(res.headers["access-control-max-age"], "600");
});

describe("movement rows of one document", () => {
    const begin = async (ctx) => {
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3600000),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 5000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 5000 },
            ],
        });
        ok(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 1000 }), 201);
    };
    const history = (saleId) => M("StockMovement").find({ refId: saleId }).sort({ _id: 1 }).lean();

    test("a 10-line sale: one insert, same rows in line order, books agree", async () => {
        const ctx = await seedOrg();
        await begin(ctx);
        const items = [];
        for (let i = 0; i < 9; i++) {
            const it = await createItem(ctx, { unit: i % 2 ? "kg" : "piece" });
            await stockIn(ctx, it._id, 10, 100);
            items.push(it);
        }
        // The first product is sold on two lines.
        const lines = [...items, items[0]].map((it, i) => ({ itemId: it._id, quantity: it.unit === "kg" ? 1.5 : 2, sellingPrice: 150 + i }));
        const amountPaid = lines.reduce((s, l) => s + l.quantity * l.sellingPrice, 0);
        const body = { branchId: String(ctx.branch._id), paymentType: "cash", items: lines, amountPaid, note: " ten lines " };
        let sale;
        const commands = await commandsOf(async () => { sale = ok(await ctx.api.post("/sales", body), 201).data; });
        assert.deepEqual(commands.filter((c) => Object.values(c).includes("stockmovements")).map((c) => Object.keys(c)[0]), ["insertMany"]);

        const rows = await history(sale._id);
        assert.equal(rows.length, 10);
        const left = new Map(items.map((it) => [String(it._id), 10]));
        rows.forEach((r, i) => {
            const was = left.get(String(lines[i].itemId));
            left.set(String(lines[i].itemId), was - lines[i].quantity);
            const { _id, createdAt, updatedAt, ...rest } = r;
            assert.deepEqual(plain(rest), {
                organizationId: String(ctx.org._id), branchId: String(ctx.branch._id), itemId: lines[i].itemId,
                type: "sale", quantity: lines[i].quantity, previousQuantity: was, newQuantity: was - lines[i].quantity,
                refId: sale._id, batchId: null, costPrice: null, supplierId: null, note: "ten lines",
                createdBy: String(ctx.admin._id), __v: 0,
            });
            assert.ok(_id && createdAt instanceof Date);
            assert.equal(+updatedAt, +createdAt);
            if (i) assert.ok(createdAt > rows[i - 1].createdAt, "line order also by time");
        });

        // The product's history shows the second line on top, as before.
        const drawer = ok(await ctx.api.get(`/stock/movements?itemId=${items[0]._id}&branchId=${ctx.branch._id}`)).data;
        assert.deepEqual(drawer.map((m) => m.newQuantity), [6, 8, 10]);
        await assertLedgerInvariants(ctx.org._id, { branchIds: [ctx.branch._id] });
    });

    test("an offline sale keeps its own time on every row", async () => {
        const ctx = await seedOrg();
        const items = [await createItem(ctx), await createItem(ctx)];
        for (const it of items) await stockIn(ctx, it._id, 5, 100);
        const soldAt = new Date(Date.now() - 3600000).toISOString();
        const body = {
            branchId: String(ctx.branch._id), paymentType: "cash", offline: true, soldAt, amountPaid: 300,
            items: items.map((it) => ({ itemId: it._id, quantity: 1, sellingPrice: 150 })),
        };
        const sale = ok(await ctx.api.post("/sales", body, { "Idempotency-Key": "p9-offline" }), 201).data;
        const rows = await history(sale._id);
        assert.deepEqual(rows.map((r) => String(r.itemId)), items.map((it) => it._id));
        const { createdAt } = await M("Sale").findById(sale._id).lean();
        for (const r of rows) assert.equal(+r.createdAt, +createdAt);
    });

    test("a refused line leaves nothing behind; a bad row stops the whole insert", async () => {
        const ctx = await seedOrg();
        const items = [await createItem(ctx), await createItem(ctx)];
        await stockIn(ctx, items[0]._id, 5, 100);
        const refused = await ctx.api.post("/sales", {
            branchId: String(ctx.branch._id), paymentType: "cash", amountPaid: 300,
            items: items.map((it) => ({ itemId: it._id, quantity: 1, sellingPrice: 150 })),
        });
        assert.equal(refused.status, 400);
        const scope = { organizationId: ctx.org._id, type: "sale" };
        assert.equal(await M("StockMovement").countDocuments(scope), 0);

        const row = {
            organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: items[0]._id, type: "sale",
            quantity: 1, previousQuantity: 5, newQuantity: 4, createdBy: ctx.admin._id,
        };
        for (const bad of [{ ...row, type: "gift" }, { ...row, itemId: undefined }, { ...row, quantity: undefined }]) {
            await assert.rejects(runInTransaction((s) => saveMovements([row, bad], s)), { name: "ValidationError" });
        }
        assert.equal(await M("StockMovement").countDocuments(scope), 0);
        await assert.rejects(M("StockMovement").updateMany(scope, { quantity: 2 }), /immutable/);
        await assert.rejects(M("StockMovement").deleteMany(scope), /immutable/);
    });

    test("returns and transfers save their rows in line order too", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        await begin(ctx);
        const items = [await createItem(ctx), await createItem(ctx), await createItem(ctx)];
        for (const it of items) await stockIn(ctx, it._id, 10, 100);
        const sale = ok(await ctx.api.post("/sales", {
            branchId: String(ctx.branch._id), paymentType: "cash", amountPaid: 900,
            items: items.map((it) => ({ itemId: it._id, quantity: 2, sellingPrice: 150 })),
        }), 201).data;
        const lines = items.map((it) => ({ itemId: it._id, quantity: 1 }));
        ok(await ctx.api.post(`/sales/${sale._id}/returns`, { items: lines }), 201);
        const send = async () => ok(await ctx.api.post("/transfers", {
            fromBranchId: String(ctx.branch._id), toBranchId: String(b2._id), items: lines,
        }), 201).data._id;
        ok(await ctx.api.post(`/transfers/${await send()}/receive`, {}));
        ok(await ctx.api.post(`/transfers/${await send()}/cancel`, {}));
        const rows = await M("StockMovement").find({ organizationId: ctx.org._id, type: { $ne: "purchase" } }).sort({ _id: 1 }).lean();
        const types = ["sale", "sale_return", "transfer_out", "transfer_in", "transfer_out", "transfer_in"];
        assert.deepEqual(rows.map((r) => r.type), types.flatMap((t) => [t, t, t]));
        rows.forEach((r, i) => assert.equal(String(r.itemId), items[i % 3]._id));
        await assertLedgerInvariants(ctx.org._id, { branchIds: [ctx.branch._id, b2._id] });
    });
});
