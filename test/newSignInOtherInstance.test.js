// Each server instance remembers a person's tokenVersion for up to a minute.
// After a password reset on ANOTHER instance, the new sign-in carries a higher
// version than the remembered one and must work here at once.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";

describe("a new sign-in on an instance that remembers the old version", () => {
    let app;
    before(async () => { app = await startApp(); });
    after(stopApp);

    const User = () => mongoose.model("User");
    // The raw driver skips the Mongoose hooks, so this instance's cache stays
    // as it was: exactly what a write by another instance looks like from here.
    const writeElsewhere = (id, set) => User().collection.updateOne({ _id: id }, { $set: set });
    const tokenFor = (ctx, tv, secret = process.env.ACCESS_SECRET) => jwt.sign(
        { id: ctx.admin._id, role: "admin", organizationId: ctx.org._id, branchId: null, tv }, secret, { expiresIn: "1h" });
    const get = (token) => request(app).get("/api/v1/branches").set("Authorization", `Bearer ${token}`);

    /** Runs fn and returns how often a user was read from the database for the session check. */
    async function countReads(fn) {
        const original = User().findById;
        let reads = 0;
        User().findById = function (...args) { reads += 1; return original.apply(this, args); };
        try { await fn(); } finally { User().findById = original; }
        return reads;
    }

    test("the new token works at once and the old one stops", async () => {
        const ctx = await seedOrg();
        assert.equal((await get(tokenFor(ctx, 0))).status, 200); // version 0 remembered
        await writeElsewhere(ctx.admin._id, { tokenVersion: 1 });

        assert.equal((await get(tokenFor(ctx, 1))).status, 200);
        assert.equal((await get(tokenFor(ctx, 0))).status, 401);
    });

    test("many requests at once share one extra read, and all pass", async () => {
        const ctx = await seedOrg();
        await get(tokenFor(ctx, 0));
        await writeElsewhere(ctx.admin._id, { tokenVersion: 1 });
        const reads = await countReads(async () => {
            const all = await Promise.all(Array.from({ length: 10 }, () => get(tokenFor(ctx, 1))));
            assert.deepEqual(all.map((r) => r.status), Array(10).fill(200));
        });
        assert.ok(reads <= 2, `${reads} reads`); // a late arrival may start before the first answer is stored
    });

    test("a version the database does not have costs one read, not one per request", async () => {
        const ctx = await seedOrg();
        await get(tokenFor(ctx, 0));
        const reads = await countReads(async () => {
            for (let i = 0; i < 6; i += 1) assert.equal((await get(tokenFor(ctx, 9))).status, 401);
        });
        assert.equal(reads, 1);
        assert.equal((await get(tokenFor(ctx, 0))).status, 200, "the real session is untouched");
    });

    test("forged and old tokens cause no read at all", async () => {
        const ctx = await seedOrg();
        await writeElsewhere(ctx.admin._id, { tokenVersion: 3 });
        await get(tokenFor(ctx, 3));
        const reads = await countReads(async () => {
            for (let i = 0; i < 5; i += 1) {
                assert.equal((await get(tokenFor(ctx, 99 + i, "wrong-secret"))).status, 401);
                assert.equal((await get(tokenFor(ctx, 2))).status, 401);
            }
        });
        assert.equal(reads, 0);
    });

    test("a person switched off elsewhere is still refused with a higher version", async () => {
        const ctx = await seedOrg();
        await get(tokenFor(ctx, 0));
        await writeElsewhere(ctx.admin._id, { tokenVersion: 1, isActive: false });
        assert.equal((await get(tokenFor(ctx, 1))).status, 401);
    });
});
