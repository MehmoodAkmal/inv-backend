// Day close Phase 1, Step C (owner approval, late sales): schema, workflow
// hooks and index checks. Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import { addDays } from "../src/utils/period.js";
import DayClose from "../src/Schemas/dayClose.js";
import Sale from "../src/Schemas/sale.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const branchA = oid();
const branchB = oid();
const user = oid();
const owner = oid();
const WF = { dayCloseWorkflow: true };
const STEP_C_FIELDS = ["status", "decidedBy", "decidedAt", "decisionNote", "attempts"];
const PENDING_INDEX = "organizationId_1_status_1";
const UNIQUE_INDEX = "organizationId_1_branchId_1_date_1";

const base = (branchId, date, extra = {}) => ({
    organizationId: org, branchId, date,
    expectedCash: 1000, countedCash: 1000, difference: 0,
    breakdown: { cashSales: 1000, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: null },
    expensesIncluded: false, note: null, closedBy: user, closedAt: new Date(),
    ...extra,
});

function indexesUsed(plan, out = []) {
    if (!plan) return out;
    if (plan.indexName) out.push(plan.indexName);
    if (plan.inputStage) indexesUsed(plan.inputStage, out);
    for (const s of plan.inputStages || []) indexesUsed(s, out);
    return out;
}
function stages(plan, out = []) {
    if (!plan) return out;
    out.push(plan.stage);
    if (plan.inputStage) stages(plan.inputStage, out);
    for (const s of plan.inputStages || []) stages(s, out);
    return out;
}
const winningPlan = (ex) => ex.queryPlanner.winningPlan.queryPlan || ex.queryPlanner.winningPlan;
const ixscanOf = (plan) => (function find(p) { return p.stage === "IXSCAN" ? p : find(p.inputStage); })(plan);

describe("DayClose approval fields", () => {
    test("an old close (saved before Step C) stays without status / decision / attempts", async () => {
        const { insertedId } = await DayClose.collection.insertOne({ ...base(branchA, "2025-11-01"), createdAt: new Date(), updatedAt: new Date() });
        const hydrated = await DayClose.findById(insertedId);
        const obj = hydrated.toObject();
        for (const f of STEP_C_FIELDS) assert.equal(f in obj, false, `${f} not added on hydrate`);
        assert.equal(hydrated.isModified(), false);
        const lean = await DayClose.findById(insertedId).lean();
        for (const f of STEP_C_FIELDS) assert.equal(f in lean, false);
    });

    test("new close: nothing written unless given; status is validated", async () => {
        const plain = await DayClose.create(base(branchA, "2025-11-02"));
        const raw = await DayClose.collection.findOne({ _id: plain._id });
        for (const f of STEP_C_FIELDS) assert.equal(f in raw, false, `${f} not written`);

        const pending = await DayClose.create(base(branchA, "2025-11-03", { status: "pending" }));
        assert.equal((await DayClose.collection.findOne({ _id: pending._id })).status, "pending");

        await assert.rejects(DayClose.create(base(branchA, "2025-11-04", { status: "maybe" })), /status/);
    });
});

