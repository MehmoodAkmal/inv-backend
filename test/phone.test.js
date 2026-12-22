// QA Phase 1 fixes, step B1, item 19: Pakistani mobile numbers.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { normalizePkMobile, resolvePhoneUpdate, PHONE_MESSAGE } from "../src/utils/phone.js";

const M = (name) => mongoose.model(name);
let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

describe("normalizePkMobile", () => {
    test("accepts the usual ways of typing a mobile number", () => {
        for (const raw of [
            "03001234567", "0300 1234567", "0300-1234567", "(0300) 123-4567", "+923001234567", "+92 300 1234567",
            "00923001234567", "923001234567", "+92-300-1234567", "0092 (300) 1234567",
        ]) assert.equal(normalizePkMobile(raw), "03001234567", raw);
    });
    test("refuses everything else", () => {
        for (const raw of ["123", "0300123456", "030012345678", "04211234567", "02112345678", "3001234567",
            "+9230012345", "abc", "0300-123-45a7", "+1 3001234567", "0300+1234567", "92300123456", "+923001234567890"]) {
            assert.equal(normalizePkMobile(raw), null, raw);
        }
        assert.equal(normalizePkMobile(""), null);
        assert.equal(normalizePkMobile(null), null);
        assert.equal(normalizePkMobile("   "), null);
    });
});

describe("resolvePhoneUpdate", () => {
    test("not sent or unchanged leaves the stored value alone, even when it is old and bad", () => {
        assert.equal(resolvePhoneUpdate("12345", undefined), undefined);
        assert.equal(resolvePhoneUpdate("12345", "12345"), undefined);
        assert.equal(resolvePhoneUpdate("12345", " 12345 "), undefined);
        assert.equal(resolvePhoneUpdate("03001234567", "0300 1234567"), undefined);
        assert.equal(resolvePhoneUpdate(null, ""), undefined);
    });
    test("a changed number is checked and normalized; empty clears", () => {
        assert.equal(resolvePhoneUpdate("12345", "+92 301 1234567"), "03011234567");
        assert.equal(resolvePhoneUpdate("03001234567", ""), null);
        assert.equal(resolvePhoneUpdate("03001234567", null), null);
        assert.throws(() => resolvePhoneUpdate("03001234567", "999"), (e) => e.status === 400 && e.field === "phone" && e.message === PHONE_MESSAGE);
    });
});

describe("customers", () => {
    test("create stores the normalized number and refuses a bad one", async () => {
        const ctx = await seedOrg();
        const ok = await ctx.api.post("/customers", { branchId: ctx.branch._id.toString(), name: "Ali", phone: "+92 300 1234567" });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(ok.body.data.phone, "03001234567");

        const bad = await ctx.api.post("/customers", { branchId: ctx.branch._id.toString(), name: "Bilal", phone: "12345" });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.equal(bad.body.errors.phone, PHONE_MESSAGE);

        const empty = await ctx.api.post("/customers", { branchId: ctx.branch._id.toString(), name: "Chand", phone: "" });
        assert.equal(empty.status, 201);
        assert.equal(empty.body.data.phone, null);
    });

    test("update checks the phone only when it changed", async () => {
        const ctx = await seedOrg();
        // An old customer with a bad number (saved before the rule existed).
        const old = await M("Customer").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Old Timer", phone: "12345",
        });
        const sameBad = await ctx.api.put(`/customers/${old._id}`, { name: "Old Timer Sons", phone: "12345" });
        assert.equal(sameBad.status, 200, sameBad.body.message);
        assert.equal(sameBad.body.data.phone, "12345");

        const changedBad = await ctx.api.put(`/customers/${old._id}`, { phone: "999" });
        assert.equal(changedBad.status, 400);
        assert.equal(changedBad.body.errors.phone, PHONE_MESSAGE);

        const fixed = await ctx.api.put(`/customers/${old._id}`, { phone: "0321-1234567" });
        assert.equal(fixed.status, 200, fixed.body.message);
        assert.equal(fixed.body.data.phone, "03211234567");

        const cleared = await ctx.api.put(`/customers/${old._id}`, { phone: "" });
        assert.equal(cleared.status, 200);
        assert.equal(cleared.body.data.phone, null);
    });
});

