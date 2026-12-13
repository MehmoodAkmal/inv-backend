// Day close Phase 1, Step A (money out): schema + index checks.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";
import Expense from "../src/Schemas/expense.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const org = oid();
const branchA = oid();
const branchB = oid();
const user = oid();
const today = todayLocal();
const start = localMidnight(today);
const end = localMidnight(addDays(today, 1));
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000);

/** All index names used by the winning plan (walks inputStage(s)). */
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
function winningPlan(explain) {
    // find().explain() → queryPlanner; aggregate().explain() → stages[0].$cursor or queryPlanner
    const qp = explain.queryPlanner
        || explain.stages?.[0]?.$cursor?.queryPlanner;
    return qp.winningPlan.queryPlan || qp.winningPlan;
}

describe("SalaryPayment.payments[]", () => {
    test("a record without payments stays without it (no default [])", async () => {
        const doc = await SalaryPayment.create({
            organizationId: org, branchId: branchA, employeeId: oid(), month: "2026-01",
            amount: 1000, paidOn: new Date("2026-01-20T10:00:00Z"), createdBy: user,
        });
        const raw = await SalaryPayment.collection.findOne({ _id: doc._id });
        assert.equal("payments" in raw, false);

        // load + save another field must not write payments: []
        const loaded = await SalaryPayment.findById(doc._id);
        loaded.note = "x";
        await loaded.save();
        const raw2 = await SalaryPayment.collection.findOne({ _id: doc._id });
        assert.equal("payments" in raw2, false);
    });

    test("legacy back-fill runs once ($exists:false guard)", async () => {
        const paidOn = new Date("2026-02-15T09:00:00Z");
        const doc = await SalaryPayment.create({
            organizationId: org, branchId: branchA, employeeId: oid(), month: "2026-02",
            amount: 5000, paidOn, createdBy: user,
        });
        const backfill = () => SalaryPayment.updateOne(
            { _id: doc._id, payments: { $exists: false } },
            { $set: { payments: [{ amount: 5000, paidAt: paidOn, legacy: true }] } },
        );
        assert.equal((await backfill()).modifiedCount, 1);
        assert.equal((await backfill()).modifiedCount, 0);
        const fresh = await SalaryPayment.findById(doc._id).lean();
        assert.equal(fresh.payments.length, 1);
        assert.equal(fresh.payments[0].legacy, true);
        assert.equal(fresh.payments[0]._id, undefined); // no per-entry _id (smaller docs)
        assert.equal(fresh.amount, 5000);
        assert.equal(fresh.paidOn.getTime(), paidOn.getTime());
    });

    test("payment entries validate amount and paidAt", async () => {
        await assert.rejects(SalaryPayment.create({
            organizationId: org, branchId: branchA, employeeId: oid(), month: "2026-03",
            amount: 10, createdBy: user, payments: [{ amount: 0, branchId: branchA }],
        }), /payments/);
    });
});

