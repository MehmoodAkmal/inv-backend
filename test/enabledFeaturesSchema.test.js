// organization.enabledFeatures: absent means "everything", so nothing may
// write it into an old org by accident. The cached access read carries it.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { orgStatusCache } from "../src/utils/ttlCache.js";

const M = (name) => mongoose.model(name);
// The stored document, without mongoose defaults or casting
const raw = (id) => M("Organization").collection.findOne({ _id: id });

describe("organization enabledFeatures", () => {
    let app;
    before(async () => { app = await startApp(); });
    after(stopApp);

    test("a save or status toggle on an old org never creates the field", async () => {
        const ctx = await seedOrg();
        // An org as stored before the field existed
        const _id = new mongoose.Types.ObjectId();
        await M("Organization").collection.insertOne({ _id, name: "Old Shop", isActive: true });

        const doc = await M("Organization").findById(_id);
        assert.equal(doc.enabledFeatures, undefined);
        doc.name = "Old Shop Renamed";
        await doc.save();
        assert.equal("enabledFeatures" in await raw(_id), false);

        const superAdmin = await M("User").findOne({ role: "superAdmin" }); // created on connect
        const token = jwt.sign(
            { id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 },
            process.env.ACCESS_SECRET, { expiresIn: "1h" }
        );
        for (const isActive of [false, true]) {
            const res = await request(app).patch(`/api/v1/admin/organizations/${_id}/toggle-status`)
                .set("Authorization", `Bearer ${token}`);
            assert.equal(res.status, 200, res.body.message);
            const stored = await raw(_id);
            assert.equal(stored.isActive, isActive);
            assert.equal("enabledFeatures" in stored, false);
        }

        // A newly created org has no field either
        assert.equal("enabledFeatures" in await raw(ctx.org._id), false);
    });

    test("the cached access fields carry enabledFeatures, and a write clears them", async () => {
        const ctx = await seedOrg();
        const key = String(ctx.org._id);
        const cachedAfterRequest = async () => {
            assert.equal((await ctx.api.get("/branches")).status, 200);
            return orgStatusCache.get(key);
        };

        assert.equal((await cachedAfterRequest()).enabledFeatures, undefined, "absent = everything");

        for (const features of [["udhaar", "expenses"], []]) {
            await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { enabledFeatures: features } });
            assert.equal(orgStatusCache.get(key), undefined, "the write cleared it");
            assert.deepEqual((await cachedAfterRequest()).enabledFeatures, features);
        }

        await M("Organization").updateOne({ _id: ctx.org._id }, { $unset: { enabledFeatures: 1 } });
        assert.equal((await cachedAfterRequest()).enabledFeatures, undefined);
    });
});
