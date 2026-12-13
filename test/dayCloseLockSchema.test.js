// Lock closed days, Step 1 (Database): DayCloseChange model, optional
// afterDayClose / closedDayReason / closedDayBy fields, index and migration plan.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import DayCloseChange from "../src/Schemas/dayCloseChange.js";
import Expense from "../src/Schemas/expense.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";
import SaleReturn from "../src/Schemas/saleReturn.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const branchA = oid();
const branchB = oid();
const user = oid();
const INDEX_NAME = "organizationId_1_branchId_1_date_1";

function change(overrides = {}) {
    return {
        organizationId: org, branchId: branchA, date: "2026-12-10",
        closeId: oid(), closeStatus: "approved",
        kind: "expense", action: "create", refId: oid(),
        amount: 500, cashEffect: -500, createdBy: user,
        ...overrides,
    };
}

function returnDoc(overrides = {}) {
    return {
        organizationId: org, branchId: branchA, saleId: oid(), paymentType: "cash",
        items: [{
            itemId: oid(), itemName: "Soap", saleLineId: oid(), quantity: 1,
            sellingPrice: 100, grossAmount: 100, refundAmount: 100, costValue: 60,
        }],
        subtotal: 100, totalRefund: 100, totalCost: 60, cashRefund: 100, createdBy: user,
        ...overrides,
    };
}

const raw = (model, _id) => model.collection.findOne({ _id });

describe("DayCloseChange model", () => {
    test("stores a valid row with timestamps and defaults", async () => {
        const doc = await DayCloseChange.create(change({
            action: "edit", override: true, reason: "  Rent was entered twice  ",
            before: { amount: 500, date: new Date("2026-12-10T07:00:00Z") },
            after: { amount: 300, date: new Date("2026-12-10T07:00:00Z") },
            cashEffect: 200,
        }));
        const r = await raw(DayCloseChange, doc._id);
        assert.equal(r.date, "2026-12-10");
        assert.equal(r.reason, "Rent was entered twice");
        assert.equal(r.override, true);
        assert.equal(r.cashEffect, 200);
        assert.deepEqual(Object.keys(r.before).sort(), ["amount", "date"]);
        assert.ok(r.createdAt instanceof Date && r.updatedAt instanceof Date);
    });

    test("before/after are absent when not given; override false, reason null", async () => {
        const doc = await DayCloseChange.create(change({ kind: "customer_payment", cashEffect: 500 }));
        const r = await raw(DayCloseChange, doc._id);
        assert.equal("before" in r, false);
        assert.equal("after" in r, false);
        assert.equal(r.override, false);
        assert.equal(r.reason, null);
    });

    test("validates date format, enums, amount and reason length", async () => {
        await assert.rejects(DayCloseChange.create(change({ date: "2026-12-1" })), /YYYY-MM-DD/);
        await assert.rejects(DayCloseChange.create(change({ date: new Date().toISOString() })), /YYYY-MM-DD/);
        await assert.rejects(DayCloseChange.create(change({ kind: "sale" })), /kind/);
        await assert.rejects(DayCloseChange.create(change({ action: "restore" })), /action/);
        await assert.rejects(DayCloseChange.create(change({ closeStatus: "rejected" })), /closeStatus/);
        await assert.rejects(DayCloseChange.create(change({ amount: -1 })), /amount/);
        await assert.rejects(DayCloseChange.create(change({ reason: "x".repeat(301) })), /reason/);
        for (const field of ["organizationId", "branchId", "closeId", "refId", "cashEffect", "createdBy"]) {
            await assert.rejects(DayCloseChange.create(change({ [field]: undefined })), new RegExp(field));
        }
    });

    test("insert inside a transaction (create([...], {session}) and insertMany)", async () => {
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                await DayCloseChange.create([change({ date: "2026-12-11" }), change({ date: "2026-12-12" })], { session, ordered: true });
                await DayCloseChange.insertMany([change({ date: "2026-12-13" })], { session });
            });
        } finally {
            await session.endSession();
        }
        assert.equal(await DayCloseChange.countDocuments({ organizationId: org, date: { $in: ["2026-12-11", "2026-12-12", "2026-12-13"] } }), 3);
    });

    test("is immutable: every update and delete path throws", async () => {
        const doc = await DayCloseChange.create(change());
        const filter = { _id: doc._id };
        const blocked = [
            () => DayCloseChange.updateOne(filter, { $set: { amount: 1 } }),
            () => DayCloseChange.updateMany(filter, { $set: { amount: 1 } }),
            () => DayCloseChange.findOneAndUpdate(filter, { $set: { amount: 1 } }),
            () => DayCloseChange.findByIdAndUpdate(doc._id, { $set: { amount: 1 } }),
            () => DayCloseChange.replaceOne(filter, change()),
            () => DayCloseChange.findOneAndReplace(filter, change()),
            () => DayCloseChange.deleteOne(filter),
            () => DayCloseChange.deleteMany(filter),
            () => DayCloseChange.findOneAndDelete(filter),
            () => DayCloseChange.findByIdAndDelete(doc._id),
            () => doc.deleteOne(),
            async () => { const d = await DayCloseChange.findById(doc._id); d.amount = 1; await d.save(); },
            async () => { const d = await DayCloseChange.findById(doc._id); await d.validate(); },
        ];
        for (const op of blocked) {
            await assert.rejects(op(), /immutable/);
        }
        const r = await raw(DayCloseChange, doc._id);
        assert.equal(r.amount, 500);
    });
});

