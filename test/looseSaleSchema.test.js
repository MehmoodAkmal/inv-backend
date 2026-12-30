// Loose sale, database step of all five releases (plans/loose-sale.md section 5):
// optional fields on Item, sale and bill lines, two movement types, and the
// repack runs kept on the product. In-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Item, { PACK_NAMES, REPACKS_KEPT } from "../src/Schemas/item.js";
import Sale from "../src/Schemas/sale.js";
import Purchase from "../src/Schemas/purchase.js";
import StockMovement from "../src/Schemas/stockMovement.js";
import { migrationPlan } from "../src/db/migrationPlan.js";
import { stripMovementCost, stripSaleCost } from "../src/utils/costVisibility.js";
import { saveOnce } from "../src/utils/requestKey.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const item = (o = {}) => ({
    organizationId: oid(), categoryId: oid(), name: "Sugar", unit: "kg", costPrice: 140, sellingPrice: 160, ...o,
});
const lot = (o = {}) => ({ batchId: oid(), batchNumber: "B1", quantity: 1, costPrice: 140, ...o });
const line = (o = {}) => ({
    itemId: oid(), itemName: "Sugar", quantity: 1, sellingPrice: 160, costPriceAtSale: 140, lineTotal: 160, batchAllocations: [lot()], ...o,
});
const sale = (l = {}) => ({
    organizationId: oid(), branchId: oid(), paymentType: "cash", items: [line(l)],
    subtotal: 160, totalAmount: 160, amountPaid: 160, createdBy: oid(),
});
const billLine = (o = {}) => ({
    itemId: oid(), name: "Sugar", unit: "kg", quantity: 250, costPrice: 140, amount: 35000, paid: 0, batchId: oid(), ...o,
});
const bill = (l = {}) => ({
    organizationId: oid(), branchId: oid(), supplierId: oid(), createdBy: oid(), lines: [billLine(l)], total: 35000, paidAmount: 0,
});
const movement = (o = {}) => ({
    organizationId: oid(), branchId: oid(), itemId: oid(), type: "repack_out", quantity: 7,
    previousQuantity: 7, newQuantity: 0, createdBy: oid(), ...o,
});
const raw = (model, _id) => model.collection.findOne({ _id });
const hasNone = (doc, fields) => { for (const f of fields) assert.equal(f in doc, false, f); };

const ITEM = ["pack", "repacks"];
const SALE_LINE = ["amount", "packs", "packName", "packSize", "packPrice"];
const BILL_LINE = ["packs", "packName", "packSize", "packCost"];
const SALE_PACK = { packs: 2, packName: "bag", packSize: 49.5, packPrice: 7700 };
const BILL_PACK = { packs: 5, packName: "bag", packSize: 50, packCost: 7000 };

describe("documents without the new fields", () => {
    test("an old product loads, saves and updates without gaining any", async () => {
        const { insertedId } = await Item.collection.insertOne(item({ isActive: true }));
        const doc = await Item.findById(insertedId).select("+repacks");
        hasNone(doc.toObject(), ITEM);
        doc.name = "Sugar loose";
        await doc.save();
        await Item.findOneAndUpdate({ _id: insertedId }, { $set: { sellingPrice: 170 } }, { runValidators: true });
        const saved = await raw(Item, insertedId);
        assert.deepEqual([saved.name, saved.sellingPrice], ["Sugar loose", 170]);
        hasNone(saved, ITEM);
        hasNone(await raw(Item, (await Item.create(item()))._id), ITEM);
    });

    test("an old sale: the same, also when a return changes it", async () => {
        const { insertedId } = await Sale.collection.insertOne(sale());
        const doc = await Sale.findById(insertedId);
        hasNone(doc.toObject().items[0], SALE_LINE);
        doc.items[0].returnedQuantity = 1;
        await doc.save();
        for (const l of [(await raw(Sale, insertedId)).items[0], (await raw(Sale, (await Sale.create(sale()))._id)).items[0]]) {
            hasNone(l, SALE_LINE);
            hasNone(l.batchAllocations[0], ["value"]);
        }
    });

    test("an old bill: the same, also when it is undone (bills can't be saved again)", async () => {
        const { insertedId } = await Purchase.collection.insertOne(bill());
        hasNone((await Purchase.findById(insertedId)).toObject().lines[0], BILL_LINE);
        await Purchase.updateOne({ _id: insertedId }, { $inc: { reversedValue: 100 } });
        const saved = await raw(Purchase, insertedId);
        assert.equal(saved.reversedValue, 100);
        hasNone(saved.lines[0], BILL_LINE);
        hasNone((await raw(Purchase, (await Purchase.create(bill()))._id)).lines[0], BILL_LINE);
    });
});

describe("Item.pack", () => {
    test("every name; price only when given; replaced as a whole; $unset removes it", async () => {
        for (const name of PACK_NAMES) {
            const doc = await Item.create(item({ pack: { name, size: 49.5 } }));
            assert.deepEqual((await raw(Item, doc._id)).pack, { name, size: 49.5 });
        }
        const { _id } = await Item.create(item({ pack: { name: "bag", size: 50, price: 7700 } }));
        assert.deepEqual((await raw(Item, _id)).pack, { name: "bag", size: 50, price: 7700 });
        await Item.findOneAndUpdate({ _id }, { $set: { pack: { name: "carton", size: 24 } } }, { runValidators: true });
        assert.deepEqual((await raw(Item, _id)).pack, { name: "carton", size: 24 });
        await Item.findOneAndUpdate({ _id }, { $unset: { pack: 1 } }, { runValidators: true });
        hasNone(await raw(Item, _id), ["pack"]);
    });

    test("wrong values are refused, on create and on update", async () => {
        const { _id } = await Item.create(item());
        for (const pack of [
            {}, { name: "bag" }, { size: 50 }, { name: "sack", size: 50 }, { name: "bag", size: 0 },
            { name: "bag", size: -1 }, { name: "bag", size: "x" }, { name: "bag", size: 50, price: -1 },
        ]) {
            await assert.rejects(Item.create(item({ pack })), /pack/, JSON.stringify(pack));
            await assert.rejects(Item.findOneAndUpdate({ _id }, { $set: { pack } }, { runValidators: true }), JSON.stringify(pack));
        }
        hasNone(await raw(Item, _id), ["pack"]);
    });
});

