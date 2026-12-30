// Loose sale, release 5 (plans/loose-sale.md sections 5, 6 and 8): POST
// /items/:id/repack moves a "bag" product to a loose one at the same value.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, staffUser } from "./helpers.js";
import { ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import Branch from "../src/Schemas/branch.js";
import Item, { REPACKS_KEPT } from "../src/Schemas/item.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Sale from "../src/Schemas/sale.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import StockMovement from "../src/Schemas/stockMovement.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `repack-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, field) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
    if (field) assert.deepEqual(Object.keys(res.body.errors ?? {}), [field]);
    return res.body;
};
const blocked = (res, why) => assert.equal(refused(res, 409, "REPACK_BLOCKED").why, why);

/** Sugar in bags of 50 kg and "Sugar loose" in kg. Books started 3 days ago. */
async function shop({ unit = "bag", loose = {} } = {}) {
    const ctx = await seedOrg();
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3 * 86400 * 1000),
        openingLines: [
            { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });
    const bag = await createItem(ctx, { name: "Sugar bag", unit, costPrice: 7000, sellingPrice: 7700, barcode: `8961${++n}` });
    const kg = await createItem(ctx, { name: "Sugar loose", unit: "kg", costPrice: 140, sellingPrice: 160, pack: { name: "bag", size: 50 }, ...loose });
    return { ctx, bag, kg };
}
const move = ({ ctx, bag, kg }, extra = {}, headers = key()) =>
    ctx.api.post(`/items/${id(bag)}/repack`, { toItemId: id(kg), size: 50, ...extra }, headers);
const check = ({ ctx, bag }, query = "") => ctx.api.get(`/items/${id(bag)}/repack-check${query}`);
const qtyOf = async (ctx, item, branch = ctx.branch) => (await Stock.findOne({ branchId: id(branch), itemId: id(item) }).lean())?.quantity ?? 0;
const lotsOf = (ctx, item, branch = ctx.branch) => StockBatch.find({ branchId: id(branch), itemId: id(item), remainingQuantity: { $gt: 0 } }).sort({ createdAt: 1, _id: 1 }).lean();
const sell = (who, ctx, item, quantity, price, extra = {}) => who.api.post("/sales", {
    branchId: id(ctx.branch), paymentType: "cash", amountPaid: Math.round(quantity * price * 100) / 100,
    items: [{ itemId: id(item), quantity, sellingPrice: price }], ...extra,
}, key());
const books = async (ctx, branch = ctx.branch) => (await ledgerState(ctx.org._id)).net("inventory", branch._id);
const entries = (ctx) => JournalEntry.countDocuments({ organizationId: ctx.org._id });
/** Checks pass, reposting finds nothing, and lots add up to stock everywhere. */
async function assertSound(ctx) {
    for (const section of ["books", "period", "sources"]) {
        const { checks } = await runChecksSection({ organizationId: ctx.org._id, section });
        assert.deepEqual(checks.filter((c) => c.status !== "ok").map((c) => `${c.key} ${c.status}: ${c.problems?.join("; ")}`), [], section);
    }
    const again = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
    assert.deepEqual([again.missing, again.drift, again.ruleErrors], [[], [], []]);
    for (const s of await Stock.find({ organizationId: ctx.org._id }).lean()) {
        const lots = await StockBatch.find({ branchId: s.branchId, itemId: s.itemId }).lean();
        assert.equal(Math.round(lots.reduce((t, l) => t + l.remainingQuantity, 0) * 1000), Math.round(s.quantity * 1000));
    }
}

