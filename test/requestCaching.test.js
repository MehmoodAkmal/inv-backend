// Per-instance caches (org status, permissions) must never serve stale data
// after a write in the same instance, and every response carries Server-Timing.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { orgStatusCache } from "../src/utils/ttlCache.js";
import { endOfKarachiDay } from "../src/utils/subscription.js";
import { addDays, todayLocal } from "../src/utils/period.js";

const M = (name) => mongoose.model(name);

describe("request caching and timing", () => {
    let app;
    before(async () => { app = await startApp(); });
    after(stopApp);

    test("suspending an organization takes effect on the next request", async () => {
        const ctx = await seedOrg();
        assert.equal((await ctx.api.get("/branches")).status, 200);

        // Cached as active now; a write must clear it
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { isActive: false } });
        const blocked = await ctx.api.get("/branches");
        assert.equal(blocked.status, 403);

        const org = await M("Organization").findById(ctx.org._id);
        org.isActive = true;
        await org.save();
        assert.equal((await ctx.api.get("/branches")).status, 200);
    });

    test("the org cache holds the raw access fields (an object, never renewals)", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, {
            $set: { subscriptionType: "paid", paidUntil: endOfKarachiDay(addDays(todayLocal(), 30)) },
            $push: { renewals: { at: new Date(), months: 1, from: null, to: new Date() } },
        });
        assert.equal(orgStatusCache.get(String(ctx.org._id)), undefined, "the write cleared it");
        assert.equal((await ctx.api.get("/branches")).status, 200);

        const cached = orgStatusCache.get(String(ctx.org._id));
        assert.equal(typeof cached, "object");
        assert.equal(cached.isActive, true);
        assert.equal(cached.subscriptionType, "paid");
        assert.ok(cached.paidUntil instanceof Date);
        assert.equal(cached.graceDays, 3);
        assert.ok("subscriptionStart" in cached);
        assert.ok(cached.createdAt instanceof Date);
        assert.equal("renewals" in cached, false);
        assert.equal("name" in cached, false);
    });

    test("renew and a type change clear the cache (expired → access again)", async () => {
        const previous = process.env.SUBSCRIPTION_ENFORCE;
        process.env.SUBSCRIPTION_ENFORCE = "true";
        try {
            const User = M("User");
            const superAdmin = await User.findOne({ role: "superAdmin" })
                ?? await User.create({
                    firstName: "Super", lastName: "Admin", email: process.env.SUPER_EMAIL,
                    password: process.env.SUPER_PASS, role: "superAdmin",
                });
            const superToken = jwt.sign(
                { id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 },
                process.env.ACCESS_SECRET, { expiresIn: "1h" }
            );
            const asSuper = (method, path, body) => request(app)[method](`/api/v1${path}`)
                .set("Authorization", `Bearer ${superToken}`).send(body);

            const ctx = await seedOrg();
            const old = addDays(todayLocal(), -10);
            await M("Organization").updateOne({ _id: ctx.org._id },
                { $set: { subscriptionType: "paid", paidUntil: endOfKarachiDay(old) } });

            // Cached as expired now
            assert.equal((await ctx.api.get("/branches")).status, 403);
            assert.ok(orgStatusCache.get(String(ctx.org._id)));

            const renew = await asSuper("post", `/admin/organizations/${ctx.org._id}/renew`,
                { months: 1, expectedPaidUntil: old });
            assert.equal(renew.status, 200, renew.body.message);
            assert.equal(orgStatusCache.get(String(ctx.org._id)), undefined);
            assert.equal((await ctx.api.get("/branches")).status, 200);

            // Back to an old date (cached as expired), then a type change
            await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { paidUntil: endOfKarachiDay(old) } });
            assert.equal((await ctx.api.get("/branches")).status, 403);
            const plan = await asSuper("patch", `/admin/organizations/${ctx.org._id}/plan`,
                { subscriptionType: "unlimited" });
            assert.equal(plan.status, 200, plan.body.message);
            assert.equal(orgStatusCache.get(String(ctx.org._id)), undefined);
            assert.equal((await ctx.api.get("/branches")).status, 200);
        } finally {
            if (previous === undefined) delete process.env.SUBSCRIPTION_ENFORCE;
            else process.env.SUBSCRIPTION_ENFORCE = previous;
        }
    });

    test("responses carry a Server-Timing header", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.get("/branches");
        assert.match(res.headers["server-timing"] ?? "", /db;dur=[\d.]+, total;dur=[\d.]+/);
    });
});
