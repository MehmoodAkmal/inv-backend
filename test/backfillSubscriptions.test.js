// Subscription expiry (Database): npm run backfill:subscriptions.
// The pure planner plus dry run / apply / re-run on the in-memory replica set.
import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Organization from "../src/Schemas/organization.js";
import { endOfKarachiDay } from "../src/utils/subscription.js";
import {
    planSubscriptionBackfill, backfillSubscriptions, describeTarget, ORG_PROJECTION,
} from "../src/db/backfillSubscriptions.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date("2026-12-16T06:00:00.000Z"); // 16 Dec 2026, 11:00 Karachi
const iso = (d) => new Date(d).toISOString();

describe("planSubscriptionBackfill (pure)", () => {
    test("sets only missing fields; typed orgs are left alone", () => {
        const created = new Date("2026-03-01T20:00:00Z"); // 2 Mar Karachi
        const docs = [
            { _id: oid(), name: "Dated", isActive: true, paidUntil: endOfKarachiDay("2027-02-01"), createdAt: created },
            { _id: oid(), name: "Undated", isActive: true, paidUntil: null, createdAt: created },
            { _id: oid(), name: "Has start+grace", isActive: true, paidUntil: endOfKarachiDay("2027-02-01"),
                subscriptionStart: new Date("2026-01-01T19:00:00Z"), graceDays: 5, createdAt: created },
            { _id: oid(), name: "Typed", isActive: true, subscriptionType: "trial", paidUntil: endOfKarachiDay("2026-12-20") },
        ];
        const plan = planSubscriptionBackfill(docs, NOW);
        assert.equal(plan.unchanged, 1);
        assert.equal(plan.changes.length, 3);
        assert.equal(plan.ops.length, 3);

        const [dated, undated, partial] = plan.changes;
        assert.equal(dated.set.subscriptionType, "paid");
        assert.equal(iso(dated.set.subscriptionStart), "2026-03-01T19:00:00.000Z"); // Karachi midnight of 2 Mar
        assert.equal(dated.set.graceDays, 3);
        assert.equal(undated.set.subscriptionType, "unlimited");
        assert.deepEqual(Object.keys(partial.set), ["subscriptionType"]);

        for (const op of plan.ops) {
            assert.deepEqual(op.updateOne.filter.subscriptionType, { $exists: false });
            assert.deepEqual(Object.keys(op.updateOne.update), ["$set"]);
        }
        assert.equal(plan.byStatus.active.length, 2);
        assert.equal(plan.byStatus.unlimited.length, 1);
        assert.equal(plan.byStatus.due_soon.length, 1);
        assert.equal(plan.byStatus.due_soon[0].type, "trial");
    });

    test("createdAt missing → start from the ObjectId time", () => {
        const _id = mongoose.Types.ObjectId.createFromTime(Math.floor(Date.parse("2025-07-10T21:00:00Z") / 1000));
        const plan = planSubscriptionBackfill([{ _id, name: "Old", paidUntil: null }], NOW);
        assert.equal(iso(plan.changes[0].set.subscriptionStart), "2025-07-10T19:00:00.000Z"); // 11 Jul Karachi
    });

    test("report: groups by status and lists would-be-blocked (active orgs only)", () => {
        const docs = [
            { _id: oid(), name: "Expired", isActive: true, paidUntil: endOfKarachiDay("2026-12-01") },
            { _id: oid(), name: "Expired suspended", isActive: false, paidUntil: endOfKarachiDay("2026-12-01") },
            { _id: oid(), name: "Grace", isActive: true, paidUntil: endOfKarachiDay("2026-12-14") },
            { _id: oid(), name: "Paid no date", isActive: true, subscriptionType: "paid", paidUntil: null },
            { _id: oid(), name: "Unlimited old date", isActive: true, subscriptionType: "unlimited", paidUntil: endOfKarachiDay("2020-01-01") },
        ];
        const plan = planSubscriptionBackfill(docs, NOW);
        assert.deepEqual(plan.byStatus.expired.map((r) => r.name), ["Expired", "Expired suspended"]);
        assert.deepEqual(plan.wouldBlock.map((r) => r.name), ["Expired"]);
        assert.equal(plan.wouldBlock[0].graceEndsOn, "2026-12-04");
        assert.deepEqual(plan.byStatus.grace.map((r) => r.name), ["Grace"]);
        assert.deepEqual(plan.byStatus.no_date.map((r) => r.name), ["Paid no date"]);
        assert.deepEqual(plan.byStatus.unlimited.map((r) => r.name), ["Unlimited old date"]);
    });

    test("empty input", () => {
        const plan = planSubscriptionBackfill([], NOW);
        assert.equal(plan.ops.length, 0);
        assert.equal(plan.wouldBlock.length, 0);
    });

    test("projection never reads renewals", () => {
        assert.equal("renewals" in ORG_PROJECTION, false);
    });
});