describe("optional afterDayClose fields have no default", () => {
    test("Expense: normal create and load + save store none of the new fields", async () => {
        const doc = await Expense.create({ organizationId: org, branchId: branchA, category: "rent", amount: 100, createdBy: user });
        let r = await raw(Expense, doc._id);
        for (const f of ["afterDayClose", "closedDayReason", "closedDayBy"]) assert.equal(f in r, false, f);

        const loaded = await Expense.findById(doc._id);
        loaded.description = "edited";
        await loaded.save();
        r = await raw(Expense, doc._id);
        for (const f of ["afterDayClose", "closedDayReason", "closedDayBy"]) assert.equal(f in r, false, f);
        const lean = await Expense.findById(doc._id).lean();
        assert.equal(lean.afterDayClose, undefined);
    });

    test("Expense: stores the override fields when given; reason trimmed and capped at 300", async () => {
        const doc = await Expense.create({
            organizationId: org, branchId: branchA, category: "misc", amount: 50, createdBy: user,
            afterDayClose: true, closedDayReason: "  forgot the receipt ", closedDayBy: user,
        });
        const r = await raw(Expense, doc._id);
        assert.equal(r.afterDayClose, true);
        assert.equal(r.closedDayReason, "forgot the receipt");
        assert.equal(String(r.closedDayBy), String(user));
        await assert.rejects(Expense.create({
            organizationId: org, branchId: branchA, category: "misc", amount: 50, createdBy: user,
            closedDayReason: "x".repeat(301),
        }), /closedDayReason/);
    });

    test("old documents (inserted raw) read back without the fields", async () => {
        const { insertedId } = await Expense.collection.insertOne({
            organizationId: org, branchId: branchA, category: "rent", amount: 10, description: null,
            date: new Date(), createdBy: user, createdAt: new Date(), updatedAt: new Date(),
        });
        const doc = await Expense.findById(insertedId);
        assert.equal(doc.afterDayClose, undefined);
        assert.equal(doc.toObject().closedDayReason, undefined);
    });

    test("LedgerEntry, SupplierLedger, SaleReturn: normal inserts have no afterDayClose", async () => {
        const le = await LedgerEntry.create({
            organizationId: org, branchId: branchA, customerId: oid(), type: "payment",
            amount: 10, balanceAfter: 0, createdBy: user,
        });
        const sl = await SupplierLedger.create({
            organizationId: org, supplierId: oid(), branchId: branchA, type: "payment",
            amount: 10, balanceAfter: 0, createdBy: user,
        });
        const sr = await SaleReturn.create(returnDoc());
        assert.equal("afterDayClose" in await raw(LedgerEntry, le._id), false);
        assert.equal("afterDayClose" in await raw(SupplierLedger, sl._id), false);
        assert.equal("afterDayClose" in await raw(SaleReturn, sr._id), false);
    });

    test("SalaryPayment.payments[]: normal entries have no afterDayClose; flagged ones keep it", async () => {
        const doc = await SalaryPayment.create({
            organizationId: org, branchId: branchA, employeeId: oid(), month: "2026-11", amount: 300, createdBy: user,
            payments: [
                { amount: 100, paidAt: new Date(), branchId: branchA, createdBy: user },
                { amount: 200, paidAt: new Date(), branchId: branchA, createdBy: user, afterDayClose: true },
            ],
        });
        const r = await raw(SalaryPayment, doc._id);
        assert.equal("afterDayClose" in r.payments[0], false);
        assert.equal(r.payments[1].afterDayClose, true);
        assert.equal("afterDayClose" in r, false);
    });
});

