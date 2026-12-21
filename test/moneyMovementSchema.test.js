// General ledger Phase 5a (Database): MoneyMovement schema and index plan.
// In-memory replica set only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import MoneyMovement from "../src/Schemas/moneyMovement.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
let n = 0;
const move = (o = {}) => ({
    organizationId: oid(), kind: "transfer", amount: 500, day: "2026-12-10",
    date: new Date("2026-12-10T07:00:00Z"),
    fromAccountId: oid(), fromBranchId: oid(), toAccountId: oid(), toBranchId: null,
    idempotencyKey: `k-${++n}`, fingerprint: `f-${n}`, createdBy: oid(), ...o,
});
const rejects = (doc, re) => assert.rejects(MoneyMovement.create(doc), re);

describe("MoneyMovement fields and kinds", () => {
    test("valid transfer, capital and drawings save with defaults", async () => {
        const t = await MoneyMovement.create(move());
        assert.equal(t.status, "active");
        const raw = await MoneyMovement.collection.findOne({ _id: t._id });
        assert.ok(raw.createdAt);
        assert.equal("updatedAt" in raw, false);
        await MoneyMovement.create(move({ kind: "capital", fromAccountId: null, fromBranchId: null, toBranchId: oid() }));
        await MoneyMovement.create(move({ kind: "drawings", toAccountId: null, toBranchId: null }));
    });
    test("kind rules", async () => {
        await rejects(move({ kind: "capital" }), /capital needs/);
        await rejects(move({ kind: "capital", fromAccountId: null, toAccountId: null }), /capital needs/);
        await rejects(move({ kind: "drawings" }), /drawings needs/);
        await rejects(move({ kind: "transfer", toAccountId: null }), /transfer needs both/);
        const a = oid();
        await rejects(move({ fromAccountId: a, toAccountId: a }), /two different/);
        await rejects(move({ kind: "other" }), /kind/);
    });
    test("amount: positive, whole paisa, max 1e9", async () => {
        await rejects(move({ amount: 0 }), /amount/);
        await rejects(move({ amount: -5 }), /amount/);
        await rejects(move({ amount: 10.005 }), /whole paisa/);
        await rejects(move({ amount: 1e9 + 1 }), /amount/);
        await MoneyMovement.create(move({ amount: 1e9 }));
        await MoneyMovement.create(move({ amount: 0.01 }));
    });
    test("day, note, key and required fields", async () => {
        await rejects(move({ day: "10-12-2026" }), /day/);
        await rejects(move({ note: "x".repeat(201) }), /note/);
        await rejects(move({ idempotencyKey: "k".repeat(101) }), /idempotencyKey/);
        await rejects(move({ idempotencyKey: undefined }), /idempotencyKey/);
        await rejects(move({ fingerprint: undefined }), /fingerprint/);
        await rejects(move({ createdBy: undefined }), /createdBy/);
        await rejects(move({ organizationId: undefined }), /organizationId/);
        await rejects(move({ status: "reversed" }), /must be active/);
    });
});

describe("MoneyMovement immutability", () => {
    test("only the guarded active -> reversed flip is allowed", async () => {
        const m = await MoneyMovement.create(move());
        const set = { status: "reversed", reversedAt: new Date(), reversedBy: oid(), reversalReason: "typo" };
        // wrong filter / extra fields / other updates are refused
        await assert.rejects(MoneyMovement.updateOne({ _id: m._id }, { $set: set }), /immutable/);
        await assert.rejects(MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: { ...set, amount: 1 } }), /immutable/);
        await assert.rejects(MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: { amount: 1 } }), /immutable/);
        await assert.rejects(MoneyMovement.updateMany({}, { $set: set }), /immutable/);
        await assert.rejects(MoneyMovement.deleteOne({ _id: m._id }), /immutable/);
        await assert.rejects(MoneyMovement.deleteMany({}), /immutable/);
        const loaded = await MoneyMovement.findById(m._id);
        loaded.note = "x";
        await assert.rejects(loaded.save(), /immutable/);

        const first = await MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: set });
        assert.equal(first.modifiedCount, 1);
        const second = await MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: set });
        assert.equal(second.matchedCount, 0);
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "reversed");
    });
});

describe("MoneyMovement indexes", () => {
    test("unique idempotency key per org only", async () => {
        const org = oid();
        await MoneyMovement.create(move({ organizationId: org, idempotencyKey: "same" }));
        await assert.rejects(MoneyMovement.create(move({ organizationId: org, idempotencyKey: "same" })), /E11000/);
        await MoneyMovement.create(move({ organizationId: oid(), idempotencyKey: "same" }));
    });
    test("exactly the four planned indexes", async () => {
        const keys = (await MoneyMovement.collection.indexes()).map((i) => JSON.stringify(i.key)).sort();
        const want = [
            { _id: 1 },
            { organizationId: 1, idempotencyKey: 1 },
            { organizationId: 1, day: -1, _id: -1 },
            { organizationId: 1, fromBranchId: 1, day: 1 },
            { organizationId: 1, toBranchId: 1, day: 1 },
        ].map((k) => JSON.stringify(k)).sort();
        assert.deepEqual(keys, want);
    });
    test("is in INDEX_MODELS once and the plan has no drops", async () => {
        assert.equal(INDEX_MODELS.filter((m) => m === MoneyMovement).length, 1);
        const row = (await indexPlan([MoneyMovement]))[0];
        assert.equal(row.model, "MoneyMovement");
        assert.equal(row.toDrop.length, 0);
    });
    test("list and expectedCash queries use their indexes", async () => {
        const org = oid(); const b = oid();
        const plan = async (q, sort) => {
            let c = MoneyMovement.find(q); if (sort) c = c.sort(sort);
            const ex = await c.explain("queryPlanner");
            return JSON.stringify(ex.queryPlanner.winningPlan);
        };
        assert.match(await plan({ organizationId: org }, { day: -1, _id: -1 }), /organizationId_1_day_-1__id_-1/);
        assert.match(await plan({ organizationId: org, fromBranchId: b, day: "2026-12-10" }), /fromBranchId_1_day_1/);
        assert.match(await plan({ organizationId: org, toBranchId: b, day: "2026-12-10" }), /toBranchId_1_day_1/);
    });
});
