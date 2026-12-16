// Subscription expiry (Database): Organization schema fields and the
// MongoDB mirror (typeExpr / subscriptionStatusExpr) vs the JS helper.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Organization from "../src/Schemas/organization.js";
import {
    endOfKarachiDay, subscriptionStatus, subscriptionType, subscriptionStatusExpr, typeExpr,
} from "../src/utils/subscription.js";
import { addDays } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();

describe("Organization schema", () => {
    test("new org: no subscriptionType default, start null, graceDays 3, no renewals array", async () => {
        const org = await Organization.create({ name: "Schema Shop" });
        const raw = await Organization.collection.findOne({ _id: org._id });
        assert.equal("subscriptionType" in raw, false);
        assert.equal(raw.subscriptionStart, null);
        assert.equal(raw.graceDays, 3);
        assert.equal("renewals" in raw, false);
    });

    test("findById + save on a legacy org never writes a subscriptionType", async () => {
        const _id = oid();
        await Organization.collection.insertOne({ _id, name: "Legacy", isActive: true, paidUntil: null });
        const doc = await Organization.findById(_id);
        doc.isActive = false;
        await doc.save();
        const raw = await Organization.collection.findOne({ _id });
        assert.equal("subscriptionType" in raw, false);
        assert.equal(raw.isActive, false);
    });

    test("subscriptionType enum and graceDays 2..5 whole numbers", async () => {
        await assert.rejects(Organization.create({ name: "Bad", subscriptionType: "free" }), /subscriptionType/);
        for (const g of [1, 6, 2.5]) {
            await assert.rejects(Organization.create({ name: "Bad", graceDays: g }), /graceDays/, String(g));
        }
        for (const t of ["trial", "paid", "unlimited"]) {
            const ok = await Organization.create({ name: `Ok ${t}`, subscriptionType: t, graceDays: 5 });
            assert.equal(ok.subscriptionType, t);
        }
    });

    test("renewals: $push + $slice -24 keeps the last 24, no _id on entries", async () => {
        const org = await Organization.create({ name: "Renew Shop", subscriptionType: "paid" });
        const by = oid();
        for (let i = 1; i <= 25; i += 1) {
            await Organization.updateOne({ _id: org._id }, {
                $push: {
                    renewals: {
                        $each: [{ at: new Date(), by, months: i, from: null, to: endOfKarachiDay("2027-01-31") }],
                        $slice: -24,
                    },
                },
            });
        }
        const raw = await Organization.collection.findOne({ _id: org._id });
        assert.equal(raw.renewals.length, 24);
        assert.equal(raw.renewals[0].months, 2);
        assert.equal(raw.renewals[23].months, 25);
        assert.equal("_id" in raw.renewals[0], false);
        assert.deepEqual(Object.keys(raw.renewals[0]).sort(), ["at", "by", "from", "months", "to"]);
    });
});

describe("$expr parity with the JS helper", () => {
    const TAG = "parity";
    const days = ["2026-11-01", "2026-12-09", "2026-12-12", "2026-12-13", "2026-12-15", "2026-12-16",
        "2026-12-19", "2026-12-20", "2026-12-22", "2026-12-23", "2027-01-31"];
    const nows = [
        "2026-12-15T18:59:59.999Z", "2026-12-15T19:00:00.000Z", // 15 → 16 Dec local midnight
        "2026-12-16T06:00:00.000Z",
        "2026-12-19T18:59:59.999Z", "2026-12-19T19:00:00.000Z",
        "2026-12-20T00:00:00.000Z", // UTC midnight = 05:00 Karachi
    ].map((s) => new Date(s));

    before(async () => {
        const docs = [];
        const types = [undefined, "trial", "paid", "unlimited", null, "bogus"];
        const graces = [undefined, null, 2, 3, 5];
        const stores = [
            undefined, null,
            ...days.map((d) => endOfKarachiDay(d)),
            ...days.map((d) => new Date(`${d}T00:00:00.000Z`)),
        ];
        for (const t of types) {
            for (const p of stores) {
                for (const g of graces) {
                    const doc = { _id: oid(), name: TAG };
                    if (t !== undefined) doc.subscriptionType = t;
                    if (p !== undefined) doc.paidUntil = p;
                    if (g !== undefined) doc.graceDays = g;
                    docs.push(doc);
                }
            }
        }
        await Organization.collection.insertMany(docs);
    });

    test("type and status match for every type, legacy docs and Karachi boundaries", async () => {
        const docs = await Organization.find({ name: TAG }, { subscriptionType: 1, paidUntil: 1, graceDays: 1 }).lean();
        assert.ok(docs.length > 500);
        const byId = new Map(docs.map((d) => [String(d._id), d]));
        const seen = new Set();
        for (const now of nows) {
            const rows = await Organization.aggregate([
                { $match: { name: TAG } },
                { $project: { type: typeExpr(), status: subscriptionStatusExpr(now) } },
            ]);
            assert.equal(rows.length, docs.length);
            for (const r of rows) {
                const doc = byId.get(String(r._id));
                const js = subscriptionStatus(doc, now);
                assert.equal(r.type, subscriptionType(doc), `type ${JSON.stringify(doc)}`);
                assert.equal(r.status, js.status, `status at ${now.toISOString()} for ${JSON.stringify(doc)}`);
                seen.add(js.status);
            }
        }
        assert.deepEqual([...seen].sort(), ["active", "due_soon", "expired", "grace", "no_date", "unlimited"]);
    });

    test("works as a $match filter", async () => {
        const now = new Date("2026-12-16T06:00:00.000Z");
        const docs = await Organization.find({ name: TAG }, { subscriptionType: 1, paidUntil: 1, graceDays: 1 }).lean();
        for (const status of ["expired", "grace", "due_soon", "no_date", "unlimited", "active"]) {
            const n = await Organization.countDocuments({
                name: TAG, $expr: { $eq: [subscriptionStatusExpr(now), status] },
            });
            assert.equal(n, docs.filter((d) => subscriptionStatus(d, now).status === status).length, status);
        }
        const trials = await Organization.countDocuments({ name: TAG, $expr: { $eq: [typeExpr(), "trial"] } });
        assert.equal(trials, docs.filter((d) => subscriptionType(d) === "trial").length);
    });

    test("grace boundary: last grace day vs the next local midnight", async () => {
        const _id = oid();
        await Organization.collection.insertOne({ _id, name: "edge", subscriptionType: "paid", paidUntil: endOfKarachiDay("2026-12-20"), graceDays: 3 });
        const statusAt = async (iso) => (await Organization.aggregate([
            { $match: { _id } }, { $project: { s: subscriptionStatusExpr(new Date(iso)) } },
        ]))[0].s;
        assert.equal(await statusAt("2026-12-23T18:59:59.999Z"), "grace");
        assert.equal(await statusAt("2026-12-23T19:00:00.000Z"), "expired");
        assert.equal(addDays("2026-12-20", 3), "2026-12-23");
    });
});
