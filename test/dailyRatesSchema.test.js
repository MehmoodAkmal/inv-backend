// Daily rates, Step 1 (Database): the two optional Item fields, the RateSheet
// history, their indexes and the migration plan.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Item from "../src/Schemas/item.js";
import RateSheet, { RATE_SHEET_MAX_LINES } from "../src/Schemas/rateSheet.js";
import { INDEX_MODELS } from "../src/db/indexModels.js";
import { migrationPlan } from "../src/db/migrationPlan.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const ITEM_INDEX = "organizationId_1_name_1";
const SHEET_INDEX = "organizationId_1_createdAt_-1";

const item = (overrides = {}) => ({
    organizationId: org, categoryId: oid(), name: "Tomato", unit: "kg", costPrice: 200, sellingPrice: 180, ...overrides,
});
const line = (overrides = {}) => ({ itemId: oid(), itemName: "Tomato", rate: 190, previousRate: 180, ...overrides });
const sheet = (overrides = {}) => ({
    organizationId: org, day: "2026-12-29", createdBy: oid(), lines: [line()], ...overrides,
});
const raw = (model, _id) => model.collection.findOne({ _id });

/** Every stage of a winning plan, outermost first. */
function stages(plan) {
    if (!plan) return [];
    return [plan, ...stages(plan.inputStage), ...(plan.inputStages ?? []).flatMap(stages)];
}
async function explained(query) {
    const ex = await query.explain("executionStats");
    const all = stages(ex.queryPlanner.winningPlan.queryPlan ?? ex.queryPlanner.winningPlan);
    return {
        stages: all.map((s) => s.stage),
        indexes: all.map((s) => s.indexName).filter(Boolean),
        direction: all.find((s) => s.stage === "IXSCAN")?.direction,
        ...ex.executionStats,
    };
}

describe("Item.dailyRate and Item.rateDay", () => {
    test("a fixed product stores neither field, also after an edit", async () => {
        const doc = await Item.create(item());
        const loaded = await Item.findById(doc._id);
        loaded.sellingPrice = 210;
        await loaded.save();
        const r = await raw(Item, doc._id);
        assert.equal(r.sellingPrice, 210);
        for (const f of ["dailyRate", "rateDay"]) assert.equal(f in r, false, f);
    });

    test("an old product (inserted raw) reads back without them", async () => {
        const { insertedId } = await Item.collection.insertOne(item({ isActive: true }));
        for (const doc of [await Item.findById(insertedId), await Item.findById(insertedId).lean()]) {
            assert.equal(doc.dailyRate, undefined);
            assert.equal(doc.rateDay, undefined);
        }
    });

    test("a daily product keeps both", async () => {
        const doc = await Item.create(item({ dailyRate: true, rateDay: "2026-12-29" }));
        const r = await raw(Item, doc._id);
        assert.equal(r.dailyRate, true);
        assert.equal(r.rateDay, "2026-12-29");
    });
});

describe("RateSheet model", () => {
    test("stores the lines without their own ids, createdAt only", async () => {
        const itemId = oid();
        const doc = await RateSheet.create(sheet({ lines: [line({ itemId }), line({ previousRate: undefined })] }));
        const r = await raw(RateSheet, doc._id);
        assert.deepEqual(r.lines[0], { itemId, itemName: "Tomato", rate: 190, previousRate: 180 });
        assert.equal(r.lines[1].previousRate, null, "a new product has no previous rate");
        assert.ok(r.createdAt instanceof Date);
        assert.equal("updatedAt" in r, false);
    });

    test("validates the day, the required fields and the lines", async () => {
        const rejects = (overrides, re) => assert.rejects(RateSheet.create(sheet(overrides)), re);
        for (const day of ["2026-12-1", "2026-13-01", new Date().toISOString()]) await rejects({ day }, /YYYY-MM-DD/);
        for (const f of ["organizationId", "day", "createdBy"]) await rejects({ [f]: undefined }, new RegExp(f));
        for (const f of ["itemId", "itemName", "rate"]) await rejects({ lines: [line({ [f]: undefined })] }, new RegExp(f));
        await rejects({ lines: [line({ rate: -1 })] }, /rate/);
        await rejects({ lines: [] }, /1 to 1000 lines/);
        await rejects({ lines: undefined }, /1 to 1000 lines/);
        await rejects({ lines: Array.from({ length: RATE_SHEET_MAX_LINES + 1 }, () => line()) }, /1 to 1000 lines/);
        await RateSheet.create(sheet({ lines: Array.from({ length: RATE_SHEET_MAX_LINES }, () => line()) }));
    });

    test("can be inserted in a transaction, and an abort leaves nothing", async () => {
        const organizationId = oid();
        const save = (fail) => mongoose.connection.transaction(async (session) => {
            await RateSheet.create([sheet({ organizationId })], { session });
            if (fail) throw new Error("stop");
        });
        await assert.rejects(save(true), /stop/);
        assert.equal(await RateSheet.countDocuments({ organizationId }), 0);
        await save(false);
        assert.equal(await RateSheet.countDocuments({ organizationId }), 1);
    });

    test("is immutable: every update and delete path throws", async () => {
        const doc = await RateSheet.create(sheet());
        const before = await raw(RateSheet, doc._id);
        const filter = { _id: doc._id };
        const set = { $set: { day: "2026-01-01" } };
        const blocked = [
            () => RateSheet.updateOne(filter, set),
            () => RateSheet.updateMany(filter, set),
            () => RateSheet.findOneAndUpdate(filter, set),
            () => RateSheet.findByIdAndUpdate(doc._id, set),
            () => RateSheet.replaceOne(filter, sheet()),
            () => RateSheet.findOneAndReplace(filter, sheet()),
            () => RateSheet.deleteOne(filter),
            () => RateSheet.deleteMany(filter),
            () => RateSheet.findOneAndDelete(filter),
            () => RateSheet.findByIdAndDelete(doc._id),
            () => doc.deleteOne(),
            async () => { const d = await RateSheet.findById(doc._id); d.lines[0].rate = 1; await d.save(); },
        ];
        for (const op of blocked) await assert.rejects(op(), /immutable/);
        assert.deepEqual(await raw(RateSheet, doc._id), before);
    });
});

