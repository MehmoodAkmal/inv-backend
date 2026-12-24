// POST /staff/:id/reset-password (plans/phase-4-contract.md), and the
// 8-character minimum wherever a password is set.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg as makeOrg, staffUser as makeStaff } from "./helpers.js";
import { generateTemporaryPassword } from "../src/utils/password.js";
import { signupSchema } from "../src/validation/auth.js";

const User = () => mongoose.model("User");

// Signing in needs a real-looking email: joi refuses the .local ones from the helpers
const withRealEmail = async (user) => {
    user.email = user.email.replace("test.local", "test.com");
    await user.save();
};
const seedOrg = async () => {
    const made = await makeOrg();
    await withRealEmail(made.admin);
    return made;
};
const staffUser = async (...args) => {
    const made = await makeStaff(...args);
    await withRealEmail(made.user);
    return made;
};

describe("the owner resets a staff password", () => {
    let app;
    let ctx;
    before(async () => { app = await startApp(); ctx = await seedOrg(); });
    after(stopApp);

    const login = (email, password) => request(app).post("/api/v1/login").send({ email, password });
    const reset = (id, api = ctx.api) => api.post(`/staff/${id}/reset-password`);

    for (const role of ["cashier", "manager"]) {
        test(`${role}: a new password, shown once, and every old session ends`, async () => {
            const { user } = await staffUser(ctx, role, ctx.branch._id);
            const old = (await login(user.email, "password123")).body.token;
            const profile = (token) => request(app).get("/api/v1/account/profile").set("Authorization", `Bearer ${token}`);
            assert.equal((await profile(old)).status, 200);

            const res = await reset(user._id);
            assert.equal(res.status, 200);
            assert.equal(res.get("Cache-Control"), "no-store");
            const { staff, temporaryPassword } = res.body.data;
            assert.deepEqual(staff, {
                _id: String(user._id), firstName: user.firstName, lastName: user.lastName, email: user.email, role,
            });
            assert.match(temporaryPassword, /^[A-Za-z2-9]{12}$/);
            const stored = await User().findById(user._id).select("+password").lean();
            assert.ok(!JSON.stringify(stored).includes(temporaryPassword));

            assert.equal((await profile(old)).status, 401);
            assert.equal((await login(user.email, "password123")).status, 400);
            const fresh = await login(user.email, temporaryPassword);
            assert.equal(fresh.status, 200);
            assert.equal(fresh.body.user.mustChangePassword, true);
            assert.equal((await profile(fresh.body.token)).status, 200);
        });
    }

    test("the new password works at once after too many wrong tries, and only that person is cleared", async () => {
        const [a, b] = [await staffUser(ctx, "cashier", ctx.branch._id), await staffUser(ctx, "cashier", ctx.branch._id)];
        for (const { user } of [a, b]) {
            for (let i = 0; i < 5; i += 1) await login(user.email, "wrong-password");
            assert.equal((await login(user.email, "password123")).status, 429);
        }
        const { temporaryPassword } = (await reset(a.user._id)).body.data;
        assert.equal((await login(a.user.email, temporaryPassword)).status, 200);
        assert.equal((await login(b.user.email, "password123")).status, 429);
    });

    test("404 for another shop's staff, the owner, an unknown or a malformed id: nothing changes", async () => {
        const other = await seedOrg();
        const theirs = await staffUser(other, "cashier", other.branch._id);
        for (const id of [theirs.user._id, ctx.admin._id, other.admin._id, new mongoose.Types.ObjectId(), "not-an-id"]) {
            const res = await reset(id);
            assert.equal(res.status, 404, String(id));
            assert.equal(res.body.data, undefined);
        }
        for (const email of [theirs.user.email, ctx.admin.email]) {
            assert.equal((await login(email, "password123")).status, 200);
        }
    });

    test("409 STAFF_INACTIVE for a person who is switched off", async () => {
        const { user } = await staffUser(ctx, "cashier", ctx.branch._id);
        await User().updateOne({ _id: user._id }, { $set: { isActive: false } });
        const res = await reset(user._id);
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "STAFF_INACTIVE");
        assert.equal((await User().findById(user._id).lean()).tokenVersion, 0);
    });

    test("403 for a manager and a cashier, 401 without a token", async () => {
        const { user } = await staffUser(ctx, "cashier", ctx.branch._id);
        for (const role of ["manager", "cashier"]) {
            const { api } = await staffUser(ctx, role, ctx.branch._id);
            assert.equal((await reset(user._id, api)).status, 403);
        }
        assert.equal((await request(app).post(`/api/v1/staff/${user._id}/reset-password`)).status, 401);
        assert.equal((await login(user.email, "password123")).status, 200);
    });

    test("a new password needs 8 characters: create staff, change password, signup, and the schema", async () => {
        const staff = (password, email) => ctx.api.post("/staff", {
            firstName: "New", lastName: "Person", email, password, role: "cashier", branchId: String(ctx.branch._id),
        });
        const short = await staff("1234567", "seven@test.com");
        assert.equal(short.status, 400);
        assert.ok(short.body.errors.password);
        assert.equal((await staff("12345678", "eight@test.com")).status, 201);

        const { api } = await staffUser(ctx, "cashier", ctx.branch._id);
        const change = (p) => api.put("/account/change-password", { currentPassword: "password123", newPassword: p, confirmPassword: p });
        const refused = await change("1234567");
        assert.equal(refused.status, 400);
        assert.deepEqual(refused.body.errors, { newPassword: "New password must be at least 8 characters long" });
        assert.equal((await change("12345678")).status, 200);

        const signup = (password) => signupSchema.validate({
            firstName: "Ali", lastName: "Khan", email: "a@test.com", organizationName: "Shop", password,
        }).error;
        assert.ok(signup("1234567"));
        assert.equal(signup("12345678"), undefined);
        await assert.rejects(User().create({ firstName: "A", lastName: "B", email: "x@test.com", password: "1234567" }), /password/);
        for (let i = 0; i < 200; i += 1) assert.equal(generateTemporaryPassword().length, 12);
    });
});
