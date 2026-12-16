// General ledger Phase 2a (Database): JournalEntry schema, Organization.ledger,
// Account.hasJournalLines and the index plan. In-memory replica set only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import JournalEntry, { JOURNAL_SOURCE_TYPES, toPaisa, monthKeyOf } from "../src/Schemas/journalEntry.js";
import Account from "../src/Schemas/account.js";
import Organization from "../src/Schemas/organization.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const raw = (model, _id) => model.collection.findOne({ _id });
const DATE = new Date("2026-12-10T09:00:00Z");
let n = 0;

const entry = (overrides = {}) => {
    const date = overrides.date ?? DATE;
    return {
        organizationId: oid(), date, monthKey: monthKeyOf(date), sourceType: "expense",
        sourceId: oid(), postingKey: `k-${++n}`,
        lines: [
            { accountId: oid(), branchId: null, debit: 100, credit: 0 },
            { accountId: oid(), branchId: null, debit: 0, credit: 100 },
        ],
        ...overrides,
    };
};
const rejects = (doc, re) => assert.rejects(JournalEntry.create(doc), re);

describe("JournalEntry validate rules", () => {
    test("a balanced entry saves; createdAt only; reversalOf absent", async () => {
        const e = await JournalEntry.create(entry());
        const r = await raw(JournalEntry, e._id);
        assert.ok(r.createdAt instanceof Date);
        assert.equal("updatedAt" in r, false);
        assert.equal("reversalOf" in r, false);
        assert.equal(r.lines.length, 2);
        assert.equal("_id" in r.lines[0], false);
        assert.ok(JOURNAL_SOURCE_TYPES.includes(r.sourceType));
    });

    test("paisa: whole paisa pass (0.1+0.2 style floats), fractions of a paisa fail", async () => {
        assert.equal(toPaisa(0.1 + 0.2), 30);
        assert.equal(toPaisa(399.99), 39999);
        assert.equal(toPaisa(0.001), null);
        const a = oid(), b = oid(), c = oid();
        await JournalEntry.create(entry({ lines: [
            { accountId: a, debit: 0.1 }, { accountId: b, debit: 0.2 }, { accountId: c, credit: 0.1 + 0.2 },
        ] }));
        await rejects(entry({ lines: [
            { accountId: a, debit: 10.005 }, { accountId: b, credit: 10.005 },
        ] }), /whole paisa/);
        await rejects(entry({ lines: [
            { accountId: a, debit: Infinity }, { accountId: b, credit: 1 },
        ] }), /whole paisa/);
    });

    test("each line is exactly one side", async () => {
        await rejects(entry({ lines: [
            { accountId: oid(), debit: 5, credit: 5 }, { accountId: oid(), credit: 10 },
        ] }), /either a debit or a credit/);
    });

    test("negative amounts are refused", async () => {
        await rejects(entry({ lines: [
            { accountId: oid(), debit: -5 }, { accountId: oid(), credit: -5 },
        ] }), /negative|minimum/i);
    });

    test("zero lines are dropped; fewer than 2 real lines fails", async () => {
        const e = await JournalEntry.create(entry({ lines: [
            { accountId: oid(), debit: 50 }, { accountId: oid(), debit: 0, credit: 0 }, { accountId: oid(), credit: 50 },
        ] }));
        assert.equal((await raw(JournalEntry, e._id)).lines.length, 2);
        await rejects(entry({ lines: [{ accountId: oid(), debit: 0 }, { accountId: oid(), debit: 0 }] }), /at least 2 lines/);
        await rejects(entry({ lines: [{ accountId: oid(), debit: 5 }] }), /at least 2 lines/);
    });

    test("total imbalance fails", async () => {
        await rejects(entry({ lines: [
            { accountId: oid(), debit: 100 }, { accountId: oid(), credit: 99.99 },
        ] }), /do not balance/);
    });

    test("per-branch balance: balanced in total but not per branch fails; HO partition works", async () => {
        const b1 = oid(), b2 = oid();
        await rejects(entry({ lines: [
            { accountId: oid(), branchId: b1, debit: 100 }, { accountId: oid(), branchId: b2, credit: 100 },
        ] }), /for branch/);
        await rejects(entry({ lines: [
            { accountId: oid(), branchId: b1, debit: 100 }, { accountId: oid(), branchId: null, credit: 100 },
        ] }), /for branch/);
        // plan example 6b shape: HOacct lines balance each partition
        const ho = oid();
        await JournalEntry.create(entry({ lines: [
            { accountId: oid(), branchId: b1, debit: 850 }, { accountId: oid(), branchId: b1, credit: 1400 },
            { accountId: ho, branchId: b1, debit: 550 },
            { accountId: oid(), branchId: b2, debit: 550 }, { accountId: ho, branchId: b2, credit: 550 },
        ].concat([{ accountId: oid(), branchId: b1, debit: 0.01 }, { accountId: oid(), branchId: b1, credit: 0.01 }]) }));
    });

    test("monthKey must match the Karachi month of date", async () => {
        // 2026-11-30 20:00Z is already 1 Dec in Karachi
        const date = new Date("2026-11-30T20:00:00Z");
        assert.equal(monthKeyOf(date), "2026-12");
        await JournalEntry.create(entry({ date, monthKey: "2026-12" }));
        await rejects(entry({ date, monthKey: "2026-11" }), /monthKey/);
        await rejects(entry({ monthKey: "2026-13" }), /monthKey|match/i);
        await rejects(entry({ monthKey: undefined }), /monthKey/);
    });

    test("required fields and sourceType enum", async () => {
        await rejects(entry({ sourceType: "bogus" }), /sourceType/);
        await rejects(entry({ postingKey: undefined }), /postingKey/);
        await rejects(entry({ postingKey: "x".repeat(121) }), /postingKey/);
        await rejects(entry({ organizationId: undefined }), /organizationId/);
        await rejects(entry({ sourceId: undefined }), /sourceId/);
        await rejects(entry({ memo: "m".repeat(201) }), /memo/);
        await rejects(entry({ lines: [
            { debit: 5 }, { accountId: oid(), credit: 5 },
        ] }), /accountId/);
    });
});

