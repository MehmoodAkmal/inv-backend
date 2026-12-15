// Category names release (Database): name helpers, Category.nameKey hooks,
// the partial unique index, the index migration plan and the backfill.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Category from "../src/Schemas/category.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";
import { categoryNameKey, normalizeCategoryName, splitCategoryNames } from "../src/utils/categoryName.js";
import { planCategoryKeys, backfillCategoryKeys, describeTarget } from "../src/db/backfillCategoryKeys.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const raw = (_id) => Category.collection.findOne({ _id });
const NEW_INDEX = "organizationId_1_nameKey_1";
const OLD_INDEX = "organizationId_1_name_1";
const ORG_INDEX = "organizationId_1";

describe("categoryName utils", () => {
    test("categoryNameKey trims, collapses spaces and lower-cases", () => {
        assert.equal(categoryNameKey("  General   Store "), "general store");
        assert.equal(categoryNameKey("GENERAL"), "general");
        assert.equal(categoryNameKey("Tab\tand\nnew line"), "tab and new line");
        assert.equal(categoryNameKey("   "), undefined);
        assert.equal(categoryNameKey(""), undefined);
        assert.equal(categoryNameKey(null), undefined);
        assert.equal(categoryNameKey(42), undefined);
    });

    test("normalizeCategoryName title-cases word starts only", () => {
        assert.equal(normalizeCategoryName("farmer's choice"), "Farmer's Choice");
        assert.equal(normalizeCategoryName("DAP"), "DAP");
        assert.equal(normalizeCategoryName("npk  fertilizer"), "Npk Fertilizer");
        assert.equal(normalizeCategoryName("  seeds   (hybrid)/maize-wheat "), "Seeds (Hybrid)/Maize-Wheat");
        assert.equal(normalizeCategoryName("iPhone"), "IPhone");
        assert.equal(normalizeCategoryName("2kg bags"), "2kg Bags");
        assert.equal(normalizeCategoryName("بیج"), "بیج");
        assert.equal(normalizeCategoryName(""), "");
        assert.equal(normalizeCategoryName(undefined), undefined);
    });

    test("splitCategoryNames splits on , and ، drops empties and case-insensitive repeats", () => {
        assert.deepEqual(splitCategoryNames("Seeds, Fertilizer"), ["Seeds", "Fertilizer"]);
        assert.deepEqual(splitCategoryNames("بیج، کھاد,Tools"), ["بیج", "کھاد", "Tools"]);
        assert.deepEqual(splitCategoryNames(" seeds ,, SEEDS ,  Seeds  , ,"), ["seeds"]);
        assert.deepEqual(splitCategoryNames("Hybrid   Seeds,hybrid seeds"), ["Hybrid Seeds"]);
        assert.deepEqual(splitCategoryNames("Single"), ["Single"]);
        assert.deepEqual(splitCategoryNames(" , ، "), []);
        assert.deepEqual(splitCategoryNames(null), []);
    });
});