describe("immutability hooks with the dayCloseWorkflow option", () => {
    test("without the option every update and delete is blocked", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-01", { status: "pending" }));
        const id = doc._id;
        await assert.rejects(DayClose.updateOne({ _id: id }, { $set: { status: "approved" } }), /immutable/);
        await assert.rejects(DayClose.findOneAndUpdate({ _id: id }, { $set: { status: "approved" } }), /immutable/);
        await assert.rejects(DayClose.updateOne({ _id: id }, { $set: { status: "approved" } }, { dayCloseWorkflow: "yes" }), /immutable/);
        await assert.rejects(DayClose.findByIdAndUpdate(id, { status: "approved" }), /immutable/);
        doc.status = "approved";
        await assert.rejects(doc.save(), /immutable/);
        assert.equal((await DayClose.collection.findOne({ _id: id })).status, "pending");
    });

    test("updateMany, replace and delete stay blocked even with the option", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-02", { status: "pending" }));
        const id = doc._id;
        await assert.rejects(DayClose.updateMany({ _id: id }, { $set: { status: "approved" } }, WF), /immutable/);
        await assert.rejects(DayClose.replaceOne({ _id: id }, base(branchB, "2025-10-02"), WF), /immutable/);
        await assert.rejects(DayClose.findOneAndReplace({ _id: id }, base(branchB, "2025-10-02"), WF), /immutable/);
        await assert.rejects(DayClose.deleteOne({ _id: id }).setOptions(WF), /immutable/);
        await assert.rejects(DayClose.deleteMany({ _id: id }).setOptions(WF), /immutable/);
        await assert.rejects(DayClose.findOneAndDelete({ _id: id }, WF), /immutable/);
        await assert.rejects(DayClose.findByIdAndDelete(id, WF), /immutable/);
        assert.ok(await DayClose.collection.findOne({ _id: id, status: "pending" }));
    });

    test("approve with compare-and-set: first call wins, the second matches nothing", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-03", { status: "pending" }));
        const decidedAt = new Date();
        const approve = () => DayClose.updateOne(
            { _id: doc._id, status: "pending" },
            { $set: { status: "approved", decidedBy: owner, decidedAt, decisionNote: "ok" } },
            WF,
        );
        assert.equal((await approve()).modifiedCount, 1);
        assert.equal((await approve()).modifiedCount, 0);
        const raw = await DayClose.collection.findOne({ _id: doc._id });
        assert.equal(raw.status, "approved");
        assert.ok(raw.decidedBy instanceof mongoose.Types.ObjectId); // cast to ObjectId, not a string
        assert.ok(raw.decidedBy.equals(owner));
        assert.ok(raw.decidedAt instanceof Date);
        assert.equal(raw.decisionNote, "ok");
        // Untouched figures
        assert.equal(raw.countedCash, 1000);
        assert.equal(raw.date, "2025-10-03");
    });

    test("findOneAndUpdate (reject) works with the option and returns the new doc", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-04", { status: "pending" }));
        const res = await DayClose.findOneAndUpdate(
            { _id: doc._id, status: "pending" },
            { $set: { status: "rejected", decidedBy: owner, decidedAt: new Date(), decisionNote: "count again" } },
            { ...WF, returnDocument: "after", projection: { status: 1, decisionNote: 1 } },
        ).lean();
        assert.equal(res.status, "rejected");
        assert.equal(res.decisionNote, "count again");
    });

    test("a workflow update touching a non-allowed field is blocked and writes nothing", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-05", { status: "pending" }));
        const id = doc._id;
        for (const update of [
            { $set: { status: "approved", organizationId: oid() } },
            { $set: { status: "approved", branchId: oid() } },
            { $set: { status: "approved", date: "2025-10-06" } },
            { $set: { "organizationId.x": 1 } },
            { status: "approved", date: "2025-10-06" },          // bare fields → $set
            { $unset: { note: 1 } },
            { $inc: { countedCash: 1 } },
            { $rename: { note: "x" } },
            { $setOnInsert: { status: "approved" } },
            { $push: { note: "x" } },
            { $set: { attempts: [] } },                          // history is append-only
            { $set: { "attempts.0.countedCash": 5 } },
            { $set: { status: "approved" }, $currentDate: { date: true } },
        ]) {
            await assert.rejects(DayClose.updateOne({ _id: id }, update, WF), /immutable/, JSON.stringify(update));
        }
        // Pipeline updates: Mongoose 9 refuses them unless updatePipeline is set; with it, our hook blocks them.
        await assert.rejects(async () => DayClose.updateOne({ _id: id }, [{ $set: { status: "approved" } }], WF), /updatePipeline/);
        await assert.rejects(async () => DayClose.updateOne({ _id: id }, [{ $set: { status: "approved" } }], { ...WF, updatePipeline: true }), /immutable/);
        const raw = await DayClose.collection.findOne({ _id: id });
        assert.equal(raw.status, "pending");
        assert.ok(raw.organizationId.equals(org));
        assert.equal(raw.date, "2025-10-05");

        // createdAt: Mongoose's timestamps hook strips it from $set before our hook
        // runs (only updatedAt is left), so it can never change either.
        await DayClose.updateOne({ _id: id }, { $set: { createdAt: new Date(0) } }, WF);
        const after = await DayClose.collection.findOne({ _id: id });
        assert.equal(after.createdAt.getTime(), raw.createdAt.getTime());
    });

    test("a workflow update must target one close by _id and may not upsert", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-07", { status: "pending" }));
        await assert.rejects(DayClose.updateOne({ organizationId: org, branchId: branchB, date: "2025-10-07" }, { $set: { status: "approved" } }, WF), /immutable/);
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { status: "approved" } }, { ...WF, upsert: true }), /immutable/);
        await assert.rejects(DayClose.updateOne({ _id: oid() }, { $set: { status: "approved" } }, { ...WF, upsert: true }), /immutable/);
        assert.equal(await DayClose.countDocuments({ organizationId: org, date: "2025-10-07" }), 1);
    });

    test("update validators always run on workflow updates", async () => {
        const doc = await DayClose.create(base(branchB, "2025-10-08", { status: "pending" }));
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { status: "done" } }, WF), /status/);
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { countedCash: -1 } }, WF), /countedCash/);
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { openingFrom: "8/10/2025" } }, WF), /openingFrom/);
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $push: { attempts: { status: "nope" } } }, WF), /status/);
        assert.equal((await DayClose.collection.findOne({ _id: doc._id })).status, "pending");
    });

    test("re-close after reject (in a transaction): old figures go into attempts[], new figures replace them", async () => {
        const first = await DayClose.create(base(branchA, "2025-10-09", {
            status: "pending", countedCash: 900, difference: -100, note: "short",
            openingCash: 0, leftInDrawer: 500, handedOver: 400,
            denominations: { counts: { 500: 1, 100: 4 }, coins: 0 },
        }));
        const rejectedAt = new Date();
        await DayClose.updateOne(
            { _id: first._id, status: "pending" },
            { $set: { status: "rejected", decidedBy: owner, decidedAt: rejectedAt, decisionNote: "count again" } },
            WF,
        );

        const old = await DayClose.findById(first._id).lean();
        const snapshot = {
            expectedCash: old.expectedCash, countedCash: old.countedCash, difference: old.difference,
            breakdown: old.breakdown, detail: old.detail, expensesIncluded: old.expensesIncluded,
            openingCash: old.openingCash, openingFrom: old.openingFrom, leftInDrawer: old.leftInDrawer,
            handedOver: old.handedOver, denominations: old.denominations, note: old.note,
            closedBy: old.closedBy, closedAt: old.closedAt,
            status: old.status, decidedBy: old.decidedBy, decidedAt: old.decidedAt, decisionNote: old.decisionNote,
        };
        const cashier2 = oid();
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const res = await DayClose.updateOne(
                    { _id: first._id, status: "rejected" },
                    {
                        $push: { attempts: snapshot },
                        $set: {
                            countedCash: 1000, expectedCash: 1000, difference: 0, note: null,
                            breakdown: { ...old.breakdown, cashSales: 1000 },
                            openingCash: 0, openingFrom: null, leftInDrawer: 600, handedOver: 400,
                            denominations: null, closedBy: cashier2, closedAt: new Date(),
                            status: "pending", decidedBy: null, decidedAt: null, decisionNote: null,
                        },
                    },
                    { ...WF, session },
                );
                assert.equal(res.modifiedCount, 1);
            });
        } finally {
            await session.endSession();
        }
        const raw = await DayClose.collection.findOne({ _id: first._id });
        assert.equal(raw.status, "pending");
        assert.equal(raw.countedCash, 1000);
        assert.equal(raw.leftInDrawer, 600);
        assert.equal(raw.decidedBy, null);
        assert.ok(raw.closedBy.equals(cashier2));
        assert.equal(raw.attempts.length, 1);
        const a = raw.attempts[0];
        assert.equal(a._id, undefined); // no per-attempt _id
        assert.equal(a.countedCash, 900);
        assert.equal(a.status, "rejected");
        assert.equal(a.decisionNote, "count again");
        assert.ok(a.decidedBy.equals(owner));
        assert.ok(a.closedBy.equals(user));
        assert.equal(a.closedAt.getTime(), old.closedAt.getTime());
        assert.deepEqual(a.denominations, { counts: { 500: 1, 100: 4 }, coins: 0 });
        // identity fields untouched
        assert.equal(raw.date, "2025-10-09");
        assert.ok(raw.branchId.equals(branchA));
        // still one close for that branch and day
        assert.equal(await DayClose.countDocuments({ organizationId: org, branchId: branchA, date: "2025-10-09" }), 1);
    });
});