describe("the move", () => {
    test("7 bags at 7,000 over two branches: 350 kg at 140, 49,000 before and after, nothing in the books", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        const second = await addBranch(ctx, "Gulshan");
        await stockIn(ctx, bag._id, 5, 7000);
        await stockIn(ctx, bag._id, 2, 7000, second._id);
        await stockIn(ctx, kg._id, 10, 141);
        const [before, posted, b1, b2] = [await books(ctx), await entries(ctx), await qtyOf(ctx, bag), await qtyOf(ctx, bag, second)];
        assert.deepEqual([b1, b2], [5, 2]);

        const preview = ok(await check(s, `?size=50&toItemId=${id(kg)}`));
        const res = await move(s);
        const { repack, item, toItem } = ok(res);
        assert.equal(res.body.replayed, false);
        assert.deepEqual([repack.quantity, repack.newQuantity, repack.value, repack.size], [7, 350, 49000, 50]);
        assert.deepEqual(repack.branches.map((b) => [b.branchName, b.quantity, b.newQuantity, b.value]), [["Main Branch", 5, 250, 35000], ["Gulshan", 2, 100, 14000]]);
        assert.deepEqual([item, toItem], [
            { _id: id(bag), name: "Sugar bag", unit: "bag", isActive: false }, { _id: id(kg), name: "Sugar loose", unit: "kg", barcode: null },
        ]);
        assert.deepEqual([preview.canRepack, preview.quantity, preview.newQuantity, preview.value], [true, 7, 350, 49000]);
        assert.deepEqual(preview.branches.map(({ isActive: _, ...b }) => b), repack.branches, "the preview says what the move does");

        assert.deepEqual([await qtyOf(ctx, bag), await qtyOf(ctx, bag, second), await qtyOf(ctx, kg), await qtyOf(ctx, kg, second)], [0, 0, 260, 100]);
        assert.deepEqual((await lotsOf(ctx, kg)).map((l) => [l.remainingQuantity, l.costPrice, l.value]), [[10, 141, 1410], [250, 140, 35000]], "after the lots that were there");
        assert.deepEqual([await books(ctx), await entries(ctx)], [before, posted]);
        assert.equal((await Item.findById(bag._id).lean()).isActive, false);
        await assertSound(ctx);
    });

    test("several lots keep their order and their exact value, also sizes that do not divide evenly", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        for (const [q, cost] of [[2, 7000], [3, 7100.55], [1, 6999.99]]) await stockIn(ctx, bag._id, q, cost);
        ok(await sell(ctx, ctx, bag, 1, 7700), 201);
        const inBooks = await books(ctx);
        const { repack } = ok(await move(s, { size: 48 }));
        assert.equal(Math.round(repack.value * 100), inBooks);
        const lots = await lotsOf(ctx, kg);
        assert.deepEqual(lots.map((l) => [l.remainingQuantity, l.costPrice, l.value]), [[48, 7000 / 48, 7000], [144, 7100.55 / 48, 21301.65], [48, 6999.99 / 48, 6999.99]]);

        const [out, into] = await StockMovement.find({ refId: repack._id }).sort({ createdAt: 1 }).lean();
        assert.deepEqual([out.type, out.quantity, out.previousQuantity, out.newQuantity, out.value, out.batchId], ["repack_out", 5, 5, 0, repack.value, null]);
        assert.deepEqual([into.type, into.quantity, into.previousQuantity, into.newQuantity, into.value, into.batchId], ["repack_in", 240, 0, 240, repack.value, null]);
        assert.deepEqual([out.note, into.note], ["Moved to \"Sugar loose\": 1 bag = 48 kg", "Moved from \"Sugar bag\": 1 bag = 48 kg"]);

        // Sold loose to the last gram, the cost is what the bags cost.
        ok(await sell(ctx, ctx, kg, 0.25, 160), 201);
        ok(await sell(ctx, ctx, kg, 239.75, 160), 201);
        assert.equal(await books(ctx), 0);
        await assertSound(ctx);
    });

    test("a box of 24 becomes pieces; a closed branch keeps its stock too", async () => {
        const s = await shop({ unit: "box", loose: { unit: "piece", pack: null, costPrice: 40, sellingPrice: 330 } });
        const { ctx, bag, kg } = s;
        const closed = await addBranch(ctx, "Old shop");
        await stockIn(ctx, bag._id, 3, 1000, closed._id);
        await Branch.updateOne({ _id: closed._id }, { $set: { isActive: false } });
        const preview = ok(await check(s, "?size=24"));
        assert.deepEqual(preview.branches.map((b) => [b.branchName, b.isActive, b.newQuantity]), [["Old shop", false, 72]]);
        refused(await move(s, { size: 2.5 }), 400, "VALIDATION_ERROR", "size");
        ok(await move(s, { size: 24 }));
        assert.deepEqual([await qtyOf(ctx, bag, closed), await qtyOf(ctx, kg, closed)], [0, 72]);
        await assertSound(ctx);
    });

    test("old data with more in the lots than in stock: the stock moves, the extra stays; half a box is no whole pieces", async () => {
        const s = await shop({ unit: "box", loose: { unit: "piece", pack: null, sellingPrice: 330 } });
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 4, 1000);
        await Stock.updateOne({ itemId: bag._id }, { $set: { quantity: 2.333 } });
        assert.equal(refused(await move(s, { size: 24 }), 400, "BUSINESS_RULE", "size").message.includes("2.333 box"), true);
        assert.deepEqual([await qtyOf(ctx, bag), (await Item.findById(bag._id).lean()).isActive], [2.333, true], "nothing was changed");
        await Stock.updateOne({ itemId: bag._id }, { $set: { quantity: 2.5 } });
        assert.equal(ok(await check(s, "?size=24")).value, 2500);
        assert.equal(ok(await move(s, { size: 24 })).repack.value, 2500);
        assert.deepEqual([await qtyOf(ctx, kg), (await lotsOf(ctx, bag))[0].remainingQuantity], [60, 1.5]);
    });
});