describe("immutable ledgers accept afterDayClose on insert and still block updates", () => {
    test("LedgerEntry", async () => {
        const doc = await LedgerEntry.create({
            organizationId: org, branchId: branchA, customerId: oid(), type: "payment",
            amount: 25, balanceAfter: 0, createdBy: user, afterDayClose: true,
        });
        assert.equal((await raw(LedgerEntry, doc._id)).afterDayClose, true);
        const f = { _id: doc._id };
        for (const op of [
            () => LedgerEntry.updateOne(f, { $unset: { afterDayClose: 1 } }),
            () => LedgerEntry.updateMany(f, { $set: { afterDayClose: false } }),
            () => LedgerEntry.findOneAndUpdate(f, { $set: { afterDayClose: false } }),
            () => LedgerEntry.deleteOne(f),
            () => LedgerEntry.deleteMany(f),
            () => LedgerEntry.findOneAndDelete(f),
        ]) await assert.rejects(op(), /immutable/);
        assert.equal((await raw(LedgerEntry, doc._id)).afterDayClose, true);
    });

    test("SupplierLedger", async () => {
        const doc = await SupplierLedger.create({
            organizationId: org, supplierId: oid(), branchId: branchA, type: "payment",
            amount: 25, balanceAfter: 0, createdBy: user, afterDayClose: true,
        });
        assert.equal((await raw(SupplierLedger, doc._id)).afterDayClose, true);
        const f = { _id: doc._id };
        for (const op of [
            () => SupplierLedger.updateOne(f, { $set: { afterDayClose: false } }),
            () => SupplierLedger.updateMany(f, { $set: { afterDayClose: false } }),
            () => SupplierLedger.findOneAndUpdate(f, { $set: { afterDayClose: false } }),
            () => SupplierLedger.replaceOne(f, {}),
            () => SupplierLedger.deleteOne(f),
            () => SupplierLedger.deleteMany(f),
            () => SupplierLedger.findOneAndDelete(f),
            async () => { const d = await SupplierLedger.findById(doc._id); d.afterDayClose = false; await d.save(); },
        ]) await assert.rejects(op(), /immutable/);
        assert.equal((await raw(SupplierLedger, doc._id)).afterDayClose, true);
    });

    test("SaleReturn accepts the flag on insert (it has no immutability hooks today)", async () => {
        const doc = await SaleReturn.create(returnDoc({ afterDayClose: true }));
        assert.equal((await raw(SaleReturn, doc._id)).afterDayClose, true);
    });
});

/** All index names used by the winning plan (walks inputStage(s)). */
function indexesUsed(plan, out = []) {
    if (!plan) return out;
    if (plan.indexName) out.push(plan.indexName);
    if (plan.inputStage) indexesUsed(plan.inputStage, out);
    for (const s of plan.inputStages || []) indexesUsed(s, out);
    return out;
}
function findStage(plan, name) {
    if (!plan) return null;
    if (plan.stage === name) return plan;
    return findStage(plan.inputStage, name) || (plan.inputStages || []).map((s) => findStage(s, name)).find(Boolean) || null;
}
const winningPlan = (ex) => ex.queryPlanner.winningPlan.queryPlan || ex.queryPlanner.winningPlan;

