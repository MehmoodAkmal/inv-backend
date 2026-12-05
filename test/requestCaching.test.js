// Per-instance caches (org status, permissions) must never serve stale data
// after a write in the same instance, and every response carries Server-Timing.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg } from "./helpers.js";

const M = (name) => mongoose.model(name);

describe("request caching and timing", () => {
    before(startApp);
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

    test("responses carry a Server-Timing header", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.get("/branches");
        assert.match(res.headers["server-timing"] ?? "", /db;dur=[\d.]+, total;dur=[\d.]+/);
    });
});