describe("refusals", () => {
    test("who, which products and which size", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 2, 7000);
        for (const role of ["manager", "cashier"]) {
            const person = await staffUser(ctx, role, ctx.branch._id);
            ok(await ctx.api.put(`/permissions/users/${person.user._id}`, { permissions: { items: { edit: true } } }));
            assert.equal((await move({ ...s, ctx: person })).status, 403);
            assert.equal((await check({ ...s, ctx: person })).status, 403);
        }
        refused(await move(s, {}, {}), 400, "VALIDATION_ERROR");
        const cases = [
            [{ size: 0 }, "VALIDATION_ERROR", "size"], [{ size: 1.2345 }, "VALIDATION_ERROR", "size"], [{ size: undefined }, "VALIDATION_ERROR", "size"],
            [{ toItemId: id(bag) }, "BUSINESS_RULE", "toItemId"], [{ toItemId: id(ctx.branch) }, "BUSINESS_RULE", "toItemId"],
            [{ toItemId: id(await createItem(ctx, { unit: "bag" })) }, "BUSINESS_RULE", "toItemId"], [{ toItemId: "x" }, "VALIDATION_ERROR", "toItemId"],
        ];
        for (const [extra, code, field] of cases) refused(await move(s, extra), 400, code, field);
        refused(await ctx.api.post(`/items/${id(kg)}/repack`, { toItemId: id(bag), size: 2 }, key()), 400, "BUSINESS_RULE");
        const off = await createItem(ctx, { unit: "kg" });
        ok(await ctx.api.delete(`/items/${id(off)}`));
        refused(await move(s, { toItemId: id(off) }), 400, "BUSINESS_RULE", "toItemId");

        const other = await shop();
        refused(await move(s, { toItemId: id(other.kg) }), 400, "BUSINESS_RULE", "toItemId");
        assert.equal((await move({ ...s, ctx: other.ctx, kg: other.kg })).status, 404);
        assert.equal((await check({ ...s, ctx: other.ctx })).status, 404);
        assert.deepEqual([await qtyOf(ctx, bag), await StockMovement.countDocuments({ type: /^repack/, organizationId: ctx.org._id })], [2, 0]);
    });

    test("a transfer on the way, an open count of either product, stock without lots", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        const second = await addBranch(ctx, "Gulshan");
        await stockIn(ctx, bag._id, 5, 7000);
        await stockIn(ctx, kg._id, 5, 140);
        const send = async (item) => ok(await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(second), items: [{ itemId: id(item), quantity: 1 }] }), 201);
        const sent = await send(bag);
        const preview = ok(await check(s));
        assert.deepEqual([preview.canRepack, preview.blockers.map((b) => b.why), "newQuantity" in preview], [false, ["TRANSFER_ON_WAY"], false]);
        blocked(await move(s), "TRANSFER_ON_WAY");
        ok(await ctx.api.post(`/transfers/${sent._id}/receive`, {}));
        await send(kg); // the loose product on its way is no problem

        for (const item of [bag, kg]) {
            const count = ok(await ctx.api.post("/stock-counts", { branchId: id(second) }), 201);
            const only = count.lines.filter((l) => id(l.itemId) === id(item));
            await mongoose.model("StockCount").updateOne({ _id: count._id }, { $set: { lines: only.length ? only : [{ itemId: item._id, itemName: item.name }] } });
            blocked(await move(s), "COUNT_OPEN");
            ok(await ctx.api.post(`/stock-counts/${count._id}/reject`, {}));
        }

        await StockBatch.collection.updateMany({ itemId: new mongoose.Types.ObjectId(id(bag)), branchId: ctx.branch._id }, { $set: { remainingQuantity: 3 } });
        assert.deepEqual(ok(await check(s, "?size=50")).blockers.map((b) => b.why), ["LOTS_MISSING"]);
        blocked(await move(s), "LOTS_MISSING");
        assert.deepEqual([await qtyOf(ctx, bag), await qtyOf(ctx, bag, second), (await Item.findById(bag._id).lean()).isActive], [4, 1, true]);
    });
});