describe("sale and bill lines", () => {
    test("amount, bags and the cost of a lot are kept as sent", async () => {
        const doc = await Sale.create(sale({ amount: 50, ...SALE_PACK, batchAllocations: [lot({ value: 36.46 }), lot({ value: 0 })] }));
        const [l] = (await raw(Sale, doc._id)).items;
        assert.deepEqual(Object.fromEntries(SALE_LINE.map((f) => [f, l[f]])), { amount: 50, ...SALE_PACK });
        assert.deepEqual(l.batchAllocations.map((a) => a.value), [36.46, 0]);

        const made = await Purchase.create(bill({ ...BILL_PACK, costPrice: 7000 / 48 }));
        const [b] = (await raw(Purchase, made._id)).lines;
        assert.deepEqual(Object.fromEntries(BILL_LINE.map((f) => [f, b[f]])), BILL_PACK);
        assert.equal(b.costPrice, 7000 / 48, "the full cost, not rounded");
    });

    test("wrong values are refused", async () => {
        for (const wrong of [{ amount: -1 }, { packs: 0 }, { packs: 1.5 }, { packSize: 0 }, { packPrice: -1 }, { batchAllocations: [lot({ value: -1 })] }]) {
            await assert.rejects(Sale.create(sale(wrong)), /items\.0/, JSON.stringify(wrong));
        }
        for (const wrong of [{ packs: 0 }, { packs: 1.5 }, { packSize: 0 }, { packCost: -1 }]) {
            await assert.rejects(Purchase.create(bill(wrong)), /lines\.0/, JSON.stringify(wrong));
        }
    });

    test("without cost rights: the lot cost is gone, amount and bag price stay", () => {
        const [l] = stripSaleCost(sale({ amount: 50, ...SALE_PACK, batchAllocations: [lot({ value: 36.46 })] })).items;
        hasNone(l, ["batchAllocations", "costPriceAtSale"]);
        assert.deepEqual([l.amount, l.packPrice], [50, 7700]);
    });
});

describe("repack", () => {
    test("the two movement types; their cost is hidden; an unknown type is refused", async () => {
        for (const type of ["repack_out", "repack_in"]) {
            const doc = await StockMovement.create(movement({ type, costPrice: 7000, value: 49000 }));
            const saved = await raw(StockMovement, doc._id);
            assert.deepEqual([saved.type, saved.value], [type, 49000]);
            hasNone(stripMovementCost(saved), ["costPrice", "value"]);
        }
        await assert.rejects(StockMovement.create(movement({ type: "repack" })), /type/);
    });

    const run = (o = {}) => ({
        _id: oid(), at: new Date(), by: oid(), toItemId: oid(), size: 50,
        branches: [{ branchId: oid(), quantity: 7, value: 49000 }], clientRequestId: "k", clientRequestHash: "h", ...o,
    });
    const add = (_id, r, session = null) => Item.updateOne(
        { _id }, { $push: { repacks: { $each: [r], $slice: -REPACKS_KEPT } }, $set: { isActive: false } }, { session },
    );

    test("runs are hidden unless asked for, survive a save, and only the newest are kept", async () => {
        const { _id } = await Item.create(item({ unit: "bag" }));
        const first = run({ clientRequestId: "k0" });
        await add(_id, first);
        assert.deepEqual((await raw(Item, _id)).repacks[0], first, "stored as given");
        for (let i = 1; i <= REPACKS_KEPT; i += 1) await add(_id, run({ clientRequestId: `k${i}` }));

        const doc = await Item.findById(_id);
        hasNone(doc.toObject(), ["repacks"]);
        hasNone(await Item.findById(_id).lean(), ["repacks"]);
        hasNone(await Item.findOneAndUpdate({ _id }, { $set: { name: "Old bag" } }, { returnDocument: "after", lean: true }), ["repacks"]);
        doc.name = "Sugar bag";
        await doc.save();
        const { repacks } = await Item.findById(_id).select("+repacks").lean();
        assert.deepEqual(repacks.map((r) => r.clientRequestId), Array.from({ length: REPACKS_KEPT }, (_, i) => `k${i + 1}`));
    });

    test("the same key at the same time runs once, without an index", async () => {
        const { _id } = await Item.create(item({ unit: "bag" }));
        const find = async (session) => {
            const doc = await Item.findById(_id).select("+repacks").session(session).lean();
            const saved = doc.repacks?.find((r) => r.clientRequestId === "same");
            return saved ? { id: String(saved._id), replayed: true } : null;
        };
        const go = () => saveOnce({ key: "same", find, run: async (session) => {
            const r = run({ clientRequestId: "same" });
            await add(_id, r, session);
            return { id: String(r._id) };
        } });
        const answers = await Promise.all([go(), go(), go(), go()]);
        assert.equal(answers.filter((a) => !a.replayed).length, 1);
        assert.equal(new Set(answers.map((a) => a.id)).size, 1);
        assert.equal((await raw(Item, _id)).repacks.length, 1);
    });
});

test("no new index: migrate:indexes has nothing to create or drop", async () => {
    assert.deepEqual((await migrationPlan()).flatMap((p) => [...p.create, ...p.drop]), []);
});
