// Forms phase 5a: staff, account and branch endpoints keep their status and
// `message` text and add `code` plus a per-field `errors` map.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { createStaffSchema, updateStaffSchema } from "../src/validation/auth.js";
import {
    updateProfileSchema,
    changePasswordSchema,
    updateOrganizationSchema,
    skipSetupStepSchema,
} from "../src/validation/account.js";
import { createBranchSchema, updateBranchSchema } from "../src/validation/branch.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

/** The message the old `schema.validate(body)` (abortEarly) call returned. */
const oldMessage = (schema, body) => schema.validate(body).error.message;

const FAKE_ID = "0123456789abcdef01234567";

function staffBody(ctx, overrides = {}) {
    return {
        firstName: "Sara", lastName: "Khan",
        email: `sara${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`,
        password: "secret123", role: "cashier", branchId: String(ctx.branch._id),
        ...overrides,
    };
}

describe("staff", () => {
    test("create with several bad fields: 400, unchanged message, errors for each field", async () => {
        const ctx = await seedOrg();
        const body = { firstName: "S", email: "not-an-email", password: "123", role: "owner" };
        const res = await ctx.api.post("/staff", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, oldMessage(createStaffSchema, body));
        assert.equal(res.body.message, '"firstName" length must be at least 2 characters long');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.firstName, res.body.message);
        assert.equal(res.body.errors.lastName, '"lastName" is required');
        assert.equal(res.body.errors.email, '"email" must be a valid email');
        assert.equal(res.body.errors.password, '"password" length must be at least 6 characters long');
        assert.match(res.body.errors.role, /^"role" must be one of/);
        assert.equal(res.body.errors.branchId, '"branchId" is required');
    });

    test("duplicate email: 409, same message, DUPLICATE with errors.email", async () => {
        const ctx = await seedOrg();
        const first = await ctx.api.post("/staff", staffBody(ctx, { email: "dup.staff@example.com" }));
        assert.equal(first.status, 201, JSON.stringify(first.body));

        const res = await ctx.api.post("/staff", staffBody(ctx, { email: "Dup.Staff@example.com" }));
        assert.equal(res.status, 409);
        assert.equal(res.body.message, "Email already exists");
        assert.equal(res.body.code, "DUPLICATE");
        assert.deepEqual(res.body.errors, { email: "Email already exists" });
        // The password is never echoed back.
        assert.ok(!JSON.stringify(res.body).includes("secret123"));
    });

    test("unknown branch on create and update: 400 Invalid branch with errors.branchId", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/staff", staffBody(ctx, { branchId: FAKE_ID }));
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "Invalid branch");
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { branchId: "Invalid branch" });

        const created = await ctx.api.post("/staff", staffBody(ctx));
        assert.equal(created.status, 201);
        const upd = await ctx.api.put(`/staff/${created.body.data.id}`, { branchId: FAKE_ID });
        assert.equal(upd.status, 400);
        assert.equal(upd.body.message, "Invalid branch");
        assert.equal(upd.body.code, "BUSINESS_RULE");
        assert.deepEqual(upd.body.errors, { branchId: "Invalid branch" });
    });

    test("update with bad fields: errors map; empty body keeps message with no field", async () => {
        const ctx = await seedOrg();
        const created = await ctx.api.post("/staff", staffBody(ctx));
        assert.equal(created.status, 201);
        const id = created.body.data.id;

        const body = { firstName: "A", isActive: "maybe" };
        const bad = await ctx.api.put(`/staff/${id}`, body);
        assert.equal(bad.status, 400);
        assert.equal(bad.body.message, oldMessage(updateStaffSchema, body));
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.equal(bad.body.errors.firstName, bad.body.message);
        assert.equal(bad.body.errors.isActive, '"isActive" must be a boolean');

        const empty = await ctx.api.put(`/staff/${id}`, {});
        assert.equal(empty.status, 400);
        assert.equal(empty.body.message, '"value" must have at least 1 key');
        assert.deepEqual(empty.body.errors, {});

        const ok = await ctx.api.put(`/staff/${id}`, { firstName: "Sana" });
        assert.equal(ok.status, 200);
        assert.equal(ok.body.data.firstName, "Sana");
    });
});