describe("the same request again, and at the same time", () => {
    test("a replay changes nothing; other details are a 409; the runs stay hidden", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 3, 7000);
        const k = key();
        const first = ok(await move(s, {}, k));
        const again = await move(s, {}, k);
        assert.deepEqual([ok(again), again.body.replayed], [first, true]);
        for (const extra of [{ size: 49 }, { moveBarcode: true }, { toItemId: id(await createItem(ctx, { unit: "kg" })) }]) {
            refused(await move(s, extra, k), 409, "IDEMPOTENCY_KEY_REUSED");
        }
        assert.equal(await qtyOf(ctx, kg), 150);
        const lists = JSON.stringify([ok(await ctx.api.get("/items")), ok(await ctx.api.get("/stock")), ok(await ctx.api.put(`/items/${id(bag)}`, { name: "Old bags" }))]);
        assert.doesNotMatch(lists, /repacks/);
    });

    test("two moves at once, with one key or two: the stock moves once", async () => {
        for (const same of [true, false]) {
            const s = await shop();
            const { ctx, bag, kg } = s;
            await stockIn(ctx, bag._id, 4, 7000);
            const k = key();
            const all = await Promise.all([1, 2, 3].map(() => move(s, {}, same ? k : key())));
            assert.equal(all.filter((r) => r.status === 200 && r.body.replayed === false).length, 1, JSON.stringify(all.map((r) => r.body)));
            for (const r of all.filter((x) => x.status !== 200)) blocked(r, "NOTHING_TO_MOVE");
            assert.deepEqual([await qtyOf(ctx, bag), await qtyOf(ctx, kg)], [0, 200]);
            await assertSound(ctx);
        }
    });

    test("a sale, a stock in, a transfer or an edit at the same moment: no stock is lost or doubled", async () => {
        const s = await shop();
        const { ctx, kg } = s;
        const second = await addBranch(ctx, "Gulshan");
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const others = {
            sale: (bag) => sell(cashier, ctx, bag, 1, 7700),
            stockIn: (bag) => ctx.api.post("/stock/add", { itemId: id(bag), branchId: id(ctx.branch), quantity: 1, costPrice: 7000 }),
            transfer: (bag) => ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(second), items: [{ itemId: id(bag), quantity: 1 }] }),
            looseSale: () => sell(cashier, ctx, kg, 1, 160),
            edit: () => ctx.api.put(`/items/${id(kg)}`, { sellingPrice: 160 }),
        };
        const change = { sale: -1, stockIn: 1, transfer: -1, looseSale: 0, edit: 0 };
        for (const [name, other] of Object.entries(others)) {
            for (let round = 0; round < 3; round += 1) {
                const bag = await createItem(ctx, { unit: "bag", costPrice: 7000, sellingPrice: 7700 });
                await stockIn(ctx, bag._id, 4, 7000);
                const kgBefore = await qtyOf(ctx, kg);
                const [moved, res] = await Promise.all([move({ ctx, bag, kg }), other(bag)]);
                assert.ok(moved.status === 200 || moved.body.why === "TRANSFER_ON_WAY", `${name}: ${JSON.stringify(moved.body)}`);
                const won = res.status < 300;
                const bags = await qtyOf(ctx, bag) + (await qtyOf(ctx, kg) - kgBefore + (name === "looseSale" && won ? 1 : 0)) / 50;
                assert.equal(bags, 4 + (won ? change[name] : 0), `${name} answered ${res.status}`);
            }
        }
        await assertSound(ctx);
    });
});

