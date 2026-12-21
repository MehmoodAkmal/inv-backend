// Customer write-off Step A (Database): CustomerWriteOff schema, LedgerEntry
// types and the index plan. In-memory replica set only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import CustomerWriteOff from "../src/Schemas/customerWriteOff.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import { JOURNAL_SOURCE_TYPES } from "../src/Schemas/journalEntry.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
let n = 0;
const wo = (o = {}) => ({
    organizationId: oid(), customerId: oid(), customerName: "Ali", branchId: oid(),
    amount: 500, reason: "Customer moved away", balanceBefore: 800, balanceAfter: 300,
    idempotencyKey: `k-${++n}`, fingerprint: `f-${n}`, createdBy: oid(), ...o,
});
const rejects = (doc, re) => assert.rejects(CustomerWriteOff.create(doc), re);

describe("CustomerWriteOff fields", () => {
    test("valid doc saves with defaults, createdAt only", async () => {
        const w = await CustomerWriteOff.create(wo());
        assert.equal(w.status, "active");
        const raw = await CustomerWriteOff.collection.findOne({ _id: w._id });
        assert.ok(raw.createdAt);
        assert.equal("updatedAt" in raw, false);
    });
    test("amount: positive, whole paisa, max 1e9", async () => {
        await rejects(wo({ amount: 0 }), /amount/);
        await rejects(wo({ amount: -5 }), /amount/);
        await rejects(wo({ amount: 10.005 }), /whole paisa/);
        await rejects(wo({ amount: 1e9 + 1 }), /amount/);
        await CustomerWriteOff.create(wo({ amount: 1e9 }));
        await CustomerWriteOff.create(wo({ amount: 0.01 }));
    });
    test("required fields, reason length, new doc must be active", async () => {
        for (const f of ["organizationId", "customerId", "branchId", "idempotencyKey", "fingerprint", "createdBy", "reason", "balanceBefore", "balanceAfter"]) {
            await rejects(wo({ [f]: undefined }), new RegExp(f));
        }
        await rejects(wo({ reason: "ab" }), /reason/);
        await rejects(wo({ reason: "x".repeat(201) }), /reason/);
        await rejects(wo({ idempotencyKey: "k".repeat(101) }), /idempotencyKey/);
        await rejects(wo({ status: "reversed" }), /must be active/);
        await rejects(wo({ status: "other" }), /active/);
    });
});

describe("CustomerWriteOff immutability", () => {
    test("only the guarded active -> reversed flip is allowed", async () => {
        const w = await CustomerWriteOff.create(wo());
        const set = { status: "reversed", reversedAt: new Date(), reversedBy: oid(), reversalReason: "paid after all" };
        const f = { _id: w._id, organizationId: w.organizationId, status: "active" };
        await assert.rejects(CustomerWriteOff.updateOne({ _id: w._id }, { $set: set }), /immutable/);
        await assert.rejects(CustomerWriteOff.updateOne(f, { $set: { ...set, amount: 1 } }), /immutable/);
        await assert.rejects(CustomerWriteOff.updateOne(f, { $set: { amount: 1 } }), /immutable/);
        await assert.rejects(CustomerWriteOff.updateMany({}, { $set: set }), /immutable/);
        await assert.rejects(CustomerWriteOff.deleteOne({ _id: w._id }), /immutable/);
        await assert.rejects(CustomerWriteOff.deleteMany({}), /immutable/);
        const loaded = await CustomerWriteOff.findById(w._id);
        loaded.reason = "changed";
        await assert.rejects(loaded.save(), /immutable/);

        const first = await CustomerWriteOff.updateOne(f, { $set: set });
        assert.equal(first.modifiedCount, 1);
        const second = await CustomerWriteOff.updateOne(f, { $set: set });
        assert.equal(second.matchedCount, 0);
        assert.equal((await CustomerWriteOff.findById(w._id).lean()).status, "reversed");
    });
});

describe("CustomerWriteOff indexes", () => {
    test("unique idempotency key per org only", async () => {
        const org = oid();
        await CustomerWriteOff.create(wo({ organizationId: org, idempotencyKey: "same" }));
        await assert.rejects(CustomerWriteOff.create(wo({ organizationId: org, idempotencyKey: "same" })), /E11000/);
        await CustomerWriteOff.create(wo({ organizationId: oid(), idempotencyKey: "same" }));
    });
    test("exactly the three planned indexes", async () => {
        await CustomerWriteOff.init();
        const keys = (await CustomerWriteOff.collection.indexes()).map((i) => JSON.stringify(i.key)).sort();
        const want = [
            { _id: 1 },
            { organizationId: 1, idempotencyKey: 1 },
            { organizationId: 1, customerId: 1, _id: -1 },
            { organizationId: 1, createdAt: -1, _id: -1 },
        ].map((k) => JSON.stringify(k)).sort();
        assert.deepEqual(keys, want);
    });
    test("is in INDEX_MODELS once and the plan has no drops", async () => {
        assert.equal(INDEX_MODELS.filter((m) => m === CustomerWriteOff).length, 1);
        const row = (await indexPlan([CustomerWriteOff]))[0];
        assert.equal(row.model, "CustomerWriteOff");
        assert.equal(row.toDrop.length, 0);
    });
    test("list queries use their indexes", async () => {
        const org = oid(); const c = oid();
        const plan = async (q, sort) => {
            const ex = await CustomerWriteOff.find(q).sort(sort).explain("queryPlanner");
            return JSON.stringify(ex.queryPlanner.winningPlan);
        };
        assert.match(await plan({ organizationId: org, customerId: c }, { _id: -1 }), /organizationId_1_customerId_1__id_-1/);
        assert.match(await plan({ organizationId: org }, { createdAt: -1, _id: -1 }), /organizationId_1_createdAt_-1__id_-1/);
        assert.match(await plan({ organizationId: org, createdAt: { $gte: new Date(0) } }, { createdAt: -1, _id: -1 }), /organizationId_1_createdAt_-1__id_-1/);
        assert.match(await plan({ organizationId: org, idempotencyKey: "x" }, {}), /organizationId_1_idempotencyKey_1/);
    });
});

describe("LedgerEntry and journal enums", () => {
    test("customer_writeoff is a journal source type", () => {
        assert.ok(JOURNAL_SOURCE_TYPES.includes("customer_writeoff"));
    });
    test("writeoff and writeoff_reversal entries save with referenceWriteOffId", async () => {
        const base = { organizationId: oid(), branchId: oid(), customerId: oid(), amount: 100, balanceAfter: 50, createdBy: oid(), note: "reason" };
        const ref = oid();
        for (const type of ["writeoff", "writeoff_reversal"]) {
            const [e] = await LedgerEntry.create([{ ...base, type, referenceWriteOffId: ref }]);
            assert.equal(String(e.referenceWriteOffId), String(ref));
        }
        const [plain] = await LedgerEntry.create([{ ...base, type: "payment" }]);
        const raw = await LedgerEntry.collection.findOne({ _id: plain._id });
        assert.equal("referenceWriteOffId" in raw, false);
        await assert.rejects(LedgerEntry.create([{ ...base, type: "bogus" }]), /type/);
    });
    test("LedgerEntry gets no new index", async () => {
        const keys = (await LedgerEntry.collection.indexes()).map((i) => JSON.stringify(i.key));
        assert.equal(keys.some((k) => k.includes("referenceWriteOffId")), false);
    });
});
