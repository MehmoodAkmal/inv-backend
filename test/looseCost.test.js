// Loose sale, release 1 (plans/loose-sale.md sections 4, 6 and 9): the cost of
// goods sold is what the stock lot loses, to the paisa. The parts of a lot add
// up to its bill, and sales, reports, books and stock lots agree.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { allocationValue, saleDraft } from "../src/services/ledger/rules.js";
import { lineAmount, roundQty } from "../src/utils/quantity.js";
import { round2 } from "../src/utils/transaction.js";
import Item from "../src/Schemas/item.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Sale from "../src/Schemas/sale.js";
import SaleReturn from "../src/Schemas/saleReturn.js";
import StockAdjustment from "../src/Schemas/stockAdjustment.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import StockTransfer from "../src/Schemas/stockTransfer.js";
import Supplier from "../src/Schemas/supplier.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const BAG = 7000 / 48; // Rs 7,000 for a 48 kg bag
const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `loose-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const sum = (rows, fn) => round2(rows.reduce((s, r) => s + fn(r), 0));
const paisa = (v) => Math.round(v * 100);

/** The books started 3 days ago, so the period checks really look at today. */
async function shop() {
    const ctx = await seedOrg();
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3 * 86400 * 1000),
        openingLines: [
            { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });
    const supplier = ok(await ctx.api.post("/suppliers", { name: "Mill" }), 201);
    const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", costPrice: BAG, sellingPrice: 160 });
    return { ctx, supplier, sugar };
}
const bill = async ({ ctx, supplier }, item, quantity, costPrice = BAG) => ok(await ctx.api.post("/purchases", {
    branchId: id(ctx.branch), supplierId: id(supplier), lines: [{ itemId: id(item), quantity, costPrice }],
}, key()), 201);

/** One sale with a line per quantity. */
const body = (ctx, item, quantities, extra = {}, price = 160) => ({
    branchId: id(ctx.branch), paymentType: "cash",
    items: quantities.map((quantity) => ({ itemId: id(item), quantity, sellingPrice: price })),
    amountPaid: round2(quantities.reduce((s, q) => s + lineAmount(q, price), 0)), ...extra,
});
const sell = async (ctx, item, quantities, extra, headers = key()) => {
    const made = ok(await ctx.api.post("/sales", body(ctx, item, [].concat(quantities), extra), headers), 201);
    return Sale.findById(made._id).lean();
};
const lineCost = (l) => round2(l.quantity * l.costPriceAtSale);
const costOf = (sale) => sum(sale.items, lineCost);
const giveBack = async (ctx, sale, item, quantity) => ok(
    await ctx.api.post(`/sales/${id(sale)}/returns`, { items: [{ itemId: id(item), quantity }] }), 201);

/** Every line's cost is the value its lots lost: books, reports and lots read the same number. */
function assertExact(sale) {
    for (const l of sale.items) {
        for (const a of l.batchAllocations) assert.equal(a.value, round2(a.value), "clean 2 decimals");
        if (!l.shortQuantity) assert.equal(lineCost(l), sum(l.batchAllocations, (a) => a.value));
    }
}
const lotsValue = async (ctx, branch = ctx.branch) => (await StockBatch.find({ organizationId: ctx.org._id, branchId: branch._id }).lean())
    .reduce((s, b) => s + b.remainingQuantity * b.costPrice, 0);
const booksOf = async (ctx, account, branch = ctx.branch) => (await ledgerState(ctx.org._id)).net(account, branch?._id ?? null) / 100;
/** Books minus stock lots, in paisa. */
const drift = async (ctx, branch) => (await booksOf(ctx, "inventory", branch) - await lotsValue(ctx, branch)) * 100;
const assertDrift = async (ctx, max, branch) => {
    const d = await drift(ctx, branch);
    assert.ok(Math.abs(d) <= max + 1e-6, `books and lots differ by ${d} paisa, at most ${max} expected`);
};

/** books, period and sources all pass, and none was skipped. */
async function assertChecks(ctx) {
    await assertLedgerInvariants(ctx.org._id, { toleranceRs: 0.1 });
    for (const section of ["books", "period", "sources"]) {
        const { checks } = await runChecksSection({ organizationId: ctx.org._id, section });
        assert.ok(checks.length > 0, section);
        assert.deepEqual(checks.filter((c) => c.status !== "ok").map((c) => `${c.key} ${c.status}: ${c.problems?.join("; ")}`), [], section);
    }
}

/** Posted from memory = reposted from the saved documents, line for line. */
async function assertReposts(ctx) {
    const lines = async () => Object.fromEntries((await JournalEntry.find({ organizationId: ctx.org._id, sourceType: { $ne: "opening" } }).lean())
        .map((e) => [e.postingKey, e.lines.map((l) => `${l.accountId}|${l.branchId}|${l.debit}|${l.credit}`).sort()]));
    const first = await lines();
    assert.ok(Object.keys(first).length > 0);
    await JournalEntry.collection.deleteMany({ organizationId: ctx.org._id, sourceType: { $ne: "opening" } });
    const out = await repostMissing({ organizationId: ctx.org._id });
    assert.deepEqual([out.ruleErrors, out.drift], [[], []]);
    assert.deepEqual(await lines(), first);
}

describe("a bag of 48 kg at Rs 7,000", () => {
    test("5 bags on a bill, then 17 kg sold: 35,000 and 2,479.17 everywhere", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 240);
        assert.equal((await Supplier.findById(s.supplier._id).lean()).currentBalance, 35000);
        assert.equal(await booksOf(ctx, "inventory"), 35000);
        assert.equal(round2(await lotsValue(ctx)), 35000);

        const sale = await sell(ctx, sugar, 17);
        assertExact(sale);
        assert.equal(costOf(sale), 2479.17);
        assert.equal(sale.items[0].batchAllocations[0].value, 2479.17);
        assert.equal(await booksOf(ctx, "cogs"), 2479.17);
        assert.equal(await booksOf(ctx, "inventory"), 32520.83);
        assert.equal(await booksOf(ctx, "stock_differences"), 0);
        const report = ok(await ctx.api.get("/reports/period/product-sales"));
        assert.equal(report.products.find((p) => p.itemId === id(sugar)).costOfGoods, 2479.17);
        await assertDrift(ctx, 0.5);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("240 kg sold in 250 g portions until empty: the cost is exactly 35,000 and Checks pass", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 240);
        let cost = 0;
        // 960 portions: single sales first, then twenty lines at a time.
        for (let i = 0; i < 160; i += 1) {
            const sale = await sell(ctx, sugar, 0.25);
            assertExact(sale);
            cost += paisa(costOf(sale));
        }
        for (let i = 0; i < 40; i += 1) {
            const sale = await sell(ctx, sugar, Array(20).fill(0.25));
            assertExact(sale);
            cost += paisa(costOf(sale));
        }
        assert.equal(cost, 3500000);
        assert.equal(await lotsValue(ctx), 0);
        assert.deepEqual([
            await booksOf(ctx, "inventory"), await booksOf(ctx, "cogs"), await booksOf(ctx, "stock_differences"),
        ], [0, 35000, 0]);
        await assertChecks(ctx);
    });

    test("other costs per kg end at zero too, at any weight", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 48);
        await sell(ctx, sugar, 48);
        for (const [cost, kg, portion] of [[145.83, 10, 0.25], [19.99, 2.5, 0.125], [1000 / 24, 3, 0.1], [0.015, 1, 0.1]]) {
            const item = await createItem(ctx, { unit: "kg", costPrice: cost, sellingPrice: 160 });
            await stockIn(ctx, item._id, kg, cost);
            const sale = await sell(ctx, item, Array(Math.round(kg / portion)).fill(portion));
            assertExact(sale);
            assert.equal(costOf(sale), lineAmount(kg, cost), `${kg} kg at ${cost}`);
        }
        assert.deepEqual([await booksOf(ctx, "inventory"), await lotsValue(ctx)], [0, 0]);
        await assertChecks(ctx);
    });
});

describe("one sale from two lots, and more than there is", () => {
    test("two lots: each gives its own value, the line has the sum", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 1.3);
        await bill(s, sugar, 48, 7123 / 48);
        await sell(ctx, sugar, 0.25);
        const sale = await sell(ctx, sugar, 2);
        assertExact(sale);
        const [l] = sale.items;
        assert.deepEqual(l.batchAllocations.map((a) => a.quantity), [1.05, 0.95]);
        // The rest of the first lot, then the difference of the second one.
        const values = [round2(BAG * 1.05), round2(7123 - round2((7123 / 48) * 47.05))];
        assert.deepEqual(l.batchAllocations.map((a) => a.value), values);
        assert.equal(lineCost(l), round2(values[0] + values[1]));
        await sell(ctx, sugar, 47.05);
        assert.equal(await booksOf(ctx, "inventory"), 0);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("offline short stock: accepted as before; the short part costs quantity x cost and goes to stock differences", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 1.1);
        const headers = key();
        const sale = await sell(ctx, sugar, 1.45, { offline: true }, headers);
        const [l] = sale.items;
        assert.deepEqual([l.shortQuantity, sale.reviewReasons], [0.35, ["short_stock"]]);
        const [took, short] = [round2(1.1 * BAG), round2(0.35 * BAG)];
        assert.deepEqual(l.batchAllocations.map((a) => a.value), [took]);
        assert.equal(lineCost(l), round2(took + short));
        assert.equal(await booksOf(ctx, "cogs"), round2(took + short));
        assert.deepEqual([await booksOf(ctx, "inventory"), await booksOf(ctx, "stock_differences")], [0, -short]);

        const again = await ctx.api.post("/sales", body(ctx, sugar, [1.45], { offline: true }), headers);
        assert.equal(ok(again)._id, id(sale));
        assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 1);

        const none = await sell(ctx, sugar, 0.25, { offline: true });
        assert.deepEqual([none.items[0].batchAllocations.length, lineCost(none.items[0])], [0, round2(0.25 * BAG)]);
        await giveBack(ctx, none, sugar, 0.25);
        await assertDrift(ctx, 0.5);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });
});

describe("goods that come back, move or are corrected", () => {
    test("returns in parts: at most half a paisa each, and gone when the goods are sold again", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 48);
        const sale = await sell(ctx, sugar, 17);
        for (const [i, kg] of [0.25, 0.25, 3.333, 13.167].entries()) {
            const r = await giveBack(ctx, sale, sugar, kg);
            assert.equal(r.totalCost, round2(kg * BAG));
            const [lot] = await StockBatch.find({ organizationId: ctx.org._id }).sort({ _id: -1 }).limit(1).lean();
            assert.deepEqual([lot.costPrice, lot.remainingQuantity], [BAG, kg], "the full cost, not rounded");
            await assertDrift(ctx, 0.5 * (i + 2));
        }
        const back = sum(await SaleReturn.find({ organizationId: ctx.org._id }).lean(), (r) => r.totalCost);
        assert.ok(Math.abs(back - costOf(sale)) <= 0.0201, `sold for ${costOf(sale)}, back for ${back}`);
        const report = ok(await ctx.api.get("/reports/period/product-sales"));
        assert.equal(report.products.find((p) => p.itemId === id(sugar)).costOfGoods, round2(costOf(sale) - back));
        await assertChecks(ctx);

        await sell(ctx, sugar, [20, 28]);
        assert.deepEqual([await booksOf(ctx, "inventory"), await lotsValue(ctx)], [0, 0]);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("transfer sent, received short, sent back: no paisa is lost on the way", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const to = await addBranch(ctx, "Gulshan");
        await bill(s, sugar, 240);
        await sell(ctx, sugar, 0.25);
        const send = async (quantity) => ok(await ctx.api.post("/transfers", {
            fromBranchId: id(ctx.branch), toBranchId: id(to), items: [{ itemId: id(sugar), quantity }],
        }), 201);

        const first = await send(17.25);
        const raw = await StockTransfer.findById(first._id).lean();
        assert.equal(raw.items[0].batchAllocations[0].value, raw.totalValue);
        assert.equal(await booksOf(ctx, "stock_differences"), 0);
        ok(await ctx.api.post(`/transfers/${first._id}/receive`, { items: [{ itemId: id(sugar), receivedQuantity: 17 }] }));
        const got = await StockTransfer.findById(first._id).lean();
        assert.equal(await booksOf(ctx, "inventory", to), 2479.17);
        assert.equal(got.totalShortfallValue, round2(raw.totalValue - 2479.17));
        assert.equal(await booksOf(ctx, "stock_differences"), got.totalShortfallValue, "only the missing goods");

        const second = await send(48);
        ok(await ctx.api.post(`/transfers/${second._id}/cancel`, { reason: "wrong" }));
        assert.equal(await booksOf(ctx, "stock_in_transit"), 0);
        await assertDrift(ctx, 1);
        await assertChecks(ctx);
        await assertReposts(ctx);

        // Everything is sold: both branches end at exactly zero.
        await sell(ctx, sugar, 222.5);
        await sell(ctx, sugar, 17, { branchId: id(to) });
        assert.deepEqual([await booksOf(ctx, "inventory"), await booksOf(ctx, "inventory", to)], [0, 0]);
        assert.equal(await booksOf(ctx, "stock_differences"), got.totalShortfallValue);
        await assertChecks(ctx);
    });

    test("192 small transfers of one bag do not add up to a difference", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const to = await addBranch(ctx, "Gulshan");
        await bill(s, sugar, 48);
        for (let i = 0; i < 192; i += 1) {
            const { _id } = ok(await ctx.api.post("/transfers", {
                fromBranchId: id(ctx.branch), toBranchId: id(to), items: [{ itemId: id(sugar), quantity: 0.25 }],
            }), 201);
            ok(await ctx.api.post(`/transfers/${_id}/receive`, {}));
        }
        assert.deepEqual([await booksOf(ctx, "inventory"), await booksOf(ctx, "inventory", to)], [0, 7000]);
        assert.equal(await booksOf(ctx, "stock_differences"), 0);
        await sell(ctx, sugar, Array(96).fill(0.5), { branchId: id(to) });
        assert.deepEqual([await booksOf(ctx, "inventory", to), await booksOf(ctx, "cogs", to)], [0, 7000]);
        await assertChecks(ctx);
    });

    test("a transfer sent before lots had a value is received, cancelled and reposted as before", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const to = await addBranch(ctx, "Gulshan");
        await bill(s, sugar, 48);
        const old = [];
        for (let i = 0; i < 2; i += 1) {
            const { _id } = ok(await ctx.api.post("/transfers", {
                fromBranchId: id(ctx.branch), toBranchId: id(to), items: [{ itemId: id(sugar), quantity: 0.25 }],
            }), 201);
            await StockTransfer.collection.updateOne({ _id: new mongoose.Types.ObjectId(_id) }, { $unset: { "items.0.batchAllocations.0.value": "" } });
            await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `trf-send:${_id}` });
            old.push(_id);
        }
        await repostMissing({ organizationId: ctx.org._id });
        ok(await ctx.api.post(`/transfers/${old[0]}/receive`, {}));
        ok(await ctx.api.post(`/transfers/${old[1]}/cancel`, {}));
        assert.equal(await booksOf(ctx, "inventory", to), 36.46, "0.25 x 145.8333, rounded");
        const lots = await StockBatch.find({ organizationId: ctx.org._id, batchNumber: /^TRF-/ }).lean();
        assert.deepEqual(lots.map((l) => ["value" in l, l.costPrice]), [[false, BAG], [false, BAG]]);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("2.5 kg at 19.99: bill, supplier, books, lot, sales and undo all say 49.98", async () => {
        const s = await shop();
        const { ctx } = s;
        const item = await createItem(ctx, { unit: "kg", costPrice: 19.99, sellingPrice: 160 });
        const owed = async () => (await Supplier.findById(s.supplier._id).lean()).currentBalance;
        await bill(s, item, 2.5, 19.99);
        assert.deepEqual([await owed(), await booksOf(ctx, "inventory"), await booksOf(ctx, "ap", null)], [49.98, 49.98, -49.98]);
        assert.equal(ok(await ctx.api.get("/reports/period/stock")).movements.total.purchased.value, 49.98);
        const sale = await sell(ctx, item, Array(10).fill(0.25));
        assert.deepEqual([costOf(sale), await booksOf(ctx, "inventory")], [49.98, 0]);
        const second = await bill(s, item, 2.5, 19.99);
        ok(await ctx.api.post(`/purchases/${second.purchase._id}/reverse`, { reason: "twice" }, key()));
        assert.deepEqual([await owed(), await booksOf(ctx, "inventory")], [49.98, 0]);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("an older lot without a value keeps its old entry and is not shown as changed", async () => {
        const s = await shop();
        const { ctx } = s;
        const item = await createItem(ctx, { unit: "kg", costPrice: 19.99, sellingPrice: 160 });
        await bill(s, item, 2.5, 19.99);
        const lot = await StockBatch.findOne({ organizationId: ctx.org._id }).lean();
        await StockBatch.collection.updateOne({ _id: lot._id }, { $unset: { value: "" } });
        await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `stockin:${lot._id}` });
        assert.equal((await repostMissing({ organizationId: ctx.org._id })).posted, 1);
        assert.equal(await booksOf(ctx, "inventory"), 49.97, "as it was posted before");
        await sell(ctx, item, Array(10).fill(0.25));
        assert.equal(await booksOf(ctx, "inventory"), 0);
        const { checks } = await runChecksSection({ organizationId: ctx.org._id, section: "sources" });
        assert.deepEqual(checks.map((c) => c.status), ["ok", "ok", "ok", "ok"]);
        const books = (await runChecksSection({ organizationId: ctx.org._id, section: "books" })).checks.filter((c) => c.status !== "ok");
        assert.deepEqual(books.map((c) => [c.key, c.difference]), [["ap", -0.01]], "the old paisa stays");
    });

    test("corrections and a stock count use the exact cost and leave nothing behind", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 48);
        await sell(ctx, sugar, 0.25);
        const correct = async (quantityChange, reason) => ok(await ctx.api.post("/stock/adjustments", {
            branchId: id(ctx.branch), itemId: id(sugar), quantityChange, reason,
        }), 201);
        let cost = 0;
        for (let i = 0; i < 11; i += 1) cost += paisa((await correct(-0.25, "damaged")).costValue);
        assert.equal(cost, 700000 - paisa(round2(45 * BAG)) - paisa((await Sale.findOne({ organizationId: ctx.org._id }).lean()).items[0].batchAllocations[0].value));
        await assertDrift(ctx, 0.5);
        const saved = await StockAdjustment.findOne({ organizationId: ctx.org._id }).lean();
        assert.equal("value" in saved.batchAllocations[0], false);

        const count = ok(await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) }), 201);
        ok(await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: id(sugar), countedQuantity: 44.75 }]));
        ok(await ctx.api.post(`/stock-counts/${count._id}/submit`, {}));
        ok(await ctx.api.post(`/stock-counts/${count._id}/approve`, {}));
        await assertDrift(ctx, 0.5);
        await correct(0.25, "found");
        await assertDrift(ctx, 1);
        await sell(ctx, sugar, [0.25, 44.75]);
        assert.deepEqual([await booksOf(ctx, "inventory"), await lotsValue(ctx)], [0, 0]);
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("a bill undone after loose sales: the sales and the undo add up to the bill", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const { purchase } = await bill(s, sugar, 240);
        const sale = await sell(ctx, sugar, Array(7).fill(0.25));
        ok(await ctx.api.post(`/purchases/${purchase._id}/reverse`, { reason: "wrong bill" }, key()));
        assert.deepEqual([await booksOf(ctx, "inventory"), await lotsValue(ctx)], [0, 0]);
        assert.equal(round2((await Supplier.findById(s.supplier._id).lean()).currentBalance), costOf(sale));
        await assertChecks(ctx);
        await assertReposts(ctx);
    });

    test("legacy stock without lots: the found stock and its cost cancel out", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 1);
        await StockBatch.collection.updateMany({ organizationId: ctx.org._id }, { $set: { remainingQuantity: 0.75 } });
        const before = await booksOf(ctx, "inventory");
        const sale = await sell(ctx, sugar, 1);
        assertExact(sale);
        const [lot, gap] = sale.items[0].batchAllocations;
        assert.match(gap.batchNumber, /^GAPFILL-/);
        assert.equal(gap.value, round2(0.25 * BAG));
        assert.equal(paisa(before - await booksOf(ctx, "inventory")), paisa(lot.value));
        await assertReposts(ctx);
    });
});

describe("rules that must not change", () => {
    test("a sale from before this release posts and reposts as before", async () => {
        const allocs = [{ batchNumber: "B1", quantity: 0.25, costPrice: 145.83 }, { batchNumber: "B2", quantity: 0.25, costPrice: 145.83 }];
        assert.equal(allocationValue(allocs).total, 72.92, "rounded once over the list: 2 x 36.4575");
        assert.equal(allocationValue(allocs.map((a) => ({ ...a, value: null }))).total, 72.92);
        assert.equal(allocationValue(allocs.map((a) => ({ ...a, value: 36.45 }))).total, 72.9);
        assert.equal(allocationValue([{ ...allocs[0], value: 0 }]).total, 0, "a value of 0 counts");

        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 48);
        const { _id } = await sell(ctx, sugar, 17);
        // As it was saved until now: no value, the cost rounded to 2 decimals.
        await Sale.collection.updateOne({ _id }, {
            $set: { "items.0.costPriceAtSale": 145.83 }, $unset: { "items.0.batchAllocations.0.value": "" },
        });
        const old = await Sale.findById(_id).lean();
        const net = (draft, account) => paisa(draft.lines.filter((l) => l.account === account).reduce((t, l) => t + l.debit - l.credit, 0));
        const draft = saleDraft({ sale: old, money: { branchId: ctx.branch._id }, ledger: { startedAt: new Date(0) } });
        assert.deepEqual(["cogs", "inventory", "stock_differences"].map((a) => net(draft, a)), [247911, -247917, 6]);

        await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `sale:${_id}` });
        assert.equal((await repostMissing({ organizationId: ctx.org._id })).posted, 1);
        assert.equal(await booksOf(ctx, "cogs"), 2479.11);
        assert.equal((await giveBack(ctx, old, sugar, 17)).totalCost, 2479.17);
        await assertChecks(ctx);
    });

    test("staff may still sell at cost, whatever the exact cost of that portion is", async () => {
        const s = await shop();
        const { ctx } = s;
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const item = await createItem(ctx, { unit: "kg", costPrice: 10.01, sellingPrice: 10.01 });
        await stockIn(ctx, item._id, 4, 10.01);
        const values = new Set();
        for (let i = 0; i < 8; i += 1) {
            const offline = i % 2 === 1;
            const made = ok(await cashier.api.post("/sales", body(ctx, item, [0.25], offline ? { offline } : {}, 10.01), key()), 201);
            const sale = await Sale.findById(made._id).lean();
            assert.equal(sale.needsReview, false, JSON.stringify(sale.reviewReasons));
            values.add(sale.items[0].batchAllocations[0].value);
        }
        // The line is 2.50 each time; its cost is 2.50 or 2.51.
        assert.deepEqual([...values].sort(), [2.5, 2.51]);
        const low = await cashier.api.post("/sales", body(ctx, item, [0.25], { discount: 0.02, amountPaid: 2.48 }, 10.01), key());
        assert.deepEqual([low.status, low.body.code], [403, "BELOW_COST"]);
    });

    test("the staff floor on a line is quantity x full cost, as it always was", async () => {
        const s = await shop();
        const { ctx } = s;
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const item = await createItem(ctx, { name: "Loose", unit: "kg", costPrice: BAG, sellingPrice: 145.83 });
        await bill(s, item, 48);
        const at = (q) => cashier.api.post("/sales", body(ctx, item, [q], {}, 145.83), key());
        ok(await at(1), 201); // 145.83 against 145.83
        const two = await at(2); // 291.66 against 291.67
        assert.deepEqual([two.status, two.body.code], [403, "BELOW_COST"]);
        ok(await ctx.api.post("/sales", body(ctx, item, [2], {}, 145.83), key()), 201); // the owner may
    });

    test("without cost rights no answer shows the cost of the lots", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        await bill(s, sugar, 48);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const made = ok(await cashier.api.post("/sales", body(ctx, sugar, [17]), key()), 201);
        for (const answer of [made, ok(await cashier.api.get(`/sales/${made._id}`)), ok(await cashier.api.get("/sales"))]) {
            assert.doesNotMatch(JSON.stringify(answer), /batchAllocations|costPrice|"value"|2479|145\.8/);
        }
    });
});

test("a long random day over two branches: books and lots stay within about a paisa per document", async () => {
    const s = await shop();
    const { ctx, sugar } = s;
    const to = await addBranch(ctx, "Gulshan");
    await bill(s, sugar, 48);
    await bill(s, sugar, 100, 7123 / 49.5);
    // A fixed sequence, so a failure can be repeated.
    let seed = 7;
    const rnd = (max) => { seed = (seed * 48271) % 2147483647; return roundQty(0.05 + (seed % (max * 1000)) / 1000); };
    let others = 0;
    for (let i = 0; i < 90; i += 1) {
        const sale = await sell(ctx, sugar, [rnd(1), 0.25]);
        assertExact(sale);
        if (i % 5 === 1) { await giveBack(ctx, sale, sugar, 0.2); others += 1; }
        if (i % 9 === 2) {
            const sent = ok(await ctx.api.post("/transfers", {
                fromBranchId: id(ctx.branch), toBranchId: id(to), items: [{ itemId: id(sugar), quantity: rnd(2) }],
            }), 201);
            ok(await ctx.api.post(`/transfers/${sent._id}/${i % 2 ? "receive" : "cancel"}`, {}));
            others += 2;
        }
    }
    await assertDrift(ctx, others);
    await assertDrift(ctx, others, to);
    assert.equal((await Item.findById(sugar._id).lean()).costPrice, 7123 / 49.5, "the product keeps the full cost");
    await assertChecks(ctx);
    await assertReposts(ctx);
});