describe("the old product afterwards (section 8)", () => {
    test("a return puts a bag back, and the step runs again; without stock there is nothing to move", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 5, 7000);
        const sale = ok(await sell(ctx, ctx, bag, 2, 7700), 201);
        ok(await move(s));
        blocked(await move(s), "NOTHING_TO_MOVE");
        assert.deepEqual(ok(await check(s)).blockers.map((b) => b.why), ["NOTHING_TO_MOVE"]);

        ok(await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: id(bag), quantity: 1 }] }, key()), 201);
        assert.equal(await qtyOf(ctx, bag), 1);
        assert.equal(ok(await move(s)).repack.newQuantity, 50);
        assert.deepEqual([await qtyOf(ctx, bag), await qtyOf(ctx, kg)], [0, 200]);
        const { repacks } = await Item.findById(bag._id).select("+repacks").lean();
        assert.deepEqual(repacks.map((r) => r.branches[0].quantity), [3, 1]);
        assert.ok(repacks.length <= REPACKS_KEPT);
        const saved = await Sale.findById(sale._id).lean();
        assert.deepEqual([saved.items[0].itemName, id(saved.items[0].itemId)], ["Sugar bag", id(bag)]);
        await assertSound(ctx);
    });

    test("an active product without stock is only switched off", async () => {
        const s = await shop();
        const { repack, item } = ok(await move(s));
        assert.deepEqual([repack.branches, repack.quantity, repack.newQuantity, repack.value, item.isActive], [[], 0, 0, 0, false]);
        assert.equal(await StockMovement.countDocuments({ organizationId: s.ctx.org._id }), 0);
    });

    test("an unsent offline sale of the old product is saved and flagged; online it is refused", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 5, 7000);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const since = ok(await cashier.api.get("/pos/catalog")).serverTime;
        ok(await move(s));
        const catalog = ok(await cashier.api.get(`/pos/catalog?since=${since}`));
        assert.deepEqual([catalog.deactivated.items, catalog.items.find((i) => i.id === id(kg)).stock], [[id(bag)], 250]);
        const late = ok(await sell(cashier, ctx, bag, 1, 7700, { offline: true }), 201);
        assert.deepEqual(late.reviewReasons, ["short_stock"]);
        assert.equal((await sell(cashier, ctx, bag, 1, 7700)).status, 400);
        assert.deepEqual([await qtyOf(ctx, bag), await qtyOf(ctx, kg)], [0, 250]);
        await assertSound(ctx);
    });

    test("a moved bill can't be undone, and the lots on the loose product are no stock in", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        const supplier = ok(await ctx.api.post("/suppliers", { name: "Mill" }), 201);
        const { purchase } = ok(await ctx.api.post("/purchases", {
            branchId: id(ctx.branch), supplierId: id(supplier), lines: [{ itemId: id(bag), quantity: 5, costPrice: 7000 }],
        }, key()), 201);
        ok(await move(s));
        assert.deepEqual([ok(await ctx.api.get(`/purchases/${purchase._id}/reverse-check`))].map((c) => [c.canReverse, c.why]), [[false, "NOTHING_LEFT"]]);
        refused(await ctx.api.post(`/purchases/${purchase._id}/reverse`, { reason: "wrong bill" }, key()), 409, "NOTHING_LEFT");
        refused(await ctx.api.post(`/stock/batches/${purchase.lines[0].batchId}/reverse`, { reason: "wrong bill" }, key()), 409, "NOTHING_LEFT");
        const [lot] = await lotsOf(ctx, kg);
        refused(await ctx.api.post(`/stock/batches/${lot._id}/reverse`, { reason: "wrong bill" }, key()), 400, "NOT_A_STOCK_IN");
        assert.equal(ok(await ctx.api.get(`/suppliers/${id(supplier)}`)).currentBalance, 35000);
        await assertSound(ctx);
    });

    test("reports: moved, not bought, sold, lost or found; the totals add up; staff see no cost", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 5, 7000);
        const report = async () => ok(await ctx.api.get("/reports/period/stock"));
        const profit = async () => JSON.stringify(ok(await ctx.api.get("/reports/period/profit-loss")));
        const [stockBefore, profitBefore] = [await report(), await profit()];
        ok(await move(s));
        const now = await report();
        const { repackedOut, repackedIn, ...rest } = now.movements.total;
        const { repackedOut: _o, repackedIn: _i, ...restBefore } = stockBefore.movements.total;
        assert.deepEqual([repackedOut, repackedIn], [{ units: 5 }, { units: 250 }]);
        assert.deepEqual(rest, restBefore, "no other line of the report changes");
        assert.deepEqual([now.onHand.stockValue, await profit()], [stockBefore.onHand.stockValue, profitBefore]);
        // In minus out of the moves is what is on the shelf.
        assert.equal(now.onHand.units, rest.purchased.units + repackedIn.units - repackedOut.units);

        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const answers = [`/stock/movements?itemId=${id(kg)}`, "/stock/batches"].map((path) => cashier.api.get(path));
        for (const res of await Promise.all(answers)) assert.doesNotMatch(JSON.stringify(ok(res)), /"value"|costPrice|35000|7000|"140/);
        const notes = (await StockMovement.find({ type: /^repack/, organizationId: ctx.org._id }).lean()).map((m) => m.note);
        assert.doesNotMatch(notes.join() + (await lotsOf(ctx, kg)).map((l) => l.note).join(), /7000|35000|140/);
    });

    test("a stock count of the loose product works after the move", async () => {
        const s = await shop();
        const { ctx, bag, kg } = s;
        await stockIn(ctx, bag._id, 2, 7000);
        ok(await move(s));
        const count = ok(await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) }), 201);
        ok(await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: id(kg), countedQuantity: 99.5 }]));
        ok(await ctx.api.post(`/stock-counts/${count._id}/submit`, {}));
        ok(await ctx.api.post(`/stock-counts/${count._id}/approve`, {}));
        assert.equal(await qtyOf(ctx, kg), 99.5);
        await assertSound(ctx);
    });
});