describe("Category.nameKey hooks", () => {
    test("create sets nameKey from the trimmed name", async () => {
        const doc = await Category.create({ organizationId: oid(), name: "  Hybrid   Seeds " });
        const r = await raw(doc._id);
        assert.equal(r.name, "Hybrid   Seeds");
        assert.equal(r.nameKey, "hybrid seeds");
    });

    test("insertMany runs pre('validate') and sets nameKey on every doc", async () => {
        const org = oid();
        const docs = await Category.insertMany([
            { organizationId: org, name: "Seeds" },
            { organizationId: org, name: "FERTILIZER" },
        ]);
        assert.deepEqual((await Promise.all(docs.map((d) => raw(d._id)))).map((r) => r.nameKey), ["seeds", "fertilizer"]);
    });

    test("insertMany ordered:false: E11000 for the duplicate, the rest are inserted", async () => {
        const org = oid();
        await Category.create({ organizationId: org, name: "Tools" });
        await assert.rejects(
            Category.insertMany(
                [{ organizationId: org, name: "TOOLS" }, { organizationId: org, name: "Pipes" }],
                { ordered: false },
            ),
            (err) => {
                assert.equal(err.code, 11000);
                assert.equal(err.insertedDocs.length, 1);
                assert.equal(err.insertedDocs[0].name, "Pipes");
                return true;
            },
        );
    });

    test("save() after a rename recomputes nameKey", async () => {
        const doc = await Category.create({ organizationId: oid(), name: "Seeds" });
        doc.name = "Garden Seeds";
        await doc.save();
        assert.equal((await raw(doc._id)).nameKey, "garden seeds");
    });

    test("findByIdAndUpdate / updateOne with a new name also set nameKey", async () => {
        const doc = await Category.create({ organizationId: oid(), name: "Seeds" });
        await Category.findByIdAndUpdate(doc._id, { $set: { name: "Bulk Seeds" } }, { runValidators: true });
        assert.equal((await raw(doc._id)).nameKey, "bulk seeds");
        await Category.updateOne({ _id: doc._id }, { name: "Seeds  X" });
        assert.equal((await raw(doc._id)).nameKey, "seeds x");
        await Category.updateOne({ _id: doc._id }, { $set: { isActive: false } });
        assert.equal((await raw(doc._id)).nameKey, "seeds x");
    });

    test("unique per org, ignoring case and spaces; other orgs may reuse; inactive still blocks", async () => {
        const orgA = oid();
        const orgB = oid();
        const first = await Category.create({ organizationId: orgA, name: "General" });
        await assert.rejects(Category.create({ organizationId: orgA, name: "GENERAL" }), { code: 11000 });
        await assert.rejects(Category.create({ organizationId: orgA, name: " general " }), { code: 11000 });
        await Category.create({ organizationId: orgB, name: "general" });
        await Category.updateOne({ _id: first._id }, { $set: { isActive: false } });
        await assert.rejects(Category.create({ organizationId: orgA, name: "General" }), { code: 11000 });
    });

    test("rows without nameKey are outside the partial index (many allowed per org)", async () => {
        const org = oid();
        await Category.collection.insertMany([
            { organizationId: org, name: "Old A", isActive: true },
            { organizationId: org, name: "Old B", isActive: true },
        ]);
        assert.equal(await Category.countDocuments({ organizationId: org, nameKey: { $exists: false } }), 2);
    });

    test("duplicate lookups (equality and $in on nameKey) use the new index, no COLLSCAN", async () => {
        const org = oid();
        await Category.create({ organizationId: org, name: "Seeds" });
        for (const nameKey of ["seeds", { $in: ["seeds", "tools"] }]) {
            const exp = await Category.find({ organizationId: org, nameKey })
                .select("name nameKey isActive").lean().explain("queryPlanner");
            const plan = JSON.stringify(exp.queryPlanner.winningPlan);
            assert.match(plan, new RegExp(NEW_INDEX));
            assert.doesNotMatch(plan, /COLLSCAN/);
        }
    });

    test("GET-style find({ organizationId[, isActive] }) sorted by nameKey uses an index, no COLLSCAN", async () => {
        const org = oid();
        await Category.insertMany([{ organizationId: org, name: "B" }, { organizationId: org, name: "A" }]);
        for (const filter of [{ organizationId: org }, { organizationId: org, isActive: true }]) {
            const exp = await Category.find(filter).sort({ nameKey: 1, name: 1 }).lean().explain("queryPlanner");
            const plan = JSON.stringify(exp.queryPlanner.winningPlan);
            assert.match(plan, /IXSCAN/);
            assert.doesNotMatch(plan, /COLLSCAN/);
        }
    });

    test("a rename to a blank key through an update query unsets nameKey (never null)", async () => {
        const doc = await Category.create({ organizationId: oid(), name: "Seeds" });
        await Category.updateOne({ _id: doc._id }, { $set: { name: "   " } });
        const r = await raw(doc._id);
        assert.equal("nameKey" in r, false);
    });
});

