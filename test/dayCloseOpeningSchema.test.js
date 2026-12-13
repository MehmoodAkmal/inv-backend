// Day close Phase 1, Step B (opening cash, note count): schema + index checks.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import { addDays } from "../src/utils/period.js";
import DayClose from "../src/Schemas/dayClose.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const branchA = oid();
const branchB = oid();
const user = oid();
const NEW_FIELDS = ["openingCash", "openingFrom", "leftInDrawer", "handedOver", "denominations"];

const base = (branchId, date) => ({
    organizationId: org, branchId, date,
    expectedCash: 1000, countedCash: 1000, difference: 0,
    breakdown: { cashSales: 1000, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: null },
    expensesIncluded: false, note: null, closedBy: user, closedAt: new Date(),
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

describe("DayClose opening / handover fields", () => {
    test("new close: opening fields default to null, denominations absent", async () => {
        const doc = await DayClose.create(base(branchA, "2026-01-01"));
        const raw = await DayClose.collection.findOne({ _id: doc._id });
        for (const f of ["openingCash", "openingFrom", "leftInDrawer", "handedOver"]) {
            assert.equal(raw[f], null, `${f} saved as null`);
        }
        assert.equal("denominations" in raw, false);
    });

    test("new close with values saves them (note count typed)", async () => {
        const doc = await DayClose.create({
            ...base(branchA, "2026-01-02"),
            openingCash: 2000, openingFrom: "2026-01-01", leftInDrawer: 1500, handedOver: 1500,
            countedCash: 3000, expectedCash: 3000,
            denominations: { counts: { 1000: 2, 500: 1, 100: 4, 50: 2 }, coins: 0 },
        });
        const raw = await DayClose.collection.findOne({ _id: doc._id });
        assert.equal(raw.openingCash, 2000);
        assert.equal(raw.openingFrom, "2026-01-01");
        assert.equal(raw.leftInDrawer, 1500);
        assert.equal(raw.handedOver, 1500);
        assert.deepEqual(raw.denominations, { counts: { 1000: 2, 500: 1, 100: 4, 50: 2 }, coins: 0 });
        assert.equal(raw.denominations._id, undefined);
    });

    test("validation: negatives, bad date, fractional note count are rejected", async () => {
        await assert.rejects(DayClose.create({ ...base(branchB, "2026-01-10"), openingCash: -1 }), /openingCash/);
        await assert.rejects(DayClose.create({ ...base(branchB, "2026-01-10"), leftInDrawer: -5 }), /leftInDrawer/);
        await assert.rejects(DayClose.create({ ...base(branchB, "2026-01-10"), openingFrom: "1/1/2026" }), /openingFrom/);
        await assert.rejects(DayClose.create({
            ...base(branchB, "2026-01-10"), denominations: { counts: { 500: 1.5 }, coins: 0 },
        }), /whole number/);
        await assert.rejects(DayClose.create({
            ...base(branchB, "2026-01-10"), denominations: { counts: { 100: -1 }, coins: 0 },
        }), /denominations/);
    });

    test("an old close (saved before Step B) stays without the new fields on read", async () => {
        const { insertedId } = await DayClose.collection.insertOne({ ...base(branchA, "2025-12-01"), createdAt: new Date(), updatedAt: new Date() });

        const hydrated = await DayClose.findById(insertedId);
        const obj = hydrated.toObject();
        for (const f of NEW_FIELDS) assert.equal(f in obj, false, `${f} not added on hydrate`);
        assert.equal(hydrated.isModified(), false);
        assert.equal(hydrated.validateSync(), undefined); // still valid (validate() itself is blocked by the immutability hook)

        const lean = await DayClose.findById(insertedId).lean();
        for (const f of NEW_FIELDS) assert.equal(f in lean, false);

        // Saving is blocked by the immutability hooks, as before.
        await assert.rejects(hydrated.save(), /immutable/);
        await assert.rejects(DayClose.updateOne({ _id: insertedId }, { $set: { openingCash: 1 } }), /immutable/);
        const raw = await DayClose.collection.findOne({ _id: insertedId });
        for (const f of NEW_FIELDS) assert.equal(f in raw, false, `${f} not written`);
    });
});

describe("previous-close lookup uses the existing unique index", () => {
    before(async () => {
        // ~60 closes over 2 branches with gaps, so the planner has a real choice.
        const docs = [];
        for (let i = 0; i < 60; i++) {
            const date = addDays("2026-03-01", i);
            if (i % 7 === 3) continue; // gap days
            docs.push({ ...base(i % 2 ? branchA : branchB, date), leftInDrawer: i * 10, status: i % 11 === 0 ? "rejected" : undefined });
        }
        await DayClose.collection.insertMany(docs.map((d) => {
            if (d.status === undefined) delete d.status;
            return d;
        }));
    });

    test("no index added by Step B: DayClose indexes are _id, the unique {org, branch, date} and Step C's partial pending index", async () => {
        const names = (await DayClose.collection.indexes()).map((i) => i.name).sort();
        assert.deepEqual(names, ["_id_", "organizationId_1_branchId_1_date_1", "organizationId_1_status_1"]);
        assert.deepEqual(await DayClose.diffIndexes(), { toDrop: [], toCreate: [] });
    });

    // 2026-04-04: the latest earlier branchA close (2026-04-03, i=33) is rejected, so Step C skips one.
    for (const [label, D, extra] of [
        ["Step B", "2026-04-20", {}],
        ["Step C (status ≠ rejected)", "2026-04-20", { status: { $ne: "rejected" } }],
        ["Step C, latest earlier close rejected", "2026-04-04", { status: { $ne: "rejected" } }],
    ]) {
        test(`${label}: findOne date < D sort date desc → backward IXSCAN, no SORT, no COLLSCAN`, async () => {
            const filter = { organizationId: org, branchId: branchA, date: { $lt: D }, ...extra };
            const ex = await DayClose.findOne(filter).sort({ date: -1 }).lean().explain("executionStats");
            const plan = winningPlan(ex);
            const st = stages(plan);
            if (process.env.SHOW_EXPLAIN) console.log(label, JSON.stringify({ plan, stats: { n: ex.executionStats.nReturned, keys: ex.executionStats.totalKeysExamined, docs: ex.executionStats.totalDocsExamined } }));
            assert.deepEqual(indexesUsed(plan), ["organizationId_1_branchId_1_date_1"]);
            assert.ok(!st.includes("COLLSCAN"));
            assert.ok(!st.includes("SORT"), `no in-memory sort (stages: ${st.join(" > ")})`);
            const ixscan = (function find(p) { return p.stage === "IXSCAN" ? p : find(p.inputStage); })(plan);
            assert.equal(ixscan.direction, "backward");
            assert.equal(ixscan.isUnique, true);
            // Light: reads at most a couple of keys/docs (one more per skipped rejected close).
            const es = ex.executionStats;
            assert.equal(es.nReturned, 1);
            assert.ok(es.totalKeysExamined <= 3, `keys examined ${es.totalKeysExamined}`);
            assert.ok(es.totalDocsExamined <= 3, `docs examined ${es.totalDocsExamined}`);

            // And it returns the right close (latest earlier date, skipping gaps / rejected).
            const got = await DayClose.findOne(filter).sort({ date: -1 }).select("date leftInDrawer status").lean();
            const all = await DayClose.collection.find({ organizationId: org, branchId: branchA }).toArray();
            const want = all
                .filter((d) => d.date < D && (!extra.status || d.status !== "rejected"))
                .sort((a, b) => (a.date < b.date ? 1 : -1))[0];
            assert.equal(got.date, want.date);
            assert.equal(got.leftInDrawer, want.leftInDrawer);
            if (D === "2026-04-04" && extra.status) {
                // skipped the rejected 04-03; 04-01 is a gap day, so it lands on 03-30
                assert.equal(got.date, "2026-03-30");
                assert.equal(es.totalDocsExamined, 2);
            }
        });
    }

    test("first close of a branch: lookup returns null", async () => {
        const got = await DayClose.findOne({ organizationId: org, branchId: oid(), date: { $lt: "2026-04-20" } })
            .sort({ date: -1 }).lean();
        assert.equal(got, null);
    });
});
