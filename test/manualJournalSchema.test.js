// General ledger Phase 6a (Database): ManualJournal schema and index plan.
// In-memory replica set only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import ManualJournal, { MANUAL_JOURNAL_MAX_LINES } from "../src/Schemas/manualJournal.js";
import { JOURNAL_SOURCE_TYPES } from "../src/Schemas/journalEntry.js";
import { ACCOUNT_GROUPS } from "../src/Schemas/account.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
let n = 0;
const journal = (o = {}) => ({
    organizationId: oid(), day: "2026-12-10", date: new Date("2026-12-10T07:00:00Z"),
    reason: "Bank charges for November", reference: "STMT-11",
    lines: [{ accountId: oid(), debit: 150.5 }, { accountId: oid(), branchId: oid(), credit: 150.5 }],
    totalAmount: 150.5, idempotencyKey: `k-${++n}`, fingerprint: `f-${n}`, createdBy: oid(), ...o,
});
const rejects = (doc, re) => assert.rejects(ManualJournal.create(doc), re);

describe("ManualJournal fields", () => {
    test("valid journal saves with defaults, createdAt only", async () => {
        const j = await ManualJournal.create(journal());
        assert.equal(j.status, "active");
        const raw = await ManualJournal.collection.findOne({ _id: j._id });
        assert.ok(raw.createdAt);
        assert.equal("updatedAt" in raw, false);
        assert.equal("_id" in raw.lines[0], false);
        assert.equal(raw.lines[0].branchId, null);
        await ManualJournal.create(journal({ reference: undefined }));
    });
    test("enums are extended", () => {
        assert.ok(JOURNAL_SOURCE_TYPES.includes("manual_journal"));
        assert.ok(ACCOUNT_GROUPS.includes("fixed_assets"));
        assert.ok(ACCOUNT_GROUPS.includes("accruals"));
    });
    test("reason, reference, day, key and required fields", async () => {
        await rejects(journal({ reason: "ab" }), /reason/);
        await rejects(journal({ reason: undefined }), /reason/);
        await rejects(journal({ reason: "x".repeat(201) }), /reason/);
        await rejects(journal({ reference: "r".repeat(61) }), /reference/);
        await rejects(journal({ day: "10-12-2026" }), /day/);
        await rejects(journal({ idempotencyKey: "k".repeat(101) }), /idempotencyKey/);
        await rejects(journal({ fingerprint: undefined }), /fingerprint/);
        await rejects(journal({ createdBy: undefined }), /createdBy/);
        await rejects(journal({ organizationId: undefined }), /organizationId/);
        await rejects(journal({ date: undefined }), /date/);
        await rejects(journal({ status: "reversed" }), /must be active/);
    });
});

describe("ManualJournal line rules", () => {
    const a = oid(); const b = oid(); const c = oid();
    test("2..20 lines", async () => {
        await rejects(journal({ lines: undefined }), /lines/);
        await rejects(journal({ lines: [{ accountId: a, debit: 10 }], totalAmount: 10 }), /2 to 20 lines/);
        const many = (k) => Array.from({ length: k }, (_, i) =>
            (i % 2 ? { accountId: a, credit: 1 } : { accountId: b, debit: 1 }));
        await ManualJournal.create(journal({ lines: many(MANUAL_JOURNAL_MAX_LINES), totalAmount: 10 }));
        await rejects(journal({ lines: many(MANUAL_JOURNAL_MAX_LINES + 2), totalAmount: 11 }), /2 to 20 lines/);
    });
    test("each line has exactly one side above zero", async () => {
        await rejects(journal({ lines: [{ accountId: a, debit: 5, credit: 5 }, { accountId: b, credit: 0, debit: 0 }], totalAmount: 5 }), /exactly one/);
        await rejects(journal({ lines: [{ accountId: a }, { accountId: b, credit: 5 }], totalAmount: 5 }), /exactly one/);
        await rejects(journal({ lines: [{ accountId: a, debit: -5 }, { accountId: b, credit: 5 }] }), /debit/);
    });
    test("balanced in paisa, whole paisa only", async () => {
        await rejects(journal({ lines: [{ accountId: a, debit: 10 }, { accountId: b, credit: 9.99 }], totalAmount: 10 }), /equal/);
        await rejects(journal({ lines: [{ accountId: a, debit: 10.005 }, { accountId: b, credit: 10.005 }], totalAmount: 10.005 }), /whole paisa/);
        // 0.1 + 0.2 style floats are fine
        await ManualJournal.create(journal({
            lines: [{ accountId: a, debit: 0.1 }, { accountId: b, debit: 0.2 }, { accountId: c, credit: 0.3 }], totalAmount: 0.3,
        }));
    });
    test("at least 2 distinct accounts", async () => {
        await rejects(journal({ lines: [{ accountId: a, debit: 5 }, { accountId: a, credit: 5 }], totalAmount: 5 }), /2 distinct/);
    });
    test("totalAmount must equal total debit; max amount", async () => {
        await rejects(journal({ totalAmount: 99 }), /totalAmount/);
        await rejects(journal({ lines: [{ accountId: a, debit: 2e9 }, { accountId: b, credit: 2e9 }], totalAmount: 2e9 }), /debit|totalAmount/);
    });
});