describe("JournalEntry immutability", () => {
    test("update, replace, delete and re-save all throw", async () => {
        const e = await JournalEntry.create(entry());
        const re = /immutable/;
        await assert.rejects(async () => JournalEntry.updateOne({ _id: e._id }, { memo: "x" }), re);
        await assert.rejects(async () => JournalEntry.updateMany({}, { memo: "x" }), re);
        await assert.rejects(async () => JournalEntry.findOneAndUpdate({ _id: e._id }, { memo: "x" }), re);
        await assert.rejects(async () => JournalEntry.replaceOne({ _id: e._id }, entry()), re);
        await assert.rejects(async () => JournalEntry.findOneAndReplace({ _id: e._id }, entry()), re);
        await assert.rejects(async () => JournalEntry.deleteOne({ _id: e._id }), re);
        await assert.rejects(async () => JournalEntry.deleteMany({}), re);
        await assert.rejects(async () => JournalEntry.findOneAndDelete({ _id: e._id }), re);
        const again = await JournalEntry.findById(e._id);
        again.memo = "changed";
        await assert.rejects(again.save(), re);
        await assert.rejects(again.validate(), re);
        assert.equal((await raw(JournalEntry, e._id)).memo, undefined);
    });

    test("insertMany validates each doc and is allowed", async () => {
        const ok = entry();
        const res = await JournalEntry.insertMany([ok, entry()]);
        assert.equal(res.length, 2);
        await assert.rejects(JournalEntry.insertMany([entry({ lines: [
            { accountId: oid(), debit: 1 }, { accountId: oid(), credit: 2 },
        ] })]), /do not balance/);
    });
});