describe("Sale: afterDayClose and the day_closed review reason", () => {
    test("normal sales don't store afterDayClose", () => {
        const sale = new Sale({});
        assert.equal("afterDayClose" in sale.toObject(), false);
        assert.equal("reviewReasons" in sale.toObject(), false);
    });

    test("day_closed is a valid review reason; unknown reasons still fail", () => {
        const ok = new Sale({ afterDayClose: true, needsReview: true, reviewReasons: ["day_closed", "short_stock"] });
        assert.equal(ok.validateSync()?.errors?.["reviewReasons.0"], undefined);
        assert.equal(ok.validateSync()?.errors?.afterDayClose, undefined);
        assert.equal(ok.afterDayClose, true);
        const bad = new Sale({ reviewReasons: ["late"] });
        assert.ok(bad.validateSync().errors["reviewReasons.0"]);
    });
});

describe("Step C query shapes use the right index", () => {
    const org = oid(); // own organization: earlier tests left pending closes in the shared one
    const pendingIds = [];
    before(async () => {
        // ~120 closes across 2 branches, a few pending / rejected, most approved or old (no status).
        const docs = [];
        for (let i = 0; i < 120; i++) {
            const date = addDays("2026-05-01", Math.floor(i / 2));
            const d = { ...base(i % 2 ? branchA : branchB, date), organizationId: org };
            if (i % 17 === 0) d.status = "pending";
            else if (i % 13 === 0) d.status = "rejected";
            else if (i % 3 === 0) d.status = "approved";
            docs.push(d);
        }
        // Another organization with pending closes (must not be read).
        const other = oid();
        for (let i = 0; i < 20; i++) docs.push({ ...base(branchA, addDays("2026-05-01", i)), organizationId: other, status: "pending" });
        const { insertedIds } = await DayClose.collection.insertMany(docs);
        docs.forEach((d, i) => { if (d.organizationId === org && d.status === "pending") pendingIds.push(insertedIds[i]); });
    });

    test("pending list {org, status: pending} sort date → partial index, reads only pending keys", async () => {
        const q = () => DayClose.find({ organizationId: org, status: "pending" })
            .sort({ date: 1 }).select("branchId date countedCash difference closedBy closedAt").limit(100).lean();
        const ex = await q().explain("executionStats");
        const plan = winningPlan(ex);
        const st = stages(plan);
        if (process.env.SHOW_EXPLAIN) console.log("pending list", JSON.stringify({ stages: st, n: ex.executionStats.nReturned, keys: ex.executionStats.totalKeysExamined, docs: ex.executionStats.totalDocsExamined }));
        assert.deepEqual(indexesUsed(plan), [PENDING_INDEX]);
        assert.ok(!st.includes("COLLSCAN"));
        const es = ex.executionStats;
        assert.equal(es.nReturned, pendingIds.length);
        assert.equal(es.totalKeysExamined, pendingIds.length);
        assert.equal(es.totalDocsExamined, pendingIds.length);

        const rows = await q();
        assert.equal(rows.length, pendingIds.length);
        assert.deepEqual(rows.map((r) => r.date), [...rows.map((r) => r.date)].sort());
    });

    test("late-sale check exists({org, branch, date, status ≠ rejected}) → unique index, one key", async () => {
        for (const [date, branch] of [["2026-05-10", branchA], ["2026-05-01", branchB], ["2099-01-01", branchA]]) {
            const filter = { organizationId: org, branchId: branch, date, status: { $ne: "rejected" } };
            const ex = await DayClose.exists(filter).explain("executionStats");
            const plan = winningPlan(ex);
            const st = stages(plan);
            if (process.env.SHOW_EXPLAIN) console.log("late-sale", date, JSON.stringify({ stages: st, n: ex.executionStats.nReturned, keys: ex.executionStats.totalKeysExamined, docs: ex.executionStats.totalDocsExamined }));
            assert.deepEqual(indexesUsed(plan), [UNIQUE_INDEX]);
            assert.ok(!st.includes("COLLSCAN"));
            assert.equal(ixscanOf(plan).isUnique, true);
            assert.ok(ex.executionStats.totalKeysExamined <= 1);
            assert.ok(ex.executionStats.totalDocsExamined <= 1);

            const raw = await DayClose.collection.findOne({ organizationId: org, branchId: branch, date });
            const want = !!raw && raw.status !== "rejected";
            assert.equal(!!(await DayClose.exists(filter)), want, `${date}`);
        }
    });
});

