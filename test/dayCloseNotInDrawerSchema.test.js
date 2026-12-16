// Money accounts Phase 1 (Database): DayClose keeps breakdown.notInDrawer and
// detail.notInDrawerCount on create and on a re-close; old closes stay without them.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import DayClose from "../src/Schemas/dayClose.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const raw = (_id) => DayClose.collection.findOne({ _id });
const NOT_IN_DRAWER = { sales: 1500, customerPayments: 200, refunds: 50, expenses: 300, supplierPayments: 0, salary: 1000 };

let day = 0;
const close = (extra = {}) => ({
    organizationId: oid(), branchId: oid(), date: `2026-12-${String(++day).padStart(2, "0")}`,
    expectedCash: 1000, countedCash: 1000, difference: 0,
    breakdown: { cashSales: 1000, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: 0, expensesPaid: 0, supplierPayments: 0, salaryPayments: 0 },
    expensesIncluded: true, closedBy: oid(), status: "approved",
    ...extra,
});

describe("DayClose breakdown.notInDrawer", () => {
    test("a saved close keeps all 6 notInDrawer figures and detail.notInDrawerCount", async () => {
        const base = close();
        const doc = await DayClose.create({
            ...base,
            breakdown: { ...base.breakdown, notInDrawer: NOT_IN_DRAWER },
            detail: { cashSaleCount: 3, notInDrawerCount: 4 },
        });
        const r = await raw(doc._id);
        assert.deepEqual(r.breakdown.notInDrawer, NOT_IN_DRAWER);
        assert.equal(r.detail.notInDrawerCount, 4);
        const lean = await DayClose.findById(doc._id).lean();
        assert.deepEqual(lean.breakdown.notInDrawer, NOT_IN_DRAWER);
    });

    test("a close without it (and an old raw close) stores and reads back no notInDrawer", async () => {
        const doc = await DayClose.create(close());
        assert.equal("notInDrawer" in (await raw(doc._id)).breakdown, false);
        const { insertedId } = await DayClose.collection.insertOne({ ...close(), closedAt: new Date() });
        const old = await DayClose.findById(insertedId);
        assert.equal(old.toObject().breakdown.notInDrawer, undefined);
    });

    test("re-close through the workflow keeps the new notInDrawer; the attempt snapshot keeps the old one", async () => {
        const base = close({ status: "rejected" });
        const doc = await DayClose.create({ ...base, breakdown: { ...base.breakdown, notInDrawer: NOT_IN_DRAWER } });
        const old = (await raw(doc._id));
        const next = { ...NOT_IN_DRAWER, sales: 2500 };
        await DayClose.findOneAndUpdate(
            { _id: doc._id, status: "rejected" },
            {
                $push: { attempts: { breakdown: old.breakdown, detail: { notInDrawerCount: 1 }, status: "rejected" } },
                $set: { breakdown: { ...base.breakdown, notInDrawer: next }, detail: { notInDrawerCount: 2 }, status: "pending" },
            },
            { dayCloseWorkflow: true },
        );
        const r = await raw(doc._id);
        assert.deepEqual(r.breakdown.notInDrawer, next);
        assert.equal(r.detail.notInDrawerCount, 2);
        assert.deepEqual(r.attempts[0].breakdown.notInDrawer, NOT_IN_DRAWER);
        assert.equal(r.attempts[0].detail.notInDrawerCount, 1);
    });

    test("notInDrawer figures must be numbers", async () => {
        const base = close();
        await assert.rejects(
            DayClose.create({ ...base, breakdown: { ...base.breakdown, notInDrawer: { sales: "lots" } } }),
            /notInDrawer\.sales/,
        );
    });
});