describe("JournalEntry uniqueness", () => {
    test("postingKey is unique per org, not across orgs", async () => {
        const orgA = oid(), orgB = oid();
        await JournalEntry.create(entry({ organizationId: orgA, postingKey: "sale:1" }));
        await assert.rejects(JournalEntry.create(entry({ organizationId: orgA, postingKey: "sale:1" })), (e) => e.code === 11000);
        await JournalEntry.create(entry({ organizationId: orgB, postingKey: "sale:1" }));
    });

    test("an entry can be reversed only once", async () => {
        const org = oid();
        const orig = await JournalEntry.create(entry({ organizationId: org }));
        await JournalEntry.create(entry({ organizationId: org, reversalOf: orig._id, postingKey: `rev:${orig._id}` }));
        await assert.rejects(
            JournalEntry.create(entry({ organizationId: org, reversalOf: orig._id, postingKey: "rev:again" })),
            (e) => e.code === 11000,
        );
        // entries without reversalOf do not collide with each other
        await JournalEntry.create(entry({ organizationId: org }));
        await JournalEntry.create(entry({ organizationId: org, reversalOf: null }));
        await JournalEntry.create(entry({ organizationId: org, reversalOf: null }));
    });
});

describe("Organization.ledger", () => {
    test("absent by default; stored when set", async () => {
        const org = await Organization.create({ name: "Ledger Co", email: "l@x.test" }).catch(() => null)
            ?? await Organization.create({ name: "Ledger Co" });
        assert.equal(org.ledger, undefined);
        assert.equal("ledger" in (await raw(Organization, org._id)), false);
        const entryId = oid();
        await Organization.updateOne(
            { _id: org._id, "ledger.startedAt": { $exists: false } },
            { $set: { ledger: { startedAt: DATE, startDate: "2026-12-10", startedBy: oid(), openingEntryId: entryId } } },
        );
        const r = await raw(Organization, org._id);
        assert.equal(r.ledger.startDate, "2026-12-10");
        assert.deepEqual(r.ledger.openingEntryId, entryId);
        const again = await Organization.updateOne(
            { _id: org._id, "ledger.startedAt": { $exists: false } },
            { $set: { ledger: { startedAt: new Date() } } },
        );
        assert.equal(again.matchedCount, 0);
    });
});

describe("Account.hasJournalLines and the first-use lock", () => {
    test("false before any line, true after, scoped to the org; the lock then bites", async () => {
        const org = oid();
        const acc = await Account.create({
            organizationId: org, code: "BANK-t1", name: "HBL", isMoney: true, moneyKind: "bank", branchId: null,
        });
        const other = await Account.create({
            organizationId: org, code: "BANK-t2", name: "Meezan", isMoney: true, moneyKind: "bank", branchId: null,
        });
        assert.equal(await Account.hasJournalLines(acc), false);
        const branch = oid();
        acc.branchId = branch;
        await acc.save(); // still free to move
        await JournalEntry.create(entry({
            organizationId: org,
            lines: [
                { accountId: acc._id, branchId: branch, debit: 70 },
                { accountId: oid(), branchId: branch, credit: 70 },
            ],
        }));
        assert.equal(await Account.hasJournalLines(acc), true);
        assert.equal(await Account.hasJournalLines(other), false);
        assert.equal(await Account.hasJournalLines({ _id: acc._id, organizationId: oid() }), false);
        acc.branchId = null;
        await assert.rejects(acc.save(), (e) => e.status === 409 && e.field === "branchId");
        // inside a transaction session too
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                assert.equal(await Account.hasJournalLines(acc, session), true);
            });
        } finally { await session.endSession(); }
    });

    test("non-money chart accounts with a systemKey and code are accepted", async () => {
        const org = oid();
        const a = await Account.create({
            organizationId: org, code: "6200", name: "Rent", type: "expense", group: "expense", systemKey: "expense:rent", isSystem: true,
        });
        const r = await raw(Account, a._id);
        assert.equal(r.isMoney, false);
        assert.equal(r.moneyKind, null);
        assert.equal(r.systemKey, "expense:rent");
        await assert.rejects(Account.create({
            organizationId: org, code: "6201", name: "Rent 2", type: "expense", group: "expense", systemKey: "expense:rent",
        }), (e) => e.code === 11000);
    });
});