describe("DayCloseChange queries use { organizationId, branchId, date }", () => {
    const qOrg = oid();
    before(async () => {
        // 2 branches × 60 days × 2 rows, plus another org, so a scan would be visible.
        const rows = [];
        for (const o of [qOrg, oid()]) {
            for (let d = 0; d < 60; d++) {
                const day = new Date(Date.UTC(2026, 10, 1) + d * 86400_000).toISOString().slice(0, 10);
                for (const b of [branchA, branchB]) {
                    for (let k = 0; k < 2; k++) {
                        rows.push({ ...change({ organizationId: o, branchId: b, date: day }), createdAt: new Date(), updatedAt: new Date() });
                    }
                }
            }
        }
        await DayCloseChange.collection.insertMany(rows);
    });

    test("{org, branch, date range}: IXSCAN with all three keys bounded, no wasted keys", async () => {
        const filter = { organizationId: qOrg, branchId: branchA, date: { $gte: "2026-12-01", $lt: "2027-01-01" } };
        const ex = await DayCloseChange.find(filter).lean().explain("executionStats");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), [INDEX_NAME]);
        assert.equal(findStage(plan, "COLLSCAN"), null);
        const ix = findStage(plan, "IXSCAN");
        assert.deepEqual(ix.indexBounds.date, ['["2026-12-01", "2027-01-01")']);
        assert.equal(ix.indexBounds.branchId.length, 1);
        const st = ex.executionStats;
        // Nov 1 + 59 days = Dec 30 → Dec 1..Dec 30 = 30 days × 2 rows.
        assert.equal(st.nReturned, 60);
        assert.equal(st.totalKeysExamined, 60);
        assert.equal(st.totalDocsExamined, 60);
    });

    test("org-only {org, date range}: same index, branchId unbounded, date bounded per branch", async () => {
        const filter = { organizationId: qOrg, date: { $gte: "2026-12-01", $lt: "2027-01-01" } };
        const ex = await DayCloseChange.find(filter).lean().explain("executionStats");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), [INDEX_NAME]);
        assert.equal(findStage(plan, "COLLSCAN"), null);
        const ix = findStage(plan, "IXSCAN");
        assert.deepEqual(ix.indexBounds.branchId, ["[MinKey, MaxKey]"]);
        assert.deepEqual(ix.indexBounds.date, ['["2026-12-01", "2027-01-01")']);
        const st = ex.executionStats;
        assert.equal(st.nReturned, 120);
        assert.equal(st.totalDocsExamined, 120);
        // Keys out of range are skipped by seeks (one extra key per branch at most).
        assert.ok(st.totalKeysExamined <= 120 + 2 * 2, `keys examined ${st.totalKeysExamined}`);
    });
});

describe("migrate:indexes plan on a database built before this step", () => {
    test("DayCloseChange is in the migration list", () => {
        assert.ok(INDEX_MODELS.includes(DayCloseChange));
        assert.equal(new Set(INDEX_MODELS).size, INDEX_MODELS.length);
    });

    test("dry-run: exactly 1 index to create, nothing to drop; the real run is then stable", async () => {
        // Production before this release has no DayCloseChange collection at all.
        await DayCloseChange.collection.drop();

        const plan = await indexPlan();
        const toCreate = plan.flatMap((p) => p.toCreate.map((spec) => ({ model: p.model, spec })));
        const toDrop = plan.flatMap((p) => p.toDrop.map((name) => ({ model: p.model, name })));
        assert.deepEqual(toDrop, [], "nothing to drop");
        assert.equal(toCreate.length, 1, JSON.stringify(toCreate));
        assert.equal(toCreate[0].model, "DayCloseChange");
        const keys = Array.isArray(toCreate[0].spec) ? toCreate[0].spec[0] : toCreate[0].spec;
        assert.deepEqual(keys, { organizationId: 1, branchId: 1, date: 1 });

        const dropped = await DayCloseChange.syncIndexes();
        assert.deepEqual(dropped, []);
        const names = (await DayCloseChange.collection.indexes()).map((i) => i.name).sort();
        assert.deepEqual(names, ["_id_", INDEX_NAME]);
        for (const p of await indexPlan()) {
            assert.deepEqual({ toCreate: p.toCreate, toDrop: p.toDrop }, { toCreate: [], toDrop: [] }, p.model);
        }
    });
});