describe("ManualJournal immutability", () => {
    test("only the guarded active -> reversed flip is allowed", async () => {
        const m = await ManualJournal.create(journal());
        const set = { status: "reversed", reversedAt: new Date(), reversedBy: oid(), reversalReason: "typo" };
        await assert.rejects(ManualJournal.updateOne({ _id: m._id }, { $set: set }), /immutable/);
        await assert.rejects(ManualJournal.updateOne({ _id: m._id, status: "active" }, { $set: { ...set, reason: "x" } }), /immutable/);
        await assert.rejects(ManualJournal.updateOne({ _id: m._id, status: "active" }, { $set: { reason: "other" } }), /immutable/);
        await assert.rejects(ManualJournal.updateMany({}, { $set: set }), /immutable/);
        await assert.rejects(ManualJournal.replaceOne({ _id: m._id }, journal()), /immutable/);
        await assert.rejects(ManualJournal.deleteOne({ _id: m._id }), /immutable/);
        await assert.rejects(ManualJournal.findOneAndDelete({ _id: m._id }), /immutable/);
        await assert.rejects(ManualJournal.deleteMany({}), /immutable/);
        const loaded = await ManualJournal.findById(m._id);
        loaded.reason = "changed";
        await assert.rejects(loaded.save(), /immutable/);

        const first = await ManualJournal.updateOne({ _id: m._id, status: "active" }, { $set: set });
        assert.equal(first.modifiedCount, 1);
        const second = await ManualJournal.updateOne({ _id: m._id, status: "active" }, { $set: set });
        assert.equal(second.matchedCount, 0);
        assert.equal((await ManualJournal.findById(m._id).lean()).status, "reversed");
    });
});

describe("ManualJournal indexes", () => {
    test("unique idempotency key per org only", async () => {
        const org = oid();
        await ManualJournal.create(journal({ organizationId: org, idempotencyKey: "same" }));
        await assert.rejects(ManualJournal.create(journal({ organizationId: org, idempotencyKey: "same" })), /E11000/);
        await ManualJournal.create(journal({ organizationId: oid(), idempotencyKey: "same" }));
    });
    test("exactly the two planned indexes", async () => {
        await ManualJournal.init();
        const keys = (await ManualJournal.collection.indexes()).map((i) => JSON.stringify(i.key)).sort();
        const want = [
            { _id: 1 },
            { organizationId: 1, idempotencyKey: 1 },
            { organizationId: 1, day: -1, _id: -1 },
        ].map((k) => JSON.stringify(k)).sort();
        assert.deepEqual(keys, want);
    });
    test("is in INDEX_MODELS once and the plan has no drops", async () => {
        assert.equal(INDEX_MODELS.filter((m) => m === ManualJournal).length, 1);
        const row = (await indexPlan([ManualJournal]))[0];
        assert.equal(row.model, "ManualJournal");
        assert.equal(row.toDrop.length, 0);
    });
    test("list, repost window and replay queries use their indexes", async () => {
        const org = oid();
        const plan = async (q, sort) => {
            let c = ManualJournal.find(q); if (sort) c = c.sort(sort);
            const ex = await c.explain("queryPlanner");
            return JSON.stringify(ex.queryPlanner.winningPlan);
        };
        const list = await plan({ organizationId: org }, { day: -1, _id: -1 });
        assert.match(list, /organizationId_1_day_-1__id_-1/);
        assert.doesNotMatch(list, /SORT/);
        assert.match(await plan({ organizationId: org, day: { $gte: "2026-12-01" } }), /organizationId_1_day_-1__id_-1/);
        assert.match(await plan({ organizationId: org, idempotencyKey: "k" }), /organizationId_1_idempotencyKey_1/);
    });
});