describe("index migration plan", () => {
    test("Category is in INDEX_MODELS once", () => {
        assert.ok(INDEX_MODELS.includes(Category));
        assert.equal(new Set(INDEX_MODELS).size, INDEX_MODELS.length);
    });

    test("schema indexes: new partial unique, no old name index", () => {
        const specs = Category.schema.indexes();
        assert.deepEqual(specs, [
            [
                { organizationId: 1, nameKey: 1 },
                { unique: true, partialFilterExpression: { nameKey: { $exists: true } } },
            ],
            [{ organizationId: 1 }, {}],
        ]);
    });

    test("production-like DB (old index only): plan creates nameKey index and drops the old one", async () => {
        await Category.collection.dropIndex(NEW_INDEX);
        await Category.collection.dropIndex(ORG_INDEX);
        await Category.collection.createIndex({ organizationId: 1, name: 1 }, { unique: true });

        const plan = await indexPlan();
        const toCreate = plan.flatMap((p) => p.toCreate.map((spec) => ({ model: p.model, spec })));
        const toDrop = plan.flatMap((p) => p.toDrop.map((name) => ({ model: p.model, name })));
        assert.deepEqual(toDrop, [{ model: "Category", name: OLD_INDEX }]);
        assert.equal(toCreate.length, 2, JSON.stringify(toCreate));
        assert.ok(toCreate.every((c) => c.model === "Category"));
        assert.deepEqual(toCreate.map((c) => c.spec), [{ organizationId: 1, nameKey: 1 }, { organizationId: 1 }]);

        // Backfill first (as the owner will), then sync: the index builds and the plan is empty.
        await backfillCategoryKeys();
        const dropped = await Category.syncIndexes();
        assert.deepEqual(dropped, [OLD_INDEX]);
        const names = (await Category.collection.indexes()).map((i) => i.name).sort();
        assert.deepEqual(names, ["_id_", ORG_INDEX, NEW_INDEX].sort());
        for (const p of await indexPlan()) {
            assert.deepEqual({ toCreate: p.toCreate, toDrop: p.toDrop }, { toCreate: [], toDrop: [] }, p.model);
        }
    });
});

