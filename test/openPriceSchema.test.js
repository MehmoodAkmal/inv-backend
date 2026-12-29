// Open price, Step 1 (Database): the optional fields on Item and on the sale
// line, the price_low review reason, and the query for products without a price.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Item from "../src/Schemas/item.js";
import Sale from "../src/Schemas/sale.js";
import { migrationPlan } from "../src/db/migrationPlan.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const SHOP_INDEX = "organizationId_1_categoryId_1";
const ITEM_FIELDS = ["openPrice", "minPrice"];
const LINE_FIELDS = ["usualPrice", "lowestPrice"];

const item = (overrides = {}) => ({
    organizationId: org, categoryId: oid(), name: "DAP 50kg", unit: "bag", costPrice: 1000, sellingPrice: 1200, ...overrides,
});
const line = (overrides = {}) => ({
    itemId: oid(), itemName: "DAP 50kg", quantity: 1, sellingPrice: 1100, costPriceAtSale: 1000, lineTotal: 1100, ...overrides,
});
const sale = (overrides = {}) => ({
    organizationId: org, branchId: oid(), paymentType: "cash", items: [line()],
    subtotal: 1100, totalAmount: 1100, amountPaid: 1100, createdBy: oid(), ...overrides,
});
const raw = (model, _id) => model.collection.findOne({ _id });
const hasNone = (doc, fields) => { for (const f of fields) assert.equal(f in doc, false, f); };

/** Every stage of a winning plan, outermost first. */
function stages(plan) {
    if (!plan) return [];
    return [plan, ...stages(plan.inputStage), ...(plan.inputStages ?? []).flatMap(stages)];
}

describe("Item.openPrice and Item.minPrice", () => {
    test("a fixed and a daily product store neither field, also after an edit", async () => {
        for (const overrides of [{}, { dailyRate: true, rateDay: "2026-12-29" }]) {
            const doc = await Item.create(item(overrides));
            const loaded = await Item.findById(doc._id);
            loaded.sellingPrice = 1250;
            await loaded.save();
            const r = await raw(Item, doc._id);
            assert.equal(r.sellingPrice, 1250);
            hasNone(r, ITEM_FIELDS);
        }
    });

    test("an old product (inserted raw) reads back without them, and a save adds nothing", async () => {
        const { insertedId } = await Item.collection.insertOne(item({ isActive: true }));
        const doc = await Item.findById(insertedId);
        hasNone(doc.toObject(), ITEM_FIELDS);
        hasNone(await Item.findById(insertedId).lean(), ITEM_FIELDS);
        doc.name = "DAP";
        await doc.save();
        hasNone(await raw(Item, insertedId), ITEM_FIELDS);
    });

    test("an open product keeps both, and may have no usual price (0)", async () => {
        const doc = await Item.create(item({ openPrice: true, minPrice: 1050, sellingPrice: 0 }));
        const r = await raw(Item, doc._id);
        assert.deepEqual([r.openPrice, r.minPrice, r.sellingPrice], [true, 1050, 0]);
    });

    test("the lowest price can't be negative, and $unset removes both fields", async () => {
        await assert.rejects(Item.create(item({ openPrice: true, minPrice: -1 })), /minPrice/);
        const doc = await Item.create(item({ openPrice: true, minPrice: 1050 }));
        await Item.updateOne({ _id: doc._id }, { $unset: { openPrice: 1, minPrice: 1 } });
        hasNone(await raw(Item, doc._id), ITEM_FIELDS);
    });
});

describe("Sale line usualPrice and lowestPrice", () => {
    test("a normal sale stores neither field", async () => {
        const doc = await Sale.create(sale());
        hasNone((await raw(Sale, doc._id)).items[0], LINE_FIELDS);
    });

    test("an old sale (inserted raw) reads back without them, and a save adds nothing", async () => {
        const { insertedId } = await Sale.collection.insertOne(sale({ items: [{ _id: oid(), ...line() }] }));
        const doc = await Sale.findById(insertedId);
        hasNone(doc.toObject().items[0], LINE_FIELDS);
        hasNone((await Sale.findById(insertedId).lean()).items[0], LINE_FIELDS);
        doc.note = "checked";
        await doc.save();
        hasNone((await raw(Sale, insertedId)).items[0], LINE_FIELDS);
    });

    test("an open line keeps them; a line without a usual price has none", async () => {
        const doc = await Sale.create(sale({
            items: [line({ usualPrice: 1200, lowestPrice: 1150 }), line()], subtotal: 2200, totalAmount: 2200, amountPaid: 2200,
        }));
        const [open, other] = (await raw(Sale, doc._id)).items;
        assert.deepEqual([open.usualPrice, open.lowestPrice], [1200, 1150]);
        hasNone(other, LINE_FIELDS);
    });

    test("price_low is a review reason, unknown reasons are still refused", async () => {
        const doc = await Sale.create(sale({ offline: true, needsReview: true, reviewStatus: "pending", reviewReasons: ["below_cost", "price_low"] }));
        assert.deepEqual((await raw(Sale, doc._id)).reviewReasons, ["below_cost", "price_low"]);
        await assert.rejects(Sale.create(sale({ reviewReasons: ["price_odd"] })), /reviewReasons/);
    });
});

describe("no new index", () => {
    test("open products without a price: found through the shop index, reads this shop only", async () => {
        const shop = oid();
        const rows = [shop, oid()].flatMap((organizationId) => [
            ...Array.from({ length: 300 }, (_, i) => item({ organizationId, name: `Fixed ${i}` })),
            ...Array.from({ length: 20 }, (_, i) => item({ organizationId, name: `Daily ${i}`, dailyRate: true })),
            ...Array.from({ length: 10 }, (_, i) => item({ organizationId, name: `Open ${i}`, openPrice: true })),
            ...Array.from({ length: 5 }, (_, i) => item({ organizationId, name: `No price ${i}`, openPrice: true, sellingPrice: 0 })),
            item({ organizationId, name: "Fixed at 0", sellingPrice: 0 }),
        ]);
        await Item.collection.insertMany(rows);

        const ex = await Item.find({ organizationId: shop, openPrice: true, sellingPrice: 0 }).select("_id").lean().explain("executionStats");
        const all = stages(ex.queryPlanner.winningPlan.queryPlan ?? ex.queryPlanner.winningPlan);
        assert.deepEqual(all.map((s) => s.indexName).filter(Boolean), [SHOP_INDEX]);
        assert.equal(all.some((s) => s.stage === "COLLSCAN"), false);
        const { nReturned, totalKeysExamined, totalDocsExamined } = ex.executionStats;
        assert.deepEqual({ nReturned, totalKeysExamined, totalDocsExamined }, { nReturned: 5, totalKeysExamined: 336, totalDocsExamined: 336 });

        // The catalog reads the ids with distinct(): the same plan.
        const d = await mongoose.connection.db.command({
            explain: { distinct: Item.collection.collectionName, key: "_id", query: { organizationId: shop, openPrice: true, sellingPrice: 0 } },
            verbosity: "executionStats",
        });
        const plan = stages(d.queryPlanner.winningPlan.queryPlan ?? d.queryPlanner.winningPlan);
        assert.deepEqual(plan.map((s) => s.indexName).filter(Boolean), [SHOP_INDEX]);
        assert.equal(d.executionStats.totalDocsExamined, 336);
    });

    test("migrate:indexes has nothing to create or drop", async () => {
        assert.deepEqual((await migrationPlan()).flatMap((p) => [...p.create, ...p.drop]), []);
    });
});