describe("account", () => {
    test("profile with bad fields: errors map", async () => {
        const ctx = await seedOrg();
        const body = { firstName: "", email: "nope" };
        const res = await ctx.api.put("/account/profile", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(updateProfileSchema, body));
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.firstName, res.body.message);
        assert.equal(res.body.errors.lastName, '"lastName" is required');
        assert.equal(res.body.errors.email, '"email" must be a valid email');
    });

    test("profile email used by another account: 409, same message, errors.email", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        await mongoose.model("User").updateOne({ _id: other.admin._id }, { $set: { email: "taken.owner@example.com" } });
        const res = await ctx.api.put("/account/profile", {
            firstName: "Owner", lastName: "Test", email: "Taken.Owner@example.com",
        });
        const message = "This email address is already in use by another account.";
        assert.equal(res.status, 409);
        assert.equal(res.body.message, message);
        assert.equal(res.body.code, "DUPLICATE");
        assert.deepEqual(res.body.errors, { email: message });
    });

    test("change password with bad body: custom messages per field", async () => {
        const ctx = await seedOrg();
        const body = { currentPassword: "", newPassword: "123", confirmPassword: "456" };
        const res = await ctx.api.put("/account/change-password", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(changePasswordSchema, body));
        assert.equal(res.body.message, "Current password is required");
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(res.body.errors, {
            currentPassword: "Current password is required",
            newPassword: "New password must be at least 6 characters long",
            confirmPassword: "Confirm password does not match new password",
        });
    });

    test("wrong current password: 400, same message, errors.currentPassword", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.put("/account/change-password", {
            currentPassword: "wrong-password", newPassword: "newpass123", confirmPassword: "newpass123",
        });
        const message = "Current password does not match. Please verify and try again.";
        assert.equal(res.status, 400);
        assert.equal(res.body.message, message);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { currentPassword: message });
        assert.ok(!JSON.stringify(res.body).includes("wrong-password"));
    });

    test("keeping a temporary password: 400, same message, errors.newPassword", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        await mongoose.model("User").updateOne({ _id: cashier.user._id }, { $set: { mustChangePassword: true } });
        const res = await cashier.api.put("/account/change-password", {
            currentPassword: "password123", newPassword: "password123", confirmPassword: "password123",
        });
        const message = "Please choose a new password that is different from the temporary one.";
        assert.equal(res.status, 400);
        assert.equal(res.body.message, message);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { newPassword: message });
    });

    test("organization with bad body: custom message and errors map", async () => {
        const ctx = await seedOrg();
        const body = { name: "A", adjustmentApprovalLimit: -1 };
        const res = await ctx.api.put("/account/organization", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(updateOrganizationSchema, body));
        assert.equal(res.body.message, "Organization name must be at least 2 characters");
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.name, res.body.message);
        assert.equal(res.body.errors.adjustmentApprovalLimit, '"adjustmentApprovalLimit" must be greater than or equal to 0');
    });

    test("skip setup step with a bad step: errors.step", async () => {
        const ctx = await seedOrg();
        const body = { step: "items" };
        const res = await ctx.api.put("/account/setup-status/skip", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(skipSetupStepSchema, body));
        assert.equal(res.body.message, "Only the team and first sale steps can be skipped");
        assert.deepEqual(res.body.errors, { step: res.body.message });
    });
});

describe("branches", () => {
    test("create with bad fields: errors map", async () => {
        const ctx = await seedOrg();
        const body = { name: "A", address: "x".repeat(301) };
        const res = await ctx.api.post("/branches", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(createBranchSchema, body));
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.name, res.body.message);
        assert.equal(res.body.errors.address, '"address" length must be less than or equal to 300 characters long');
    });

    test("plan limit stays a whole-form error with no code or field", async () => {
        const ctx = await seedOrg(); // maxBranches defaults to 1 and the org already has one
        const res = await ctx.api.post("/branches", { name: "Second Branch" });
        assert.equal(res.status, 400);
        assert.match(res.body.message, /^Your plan allows 1 active branch and you already have 1\./);
        assert.equal(res.body.code, undefined);
        assert.equal(res.body.errors, undefined);
    });

    test("update with bad name: errors.name; empty body keeps message with no field", async () => {
        const ctx = await seedOrg();
        const id = String(ctx.branch._id);
        const bad = await ctx.api.put(`/branches/${id}`, { name: "A" });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.message, oldMessage(updateBranchSchema, { name: "A" }));
        assert.deepEqual(bad.body.errors, { name: bad.body.message });

        const empty = await ctx.api.put(`/branches/${id}`, {});
        assert.equal(empty.status, 400);
        assert.equal(empty.body.message, '"value" must have at least 1 key');
        assert.deepEqual(empty.body.errors, {});
    });
});