describe("backfillSubscriptions (DB)", () => {
    let ids;
    beforeEach(async () => {
        await Organization.collection.deleteMany({});
        ids = { dated: oid(), undated: oid(), typed: oid(), expired: oid() };
        const createdAt = new Date("2026-05-05T10:00:00Z");
        await Organization.collection.insertMany([
            { _id: ids.dated, name: "Dated", isActive: true, paidUntil: endOfKarachiDay("2027-03-31"), createdAt },
            { _id: ids.undated, name: "Undated", isActive: true, paidUntil: null, subscriptionStatus: "trial", createdAt },
            { _id: ids.typed, name: "Typed", isActive: true, subscriptionType: "trial",
                subscriptionStart: new Date("2026-12-09T19:00:00Z"), paidUntil: endOfKarachiDay("2026-12-24"), graceDays: 2, createdAt },
            { _id: ids.expired, name: "Expired", isActive: true, paidUntil: new Date("2026-11-30T00:00:00Z"), createdAt },
        ]);
    });
    const raw = (_id) => Organization.collection.findOne({ _id });

    test("dry run writes nothing", async () => {
        const out = await backfillSubscriptions({ dryRun: true, now: NOW });
        assert.equal(out.total, 4);
        assert.equal(out.changes.length, 3);
        assert.equal(out.result, null);
        assert.deepEqual(out.wouldBlock.map((r) => r.name), ["Expired"]);
        assert.equal("subscriptionType" in await raw(ids.dated), false);
        assert.equal("graceDays" in await raw(ids.undated), false);
    });

    test("apply sets the missing fields, then a re-run changes nothing", async () => {
        const before = await raw(ids.typed);
        const out = await backfillSubscriptions({ now: NOW });
        assert.equal(out.result.modifiedCount, 3);

        const dated = await raw(ids.dated);
        assert.equal(dated.subscriptionType, "paid");
        assert.equal(iso(dated.subscriptionStart), "2026-05-04T19:00:00.000Z");
        assert.equal(dated.graceDays, 3);
        assert.equal(iso(dated.paidUntil), iso(endOfKarachiDay("2027-03-31")), "paidUntil untouched");

        const undated = await raw(ids.undated);
        assert.equal(undated.subscriptionType, "unlimited");
        assert.equal(undated.subscriptionStatus, "trial", "legacy field kept");

        assert.equal((await raw(ids.expired)).subscriptionType, "paid");
        assert.deepEqual(await raw(ids.typed), before, "already-typed org untouched");

        const again = await backfillSubscriptions({ now: NOW });
        assert.equal(again.changes.length, 0);
        assert.equal(again.ops.length, 0);
        assert.equal(again.unchanged, 4);
        assert.equal(again.result, null);
        assert.deepEqual(again.wouldBlock.map((r) => r.name), ["Expired"], "report is the same after the backfill");
    });

    test("compare-and-set: an org typed meanwhile is not overwritten", async () => {
        const plan = planSubscriptionBackfill(
            await Organization.find({}, ORG_PROJECTION).lean(), NOW,
        );
        // Super Admin sets a type between the read and the write
        await Organization.collection.updateOne({ _id: ids.undated }, { $set: { subscriptionType: "trial" } });
        const res = await Organization.bulkWrite(plan.ops, { ordered: false });
        assert.equal(res.modifiedCount, 2);
        assert.equal((await raw(ids.undated)).subscriptionType, "trial");
    });

    test("describeTarget flags remote hosts and hides credentials", () => {
        assert.equal(describeTarget("mongodb://127.0.0.1:27017/dukaan_dev?replicaSet=rs0").isLocal, true);
        const remote = describeTarget("mongodb+srv://user:secret@cluster.example.net/app");
        assert.equal(remote.isLocal, false);
        assert.equal(JSON.stringify(remote).includes("secret"), false);
    });
});