describe("suppliers", () => {
    test("create normalizes, refuses a landline; update only when changed", async () => {
        const ctx = await seedOrg();
        const ok = await ctx.api.post("/suppliers", { name: "Kissan", phone: "0092 333 1234567" });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(ok.body.data.phone, "03331234567");

        const landline = await ctx.api.post("/suppliers", { name: "Lahore Seeds", phone: "042-35761234" });
        assert.equal(landline.status, 400);
        assert.equal(landline.body.errors.phone, PHONE_MESSAGE);

        const old = await M("Supplier").create({ organizationId: ctx.org._id, name: "Old Supplier", phone: "042-111" });
        const keep = await ctx.api.put(`/suppliers/${old._id}`, { name: "Old Supplier Ltd", phone: "042-111" });
        assert.equal(keep.status, 200, keep.body.message);
        assert.equal(keep.body.data.phone, "042-111");
        const change = await ctx.api.put(`/suppliers/${old._id}`, { phone: "042-222" });
        assert.equal(change.status, 400);
        const good = await ctx.api.put(`/suppliers/${old._id}`, { phone: "03451234567" });
        assert.equal(good.status, 200);
        assert.equal(good.body.data.phone, "03451234567");
    });
});

describe("employees", () => {
    test("create and update", async () => {
        const ctx = await seedOrg();
        const body = { branchId: ctx.branch._id.toString(), name: "Salman", monthlySalary: 30000 };
        const bad = await ctx.api.post("/employees", { ...body, phone: "1234" });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.errors.phone, PHONE_MESSAGE);

        const ok = await ctx.api.post("/employees", { ...body, phone: "+92 300 1234567" });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(ok.body.data.phone, "03001234567");

        const old = await M("Employee").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Old Emp", phone: "555", monthlySalary: 100 });
        const keep = await ctx.api.put(`/employees/${old._id}`, { monthlySalary: 200, phone: "555" });
        assert.equal(keep.status, 200, keep.body.message);
        assert.equal(keep.body.data.phone, "555");
        const change = await ctx.api.put(`/employees/${old._id}`, { phone: "556" });
        assert.equal(change.status, 400);
        assert.equal(change.body.errors.phone, PHONE_MESSAGE);
        const good = await ctx.api.put(`/employees/${old._id}`, { phone: "0300 7654321" });
        assert.equal(good.status, 200);
        assert.equal(good.body.data.phone, "03007654321");
    });
});

describe("account settings phone", () => {
    test("checked only when it changed, stored normalized", async () => {
        const ctx = await seedOrg();
        await M("User").updateOne({ _id: ctx.admin._id }, { $set: { phone: "12345", email: "phoneowner@example.com" } });
        const profile = (phone) => ctx.api.put("/account/profile", {
            firstName: "Owner", lastName: "Test", email: "phoneowner@example.com", phone,
        });
        const same = await profile("12345");
        assert.equal(same.status, 200, same.body.message);
        assert.equal(same.body.user.phone, "12345");

        const bad = await profile("999");
        assert.equal(bad.status, 400);
        assert.equal(bad.body.errors.phone, PHONE_MESSAGE);

        const good = await profile("+92 300 1234567");
        assert.equal(good.status, 200, good.body.message);
        assert.equal(good.body.user.phone, "03001234567");

        const cleared = await profile("");
        assert.equal(cleared.status, 200);
        assert.equal(cleared.body.user.phone, null);
    });
});

describe("super admin new client", () => {
    test("owner phone is validated and stored normalized", async () => {
        const User = M("User");
        let superAdmin = await User.findOne({ role: "superAdmin" });
        if (!superAdmin) {
            try {
                superAdmin = await User.create({ firstName: "Super", lastName: "Admin", email: process.env.SUPER_EMAIL, password: process.env.SUPER_PASS, role: "superAdmin" });
            } catch { superAdmin = await User.findOne({ role: "superAdmin" }); }
        }
        const token = jwt.sign({ id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 }, process.env.ACCESS_SECRET, { expiresIn: "1h" });
        const post = (body) => request(app).post("/api/v1/admin/organizations").set("Authorization", `Bearer ${token}`).send(body);
        const base = (n, phone) => ({
            businessName: `Phone Store ${n}`, ownerFirstName: "Ahmed", ownerLastName: "Raza",
            ownerEmail: `phoneowner${n}@example.com`, ownerPhone: phone, maxBranches: 2, subscriptionType: "trial",
        });
        const bad = await post(base(1, "1234"));
        assert.equal(bad.status, 400);
        assert.equal(bad.body.errors.ownerPhone, PHONE_MESSAGE);

        const ok = await post(base(2, "+92 300 1234567"));
        assert.equal(ok.status, 201, ok.body.message);
        const owner = await User.findOne({ email: "phoneowner2@example.com" }).lean();
        assert.equal(owner.phone, "03001234567");

        const none = await post(base(3, ""));
        assert.equal(none.status, 201, none.body.message);
    });
});