describe("migrate:indexes plan on a database built before Step C", () => {
    test("creates only the partial pending index and drops nothing", async () => {
        // Simulate production before this release.
        await DayClose.collection.dropIndex(PENDING_INDEX);
        const { toDrop, toCreate } = await DayClose.diffIndexes();
        assert.deepEqual(toDrop, []);
        assert.equal(toCreate.length, 1);
        const [keys, options] = Array.isArray(toCreate[0]) ? toCreate[0] : [toCreate[0], {}];
        assert.deepEqual(keys, { organizationId: 1, status: 1 });
        if (options.partialFilterExpression) assert.deepEqual(options.partialFilterExpression, { status: "pending" });
        // Sale: no index change.
        assert.deepEqual(await Sale.diffIndexes(), { toDrop: [], toCreate: [] });

        // Apply (what the owner's run does) and check the result.
        assert.deepEqual(await DayClose.syncIndexes(), []);
        const ix = (await DayClose.collection.indexes()).find((i) => i.name === PENDING_INDEX);
        assert.deepEqual(ix.partialFilterExpression, { status: "pending" });
        const unique = (await DayClose.collection.indexes()).find((i) => i.name === UNIQUE_INDEX);
        assert.equal(unique.unique, true);
        assert.deepEqual(await DayClose.diffIndexes(), { toDrop: [], toCreate: [] });
    });
});