describe("the queries use the new indexes", () => {
    const shop = oid(); // 300 fixed products, 40 active daily ones, 2 inactive daily ones
    const fixedShop = oid(); // 300 fixed products only
    const listQuery = (organizationId) => Item.find({ organizationId, dailyRate: true, isActive: true })
        .select("name unit costPrice sellingPrice rateDay").sort({ name: 1 }).lean();
    const start = Date.UTC(2026, 10, 1);

    before(async () => {
        const rows = [];
        for (const organizationId of [shop, fixedShop]) {
            for (let i = 0; i < 300; i++) rows.push(item({ organizationId, name: `Fixed ${i}`, isActive: true }));
        }
        for (let i = 0; i < 42; i++) {
            rows.push(item({ organizationId: shop, name: `Daily ${String(41 - i).padStart(2, "0")}`, dailyRate: true, isActive: i < 40 }));
        }
        rows.push(item({ organizationId: shop, name: "Switched off", dailyRate: false, isActive: true }));
        await Item.collection.insertMany(rows);
        await RateSheet.collection.insertMany([shop, fixedShop].flatMap((organizationId) =>
            Array.from({ length: 60 }, (_, d) => ({ ...sheet({ organizationId }), createdAt: new Date(start + d * 86400_000) }))));
    });

    test("GET /rates list: the partial index, already in name order, daily products only", async () => {
        const ex = await explained(listQuery(shop));
        assert.deepEqual(ex.indexes, [ITEM_INDEX]);
        assert.equal(ex.stages.includes("SORT"), false, "sorted by the index");
        assert.equal(ex.nReturned, 40);
        assert.equal(ex.totalKeysExamined, 42);
        assert.equal(ex.totalDocsExamined, 42);
        const names = (await listQuery(shop)).map((i) => i.name);
        assert.deepEqual(names, [...names].sort());
    });

    test("a shop without daily products: an empty lookup, no product is read", async () => {
        const ex = await explained(listQuery(fixedShop));
        assert.deepEqual(ex.indexes, [ITEM_INDEX]);
        assert.equal(ex.totalKeysExamined, 0);
        assert.equal(ex.totalDocsExamined, 0);
    });

    test("a list of all products does not use the partial index", async () => {
        const ex = await explained(Item.find({ organizationId: shop, isActive: true }).sort({ name: 1 }).lean());
        assert.equal(ex.indexes.includes(ITEM_INDEX), false);
        assert.equal(ex.nReturned, 340 + 1);
    });

    test("history: newest first and `before`, reads only one page", async () => {
        for (const filter of [{}, { createdAt: { $lt: new Date(start + 50 * 86400_000) } }]) {
            const ex = await explained(RateSheet.find({ organizationId: shop, ...filter }).sort({ createdAt: -1 }).limit(21).lean());
            assert.deepEqual(ex.indexes, [SHEET_INDEX]);
            assert.equal(ex.stages.includes("SORT"), false);
            assert.equal(ex.totalDocsExamined, 21);
        }
    });

    test("offline check: the sheets since a sale, oldest first, from the same index", async () => {
        const ex = await explained(RateSheet.find({ organizationId: shop, createdAt: { $gte: new Date(start + 55 * 86400_000) } }).sort({ createdAt: 1 }).lean());
        assert.deepEqual(ex.indexes, [SHEET_INDEX]);
        assert.equal(ex.direction, "backward");
        assert.equal(ex.stages.includes("SORT"), false);
        assert.equal(ex.totalDocsExamined, 5);
    });
});

describe("migrate:indexes plan on a database built before this step", () => {
    test("RateSheet is in the migration list once", () => {
        assert.equal(INDEX_MODELS.filter((m) => m === RateSheet).length, 1);
    });

    test("exactly the two new indexes, nothing dropped; the real run is then stable", async () => {
        await RateSheet.collection.drop();
        await Item.collection.dropIndex(ITEM_INDEX);

        const plan = await migrationPlan();
        assert.deepEqual(plan.flatMap((p) => p.drop), []);
        const plain = { unique: false, expires: false, duplicates: null };
        assert.deepEqual(plan.flatMap((p) => p.create.map((c) => ({ model: p.model, ...c }))), [
            { model: "Item", keys: { organizationId: 1, name: 1 }, where: { dailyRate: true }, ...plain },
            { model: "RateSheet", keys: { organizationId: 1, createdAt: -1 }, where: null, ...plain },
        ]);

        for (const model of [Item, RateSheet]) assert.deepEqual(await model.syncIndexes(), []);
        assert.deepEqual((await RateSheet.collection.indexes()).map((i) => i.name).sort(), ["_id_", SHEET_INDEX]);
        assert.deepEqual((await migrationPlan()).flatMap((p) => [...p.create, ...p.drop]), []);
    });
});
