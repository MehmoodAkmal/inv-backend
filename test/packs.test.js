// Loose sale, release 2 (plans/loose-sale.md sections 5, 6 and 9): the pack of a
// product ("1 bag = 50 kg"), bills typed in packs, and where a pack is shown.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser } from "./helpers.js";
import { ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import Item from "../src/Schemas/item.js";
import Purchase from "../src/Schemas/purchase.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import Supplier from "../src/Schemas/supplier.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `packs-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, fields) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
    if (fields) assert.deepEqual(Object.keys(res.body.errors ?? {}).sort(), [].concat(fields).sort());
    return res.body;
};
const raw = (item) => Item.collection.findOne({ _id: new mongoose.Types.ObjectId(id(item)) });
const BAG = { name: "bag", size: 50 };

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
    const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", costPrice: 100, sellingPrice: 160, pack: BAG });
    return { ctx, supplier, sugar };
}
const packLine = (item, extra = {}) => ({ itemId: id(item), packs: 5, packSize: 50, packCost: 7000, ...extra });
const bill = ({ ctx, supplier }, lines, extra = {}, headers = key()) => ctx.api.post("/purchases", {
    branchId: id(ctx.branch), supplierId: id(supplier), lines: [].concat(lines), ...extra,
}, headers);
const books = async (ctx, account, branch) => (await ledgerState(ctx.org._id)).net(account, branch ? branch._id : null) / 100;
async function assertChecks(ctx) {
    for (const section of ["books", "period", "sources"]) {
        const { checks } = await runChecksSection({ organizationId: ctx.org._id, section });
        assert.deepEqual(checks.filter((c) => c.status !== "ok").map((c) => `${c.key} ${c.status}: ${c.problems?.join("; ")}`), [], section);
    }
}

describe("the pack of a product", () => {
    const body = (ctx, extra) => ({ categoryId: id(ctx.category), name: `P ${++n}`, unit: "kg", costPrice: 100, sellingPrice: 160, ...extra });

    test("saved on create and edit as a whole; absent, null and removed leave no field", async () => {
        const ctx = await seedOrg();
        for (const [unit, pack] of [["kg", { name: "bag", size: 49.5 }], ["litre", { name: "can", size: 0.125 }], ["piece", { name: "carton", size: 24 }], ["bag", { name: "packet", size: 2 }]]) {
            const made = ok(await ctx.api.post("/items", body(ctx, { unit, pack })), 201);
            assert.deepEqual([made.pack, (await raw(made)).pack], [pack, pack]);
        }
        for (const extra of [{}, { pack: null }]) assert.equal("pack" in await raw(ok(await ctx.api.post("/items", body(ctx, extra)), 201)), false);

        const item = await createItem(ctx, { unit: "kg", pack: BAG });
        const put = (b) => ctx.api.put(`/items/${id(item)}`, b);
        ok(await put({ name: "Sugar fine", sellingPrice: 170, unit: "kg" }));
        assert.deepEqual((await raw(item)).pack, BAG, "an older product form does not lose it");
        assert.deepEqual(ok(await put({ pack: { name: "packet", size: 5 } })).pack, { name: "packet", size: 5 });
        assert.equal("pack" in ok(await put({ pack: null })), false);
        assert.equal("pack" in await raw(item), false);
        ok(await put({ pack: null }));
    });

    test("the refusals, on create and on edit", async () => {
        const ctx = await seedOrg();
        const kg = await createItem(ctx, { unit: "kg", pack: BAG });
        const piece = await createItem(ctx, { unit: "piece" });
        const bagged = await createItem(ctx, { unit: "bag" });
        const cases = [
            [kg, { name: "bag", size: 0 }, "pack.size"], [kg, { name: "bag", size: -5 }, "pack.size"],
            [kg, { name: "bag", size: 1.2345 }, "pack.size"], [kg, { name: "bag" }, "pack.size"],
            [kg, { size: 50 }, "pack.name"], [kg, { name: "sack", size: 50 }, "pack.name"],
            [kg, { name: "bag", size: 50, price: 7700 }, "pack.price"], [kg, { name: "bag", size: 50, price: 0 }, "pack.price"],
            [piece, { name: "carton", size: 2.5 }, "pack.size"], [bagged, { name: "carton", size: 1.5 }, "pack.size"],
            [bagged, { name: "bag", size: 2 }, "pack.name"],
        ];
        for (const [item, pack, field] of cases) {
            refused(await ctx.api.put(`/items/${id(item)}`, { pack }), 400, "VALIDATION_ERROR", field);
            refused(await ctx.api.post("/items", body(ctx, { unit: item.unit, pack })), 400, "VALIDATION_ERROR", field);
        }
        assert.deepEqual([(await raw(kg)).pack, "pack" in await raw(piece)], [BAG, false]);
        assert.match(refused(await ctx.api.put(`/items/${id(kg)}`, { pack: { ...BAG, price: 7700 } }), 400, "VALIDATION_ERROR").message, /can't be saved yet/);
    });

    test("another unit removes the pack, unless a new one is sent; that one is checked against the new unit", async () => {
        const ctx = await seedOrg();
        for (const type of [{}, { dailyRate: true }, { openPrice: true }]) {
            const item = await createItem(ctx, { unit: "kg", pack: { name: "bag", size: 49.5 }, ...type });
            const put = (b) => ctx.api.put(`/items/${id(item)}`, b);
            refused(await put({ unit: "piece", pack: { name: "bag", size: 49.5 } }), 400, "VALIDATION_ERROR", "pack.size");
            refused(await put({ unit: "bag", pack: { name: "bag", size: 2 } }), 400, "VALIDATION_ERROR", "pack.name");
            assert.equal(ok(await put({ unit: "piece", pack: { name: "carton", size: 24 } })).pack.size, 24);
            assert.equal("pack" in ok(await put({ unit: "box", barcode: "" })), false);
            assert.deepEqual([(await raw(item)).unit, "pack" in await raw(item)], ["box", false]);
        }
    });

    test("switching to a daily or agreed price keeps the pack", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg", pack: BAG });
        for (const type of [{ dailyRate: true }, { dailyRate: false, openPrice: true }, { openPrice: false }]) {
            ok(await ctx.api.put(`/items/${id(item)}`, type));
            assert.deepEqual((await raw(item)).pack, BAG);
        }
    });

    test("staff need the Items: Edit right; another shop's product is not found", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { unit: "kg" });
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await cashier.api.put(`/items/${id(item)}`, { pack: BAG })).status, 403);
        ok(await ctx.api.put(`/permissions/users/${cashier.user._id}`, { permissions: { items: { edit: true } } }));
        const answer = ok(await cashier.api.put(`/items/${id(item)}`, { pack: BAG }));
        assert.deepEqual([answer.pack, "costPrice" in answer], [BAG, false]);
        const other = await seedOrg();
        assert.equal((await other.api.put(`/items/${id(item)}`, { pack: null })).status, 404);
        assert.deepEqual((await raw(item)).pack, BAG);
    });
});

describe("a bill in packs", () => {
    test("5 bags at 7,000: 250 kg, and 35,000 for the supplier, the books, the lot and the bill", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const soap = await createItem(ctx, { name: "Soap", costPrice: 40, sellingPrice: 60 });
        const { purchase, supplier } = ok(await bill(s, [packLine(sugar), { itemId: id(soap), quantity: 3, costPrice: 40 }], { billNumber: "A-1", paidAmount: 35050 }), 201);
        const [inBags, plain] = purchase.lines;
        assert.deepEqual(
            [inBags.quantity, inBags.costPrice, inBags.amount, inBags.paid, inBags.packs, inBags.packName, inBags.packSize, inBags.packCost],
            [250, 140, 35000, 35000, 5, "bag", 50, 7000],
        );
        assert.deepEqual(["packs", "packName", "packSize", "packCost"].filter((f) => f in plain), []);
        assert.deepEqual([purchase.total, supplier.currentBalance], [35120, 70]);
        assert.equal(await books(ctx, "inventory", ctx.branch), 35120);
        const notes = await SupplierLedger.find({ organizationId: ctx.org._id, type: "purchase" }).sort({ _id: 1 }).lean();
        assert.deepEqual(notes.map((r) => [r.note, r.amount]), [["Bill A-1: 5 bag × Sugar @ 7000", 35000], ["Bill A-1: 3 × Soap @ 40", 120]]);
        assert.equal((await raw(sugar)).costPrice, 140);
        await assertChecks(ctx);
    });

    test("sizes that do not divide evenly stay exact, through sales and the undo of the bill", async () => {
        const s = await shop();
        const { ctx } = s;
        const cases = [["kg", "bag", 48, 7, 7000], ["kg", "bag", 49.5, 3, 7123.45], ["piece", "carton", 24, 11, 1000], ["litre", "can", 2.875, 9, 1999.99], ["kg", "packet", 0.375, 13, 19.99]];
        const bills = [];
        let total = 0;
        for (const [unit, name, size, packs, packCost] of cases) {
            const item = await createItem(ctx, { unit, costPrice: 1, sellingPrice: 9000, pack: { name, size } });
            const amount = Math.round(packs * packCost * 100) / 100;
            total += amount;
            const { purchase } = ok(await bill(s, packLine(item, { packs, packSize: size, packCost })), 201);
            const lot = await StockBatch.findOne({ itemId: item._id }).lean();
            assert.deepEqual([purchase.total, lot.value, lot.costPrice], [amount, amount, packCost / size]);
            bills.push([item, purchase, unit]);
        }
        const owed = async () => Math.round((await Supplier.findById(s.supplier._id).lean()).currentBalance * 100);
        assert.deepEqual([await owed(), Math.round(await books(ctx, "inventory", ctx.branch) * 100)], [Math.round(total * 100), Math.round(total * 100)]);
        await assertChecks(ctx);

        for (const [item, , unit] of bills) {
            const quantity = unit === "piece" ? 1 : 0.125;
            for (let i = 0; i < 5; i += 1) ok(await ctx.api.post("/sales", {
                branchId: id(ctx.branch), paymentType: "cash", amountPaid: quantity * 9000, items: [{ itemId: id(item), quantity, sellingPrice: 9000 }],
            }, key()), 201);
        }
        for (const [, purchase] of bills) {
            const check = ok(await ctx.api.get(`/purchases/${purchase._id}/reverse-check`));
            assert.equal(check.canReverse, true);
            const undone = ok(await ctx.api.post(`/purchases/${purchase._id}/reverse`, { reason: "wrong bill" }, key()));
            assert.deepEqual([undone.reversed.value, undone.purchase.lines[0].packs], [check.value, purchase.lines[0].packs]);
        }
        assert.equal(await books(ctx, "inventory", ctx.branch), 0);
        assert.equal(await owed(), Math.round(await books(ctx, "cogs", ctx.branch) * 100), "what was sold is still owed");
        await assertChecks(ctx);
        const again = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.deepEqual([again.missing, again.drift, again.ruleErrors], [[], [], []]);
    });

    test("part paid; a selling price; a batch number", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const { purchase, supplier } = ok(await bill(s, packLine(sugar, { sellingPrice: 170, batchNumber: "b-7" }), { paidAmount: 12000.5 }), 201);
        assert.deepEqual([supplier.currentBalance, purchase.lines[0].paid], [22999.5, 12000.5]);
        assert.equal((await StockBatch.findOne({ itemId: sugar._id }).lean()).batchNumber, "B-7");
        assert.equal((await raw(sugar)).sellingPrice, 170);
        await assertChecks(ctx);
    });

    test("wrong lines are refused on their field, and nothing is saved", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const plain = { itemId: id(sugar), quantity: 250, costPrice: 140 };
        const f = (name) => `lines.0.${name}`;
        const cases = [
            [packLine(sugar, { quantity: 250 }), f("quantity")], [packLine(sugar, { costPrice: 140 }), f("costPrice")],
            [{ ...plain, packSize: 50 }, f("packSize")], [{ ...plain, packCost: 7000 }, f("packCost")],
            [{ itemId: id(sugar), packs: 5 }, [f("packSize"), f("packCost")]], [{ itemId: id(sugar) }, [f("quantity"), f("costPrice")]],
            [packLine(sugar, { packs: 0 }), f("packs")], [packLine(sugar, { packs: 1.5 }), f("packs")], [packLine(sugar, { packs: null }), f("packs")],
            [packLine(sugar, { packCost: 7000.005 }), f("packCost")], [packLine(sugar, { packCost: -1 }), f("packCost")],
            [packLine(sugar, { packSize: 0 }), f("packSize")], [packLine(sugar, { packSize: 50.0001 }), f("packSize")],
        ];
        for (const [line, fields] of cases) refused(await bill(s, line), 400, "VALIDATION_ERROR", fields);
        const soap = await createItem(ctx);
        refused(await bill(s, [{ itemId: id(soap), quantity: 1, costPrice: 1 }, packLine(sugar, { packSize: 48 })]), 400, "PACK_CHANGED", "lines.1.packSize");
        refused(await bill(s, packLine(soap)), 400, "PACK_CHANGED", f("packSize"));
        assert.deepEqual([await Purchase.countDocuments({ organizationId: ctx.org._id }), await StockBatch.countDocuments({ organizationId: ctx.org._id })], [0, 0]);
    });

    test("the same key: a replay, also after the pack changed; other details are a 409", async () => {
        const s = await shop();
        const { ctx, sugar } = s;
        const [k1, k2] = [key(), key()];
        const first = ok(await bill(s, packLine(sugar), {}, k1), 201);
        ok(await bill(s, { itemId: id(sugar), quantity: 250, costPrice: 140 }, {}, k2), 201);
        ok(await ctx.api.put(`/items/${id(sugar)}`, { pack: { name: "bag", size: 48 } }));

        const again = await bill(s, packLine(sugar), {}, k1);
        assert.deepEqual([ok(again).purchase._id, again.body.replayed], [first.purchase._id, true]);
        assert.deepEqual([again.body.data.purchase.lines[0].packSize, again.body.data.purchase.lines[0].quantity], [50, 250], "the bill never changes");
        ok(await bill(s, { itemId: id(sugar), quantity: 250, costPrice: 140 }, {}, k2));
        for (const [line, k] of [
            [packLine(sugar, { packs: 6 }), k1], [packLine(sugar, { packCost: 7001 }), k1], [packLine(sugar, { packs: 10, packSize: 25, packCost: 3500 }), k1],
            [{ itemId: id(sugar), quantity: 250, costPrice: 140 }, k1], [packLine(sugar), k2],
        ]) refused(await bill(s, line, {}, k), 409, "IDEMPOTENCY_KEY_REUSED");
        refused(await bill(s, packLine(sugar)), 400, "PACK_CHANGED", "lines.0.packSize");
    });

    test("the key of a bill saved before packs existed still matches", async () => {
        const s = await shop();
        const { fingerprint, idKey } = await import("../src/utils/requestKey.js");
        const k = key();
        const line = { itemId: id(s.sugar), quantity: 2.5, costPrice: 140 };
        ok(await bill(s, line, {}, k), 201);
        const { clientRequestHash } = await Purchase.findOne({ organizationId: s.ctx.org._id }).select("+clientRequestHash").lean();
        assert.equal(clientRequestHash, fingerprint({
            purchase: idKey(s.ctx.branch._id), supplierId: idKey(s.supplier._id), billNumber: null, billDate: null, note: null,
            paidAmount: null, paidFromAccountId: null, lines: [[idKey(s.sugar._id), 2.5, 140, null, null]],
        }));
    });
});

describe("where a pack is shown", () => {
    test("the Counter's catalog: only when there is one, and a removed pack leaves the saved copy", async () => {
        const ctx = await seedOrg();
        const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", pack: BAG });
        const soap = await createItem(ctx, { name: "Soap" });
        const catalog = async (since) => ok(await ctx.api.get(`/pos/catalog?branchId=${id(ctx.branch)}${since ? `&since=${since}` : ""}`));
        const full = await catalog();
        const of = (c, item) => c.items.find((i) => i.id === id(item));
        assert.deepEqual([of(full, sugar).pack, "pack" in of(full, soap), "pricesForm" in full], [BAG, false, false]);

        // As the Counter keeps it (offline/catalogCache.js): a product that is sent again replaces the saved one.
        const saved = Object.fromEntries(full.items.map((i) => [i.id, i]));
        let since = full.serverTime;
        for (const pack of [{ name: "bag", size: 48 }, null, BAG]) {
            ok(await ctx.api.put(`/items/${id(sugar)}`, { pack }));
            const delta = await catalog(since);
            for (const i of delta.items) saved[i.id] = i;
            since = delta.serverTime;
            assert.deepEqual(saved[id(sugar)].pack, pack ?? undefined);
        }
        ok(await ctx.api.put(`/items/${id(sugar)}`, { unit: "litre" }));
        assert.equal("pack" in of(await catalog(since), sugar), false, "another unit too");
    });

    test("stock, low stock and the stock report, without any other field of the product", async () => {
        const ctx = await seedOrg();
        const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", pack: BAG, reorderLevel: 100 });
        const soap = await createItem(ctx, { name: "Soap", reorderLevel: 100 });
        for (const item of [sugar, soap]) await stockIn(ctx, item._id, 70, 100);
        const row = (rows, item) => rows.find((r) => id(r.itemId) === id(item));
        for (const path of ["/stock", "/stock?page=1&limit=10"]) {
            const rows = ok(await ctx.api.get(path));
            assert.deepEqual([row(rows, sugar).itemId.pack, "pack" in row(rows, soap).itemId], [BAG, false]);
        }
        const report = ok(await ctx.api.get("/reports/period/stock")).onHand;
        for (const rows of [ok(await ctx.api.get("/reports/low-stock")), report.lowStock]) {
            const list = Array.isArray(rows) ? rows : rows.items;
            assert.deepEqual([row(list, sugar).pack, "pack" in row(list, soap)], [BAG, false]);
            assert.doesNotMatch(JSON.stringify(list), /repacks|costPrice|clientRequest/);
        }
    });

    test("without cost rights the lots show no value", async () => {
        const s = await shop();
        ok(await bill(s, packLine(s.sugar)), 201);
        const cashier = await staffUser(s.ctx, "cashier", s.ctx.branch._id);
        for (const path of ["/stock/batches", "/stock/movements", "/stock"]) {
            const res = await cashier.api.get(path);
            assert.doesNotMatch(JSON.stringify(ok(res)), /"value"|costPrice|35000|7000/, path);
        }
    });
});