describe("index plan", () => {
    test("JournalEntry is registered and has exactly 5 creates on a fresh DB, nothing dropped", async () => {
        assert.ok(INDEX_MODELS.includes(JournalEntry));
        const fresh = await mongoose.connection.useDb("ledger_plan_fresh", { useCache: false });
        const M = fresh.model("JournalEntry", JournalEntry.schema);
        const { toCreate, toDrop } = await M.diffIndexes();
        assert.equal(toCreate.length, 5);
        assert.deepEqual(toDrop, []);
        await fresh.dropDatabase();
    });

    test("after init the live plan has nothing to create or drop", async () => {
        const plan = (await indexPlan()).find((p) => p.model === "JournalEntry");
        assert.deepEqual(plan.toCreate, []);
        assert.deepEqual(plan.toDrop, []);
        const keys = (await JournalEntry.collection.indexes()).map((i) => JSON.stringify(i.key));
        assert.ok(keys.includes(JSON.stringify({ organizationId: 1, postingKey: 1 })));
        assert.ok(keys.includes(JSON.stringify({ organizationId: 1, "lines.accountId": 1, date: 1, _id: 1 })));
    });

    const winning = (p) => (p.queryPlanner.winningPlan.inputStage ? p : p);
    const stages = (node, acc = []) => {
        if (!node) return acc;
        acc.push(node);
        stages(node.inputStage, acc);
        (node.inputStages ?? []).forEach((s) => stages(s, acc));
        if (node.queryPlan) stages(node.queryPlan, acc);
        if (node.shards) node.shards.forEach((s) => stages(s.winningPlan, acc));
        return acc;
    };
    const usesIndex = async (query, name, sort) => {
        let q = JournalEntry.find(query).lean();
        if (sort) q = q.sort(sort);
        const ex = await q.explain("queryPlanner");
        const all = stages(ex.queryPlanner.winningPlan);
        assert.ok(!all.some((s) => s.stage === "COLLSCAN"), `COLLSCAN for ${JSON.stringify(query)}`);
        assert.ok(all.some((s) => s.indexName === name), `${name} not used, got ${all.map((s) => s.indexName ?? s.stage)}`);
        void winning;
    };

    test("explain: key queries use their indexes", async () => {
        const org = oid(), acc = oid();
        await JournalEntry.insertMany([1, 2, 3].map((i) => entry({
            organizationId: org, postingKey: `exp:${i}:1`,
            lines: [{ accountId: acc, debit: i }, { accountId: oid(), credit: i }],
        })));
        await usesIndex({ organizationId: org, postingKey: "sale:1" }, "organizationId_1_postingKey_1");
        await usesIndex({ organizationId: org, postingKey: /^exp:1:/ }, "organizationId_1_postingKey_1");
        await usesIndex({ organizationId: org, date: { $gte: DATE, $lt: new Date("2027-01-01") } }, "organizationId_1_date_1");
        await usesIndex(
            { organizationId: org, "lines.accountId": acc, date: { $gte: DATE } },
            "organizationId_1_lines.accountId_1_date_1__id_1",
            { date: 1, _id: 1 },
        );
        await usesIndex({ organizationId: org, sourceId: oid() }, "organizationId_1_sourceId_1");
        await usesIndex({ organizationId: org, reversalOf: oid() }, "organizationId_1_reversalOf_1");
        const ex = await JournalEntry.exists({ organizationId: org, "lines.accountId": acc }).explain("queryPlanner");
        assert.ok(!JSON.stringify(ex).includes("COLLSCAN"));
    });
});