describe("money-out query shapes use the new indexes", () => {
    before(async () => {
        // Noise across 2 branches and ~30 days so the planner has a real choice.
        const sal = [], led = [], sup = [], exp = [];
        for (let i = 0; i < 60; i++) {
            const branch = i % 2 ? branchA : branchB;
            const at = hoursAgo(i * 12);
            sal.push({
                organizationId: org, branchId: branch, employeeId: oid(), month: `2025-${String((i % 12) + 1).padStart(2, "0")}`,
                amount: 100, paidOn: at, status: "paid", note: null, createdBy: user,
                ...(i % 5 === 0 ? {} : { payments: [
                    { amount: 60, paidAt: at, branchId: branch, createdBy: user, note: null },
                    { amount: 40, paidAt: hoursAgo(i * 12 + 30), branchId: i % 3 ? branchA : branchB, createdBy: user, note: null },
                ] }),
            });
            led.push({
                organizationId: org, branchId: branch, customerId: oid(), type: i % 3 ? "payment" : "sale",
                amount: 10, balanceAfter: 0, referenceSaleId: null, note: null, createdBy: user,
                createdAt: at, updatedAt: at,
            });
            sup.push({
                organizationId: org, supplierId: oid(), branchId: branch, type: i % 2 ? "payment" : "purchase",
                amount: 10, balanceAfter: 0, refType: null, refId: null, note: null, createdBy: user,
                createdAt: at, updatedAt: at,
            });
            exp.push({
                organizationId: org, branchId: branch, category: "misc", amount: 5, description: null,
                date: at, createdBy: user, createdAt: at, updatedAt: at,
            });
        }
        await Promise.all([
            SalaryPayment.collection.insertMany(sal),
            LedgerEntry.collection.insertMany(led),
            SupplierLedger.collection.insertMany(sup),
            Expense.collection.insertMany(exp),
        ]);
    });

    test("expenses by {org, branch, date range} → organizationId_1_branchId_1_date_-1", async () => {
        const ex = await Expense.find({ organizationId: org, branchId: branchA, date: { $gte: start, $lt: end } })
            .select("amount").lean().explain("queryPlanner");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), ["organizationId_1_branchId_1_date_-1"]);
        assert.ok(!stages(plan).includes("COLLSCAN"));
    });

    test("supplier payments by {org, branch, type, createdAt range} → new SupplierLedger index", async () => {
        const ex = await SupplierLedger.find({ organizationId: org, branchId: branchA, type: "payment", createdAt: { $gte: start, $lt: end } })
            .select("amount").lean().explain("queryPlanner");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), ["organizationId_1_branchId_1_type_1_createdAt_-1"]);
        assert.ok(!stages(plan).includes("COLLSCAN"));
    });

    test("customer payments (existing day close query) → new LedgerEntry branch index", async () => {
        const ex = await LedgerEntry.find({
            organizationId: org, branchId: branchA, createdAt: { $gte: start, $lt: end }, type: "payment",
            atSale: { $ne: true },
            $nor: [{ referenceSaleId: { $ne: null }, note: "Partial payment at time of sale", clientRequestId: { $exists: false } }],
        }).select("amount").lean().explain("queryPlanner");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), ["organizationId_1_branchId_1_createdAt_-1"]);
        assert.ok(!stages(plan).includes("COLLSCAN"));
    });

    test("salary aggregate ($elemMatch → $unwind → $match → $group) → payments multikey index, both bounds", async () => {
        const entry = { branchId: branchA, paidAt: { $gte: start, $lt: end }, legacy: { $ne: true } };
        const pipeline = [
            { $match: { organizationId: org, payments: { $elemMatch: entry } } },
            { $project: { payments: 1 } },
            { $unwind: "$payments" },
            { $match: { "payments.branchId": branchA, "payments.paidAt": { $gte: start, $lt: end }, "payments.legacy": { $ne: true } } },
            { $group: { _id: null, total: { $sum: "$payments.amount" }, count: { $sum: 1 } } },
        ];
        const ex = await SalaryPayment.aggregate(pipeline).explain("queryPlanner");
        const plan = winningPlan(ex);
        assert.deepEqual(indexesUsed(plan), ["organizationId_1_payments.branchId_1_payments.paidAt_1"]);
        assert.ok(!stages(plan).includes("COLLSCAN"));

        // Both array fields are bounded (compound multikey bounds via $elemMatch).
        const ixscan = (function find(p) { return p.stage === "IXSCAN" ? p : find(p.inputStage); })(plan);
        assert.equal(ixscan.isMultiKey, true);
        assert.equal(ixscan.indexBounds["payments.branchId"].length, 1);
        assert.notDeepEqual(ixscan.indexBounds["payments.paidAt"], ["[MinKey, MaxKey]"]);

        // And the pipeline returns the right sum.
        const [res] = await SalaryPayment.aggregate(pipeline);
        const expected = await SalaryPayment.collection.find({ organizationId: org }).toArray();
        let total = 0, count = 0;
        for (const d of expected) for (const p of d.payments || []) {
            if (String(p.branchId) === String(branchA) && p.paidAt >= start && p.paidAt < end && p.legacy !== true) {
                total += p.amount; count += 1;
            }
        }
        assert.equal(res?.total ?? 0, total);
        assert.equal(res?.count ?? 0, count);
    });
});

describe("migrate:indexes plan on a database built before Step A", () => {
    test("creates exactly the 3 new indexes and drops nothing", async () => {
        const created = {
            LedgerEntry: "organizationId_1_branchId_1_createdAt_-1",
            SupplierLedger: "organizationId_1_branchId_1_type_1_createdAt_-1",
            SalaryPayment: "organizationId_1_payments.branchId_1_payments.paidAt_1",
        };
        // Simulate production before this release: the new indexes do not exist yet.
        for (const [name, index] of Object.entries(created)) {
            await mongoose.model(name).collection.dropIndex(index);
        }
        for (const [name, index] of Object.entries(created)) {
            const model = mongoose.model(name);
            const { toDrop, toCreate } = await model.diffIndexes();
            assert.deepEqual(toDrop, [], `${name} must drop nothing`);
            assert.equal(toCreate.length, 1, `${name} creates one index`);
            const keys = Array.isArray(toCreate[0]) ? toCreate[0][0] : toCreate[0];
            assert.equal(Object.entries(keys).map(([k, v]) => `${k}_${v}`).join("_"), index);
        }
        // Apply (what the owner's run does) and check the result is stable.
        for (const name of Object.keys(created)) {
            const dropped = await mongoose.model(name).syncIndexes();
            assert.deepEqual(dropped, []);
            const again = await mongoose.model(name).diffIndexes();
            assert.deepEqual(again, { toDrop: [], toCreate: [] });
        }
    });
});