describe("the barcode", () => {
    const codes = async (...items) => Promise.all(items.map(async (i) => (await Item.findById(id(i)).lean()).barcode ?? null));

    test("moves only when asked", async () => {
        const s = await shop();
        const code = s.bag.barcode;
        ok(await move(s));
        assert.deepEqual(await codes(s.bag, s.kg), [code, null]);
        // Later, with nothing left to move: only the barcode.
        assert.equal(ok(await move(s, { moveBarcode: true })).toItem.barcode, code);
        assert.deepEqual(await codes(s.bag, s.kg), [null, code]);
        blocked(await move(s, { moveBarcode: true }), "NOTHING_TO_MOVE");
    });

    test("the loose product's own barcode is never replaced; a product without one gives none", async () => {
        const s = await shop({ loose: { barcode: "555" } });
        await stockIn(s.ctx, s.bag._id, 1, 7000);
        refused(await move(s, { moveBarcode: true }), 400, "BUSINESS_RULE", "moveBarcode");
        assert.deepEqual([await codes(s.bag, s.kg), await qtyOf(s.ctx, s.bag)], [[s.bag.barcode, "555"], 1]);
        ok(await s.ctx.api.put(`/items/${id(s.bag)}`, { barcode: "" }));
        ok(await move(s, { moveBarcode: true }));
        assert.deepEqual(await codes(s.bag, s.kg), [null, "555"]);
    });
});