describe("backfill grouping (pure)", () => {
    const orgA = oid();
    const orgB = oid();
    const at = (iso) => new Date(iso);

    test("sets keys, keeps correct ones, never merges collisions", () => {
        const ok = { _id: oid(), organizationId: orgA, name: "Tools", nameKey: "tools", isActive: true, createdAt: at("2026-01-01") };
        const oldInactive = { _id: oid(), organizationId: orgA, name: "Seeds", isActive: false, createdAt: at("2025-01-01") };
        const newerActive = { _id: oid(), organizationId: orgA, name: "SEEDS ", isActive: true, createdAt: at("2026-03-01") };
        const oldestActive = { _id: oid(), organizationId: orgA, name: "seeds", isActive: true, createdAt: at("2025-06-01") };
        const otherOrg = { _id: oid(), organizationId: orgB, name: "Seeds", isActive: true, createdAt: at("2026-01-01") };

        const plan = planCategoryKeys([ok, oldInactive, newerActive, oldestActive, otherOrg]);
        assert.equal(plan.unchanged, 3); // ok + the two losers that have no key
        assert.deepEqual(plan.set.map((s) => [String(s._id), s.nameKey]).sort(), [
            [String(oldestActive._id), "seeds"], [String(otherOrg._id), "seeds"],
        ].sort());
        assert.deepEqual(plan.unset, []);
        assert.equal(plan.collisions.length, 1);
        const [c] = plan.collisions;
        assert.equal(c.nameKey, "seeds");
        assert.equal(String(c.organizationId), String(orgA));
        assert.equal(String(c.kept._id), String(oldestActive._id));
        assert.deepEqual(c.others.map((o) => String(o._id)).sort(), [String(oldInactive._id), String(newerActive._id)].sort());
    });

    test("all inactive: the oldest wins; createdAt missing falls back to the _id time", () => {
        const older = { _id: mongoose.Types.ObjectId.createFromTime(Math.floor(Date.UTC(2024, 0, 1) / 1000)), organizationId: orgA, name: "Pipes", isActive: false };
        const newer = { _id: oid(), organizationId: orgA, name: "pipes", isActive: false };
        const plan = planCategoryKeys([newer, older]);
        assert.equal(String(plan.collisions[0].kept._id), String(older._id));
        assert.deepEqual(plan.set.map((s) => String(s._id)), [String(older._id)]);
    });

    test("a loser holding the key is cleared, and $unset ops come before $set ops", () => {
        const holder = { _id: oid(), organizationId: orgA, name: "fertilizer", nameKey: "fertilizer", isActive: true, createdAt: at("2026-12-16") };
        const winner = { _id: oid(), organizationId: orgA, name: "Fertilizer", isActive: true, createdAt: at("2025-01-01") };
        const stale = { _id: oid(), organizationId: orgA, name: "Urea", nameKey: "old key", isActive: true, createdAt: at("2025-01-01") };
        const plan = planCategoryKeys([holder, winner, stale]);
        assert.deepEqual(plan.unset.map((u) => String(u._id)), [String(holder._id)]);
        assert.deepEqual(plan.set.map((s) => [String(s._id), s.nameKey]).sort(),
            [[String(winner._id), "fertilizer"], [String(stale._id), "urea"]].sort());
        const kinds = plan.ops.map((op) => Object.keys(op.updateOne.update)[0]);
        assert.deepEqual(kinds, ["$unset", "$set", "$set"]);
        // compare-and-set on the name that was read, scoped to the org
        for (const op of plan.ops) assert.deepEqual(Object.keys(op.updateOne.filter), ["_id", "organizationId", "name"]);
    });

    test("nothing to do on an already backfilled set; empty input is fine", () => {
        const a = { _id: oid(), organizationId: orgA, name: "A b", nameKey: "a b", isActive: true };
        assert.deepEqual(planCategoryKeys([a]).ops, []);
        assert.deepEqual(planCategoryKeys([]), { ops: [], set: [], unset: [], collisions: [], unchanged: 0 });
    });

    test("describeTarget: local vs remote, never shows credentials", () => {
        assert.equal(describeTarget("mongodb://127.0.0.1:27018/demo").isLocal, true);
        assert.equal(describeTarget("mongodb://localhost/demo").isLocal, true);
        const remote = describeTarget("mongodb+srv://user:secret@cluster0.example.net/prod?retryWrites=true");
        assert.equal(remote.isLocal, false);
        assert.equal(remote.host, "cluster0.example.net");
        assert.equal(remote.dbName, "prod");
        assert.doesNotMatch(JSON.stringify(remote), /secret/);
    });
});

describe("backfill on the in-memory DB", () => {
    test("dry run writes nothing; real run sets keys once; second run is a no-op", async () => {
        const org = oid();
        const ids = [oid(), oid(), oid()];
        await Category.collection.insertMany([
            { _id: ids[0], organizationId: org, name: "Rice", isActive: true, createdAt: new Date("2025-01-01") },
            { _id: ids[1], organizationId: org, name: "RICE", isActive: true, createdAt: new Date("2025-02-01") },
            { _id: ids[2], organizationId: org, name: "Sugar", isActive: false, createdAt: new Date("2025-01-01") },
        ]);

        const dry = await backfillCategoryKeys({ dryRun: true });
        assert.equal(dry.result, null);
        assert.ok(dry.set.some((s) => String(s._id) === String(ids[0])));
        assert.equal((await raw(ids[0])).nameKey, undefined);

        const real = await backfillCategoryKeys();
        assert.ok(real.result.modifiedCount >= 2);
        assert.equal((await raw(ids[0])).nameKey, "rice");
        assert.equal((await raw(ids[1])).nameKey, undefined);
        assert.equal((await raw(ids[2])).nameKey, "sugar");
        const col = real.collisions.find((c) => String(c.organizationId) === String(org));
        assert.equal(String(col.kept._id), String(ids[0]));
        assert.deepEqual(col.others.map((o) => o.name), ["RICE"]);

        const again = await backfillCategoryKeys();
        assert.deepEqual(again.ops, []);
        assert.equal(again.result, null);
    });
});
