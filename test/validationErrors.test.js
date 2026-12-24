// Forms phase 1: error responses keep `success` and `message` unchanged and add
// `code` plus a per-field `errors` map so forms can show messages under fields.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import joi from "joi";
import request from "supertest";
import express from "express";
import { startApp, stopApp, seedOrg, createItem, stockIn, cashSale } from "./helpers.js";
import { joiFieldErrors, validateInput } from "../src/utils/validation.js";
import { AppError, sendError } from "../src/utils/transaction.js";

let app;
let superToken;
let counter = 0;

before(async () => {
    app = await startApp();
    const User = mongoose.model("User");
    let superAdmin = await User.findOne({ role: "superAdmin" });
    if (!superAdmin) {
        try {
            superAdmin = await User.create({
                firstName: "Super", lastName: "Admin",
                email: process.env.SUPER_EMAIL,
                password: process.env.SUPER_PASS,
                role: "superAdmin",
            });
        } catch {
            superAdmin = await User.findOne({ role: "superAdmin" });
        }
    }
    superToken = jwt.sign(
        { id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 },
        process.env.ACCESS_SECRET,
        { expiresIn: "1h" }
    );
});
after(async () => { await stopApp(); });

const call = (method, path, token, body) => {
    let req = request(app)[method](`/api/v1${path}`);
    if (token) req = req.set("Authorization", `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
};

const clientBody = (overrides = {}) => {
    counter += 1;
    return {
        businessName: `Validation Store ${counter}`,
        ownerFirstName: "Ahmed",
        ownerLastName: "Raza",
        ownerEmail: `validation${counter}@example.com`,
        maxBranches: 1,
        subscriptionType: "trial",
        ...overrides,
    };
};

describe("validation helpers (unit)", () => {
    const schema = joi.object({
        name: joi.string().required(),
        items: joi.array().items(joi.object({ quantity: joi.number().min(1).required() })),
    });

    test("joiFieldErrors joins nested paths with dots, first message per path", () => {
        const { error } = validateInput(schema, { items: [{ quantity: 1 }, { quantity: 0 }] });
        const errors = joiFieldErrors(error);
        assert.equal(errors.name, '"name" is required');
        assert.equal(errors["items.1.quantity"], '"items[1].quantity" must be greater than or equal to 1');
        assert.deepEqual(Object.keys(errors).sort(), ["items.1.quantity", "name"]);

        const nested = joiFieldErrors(schema.validate({ name: "x", items: [{ quantity: "abc" }] }).error);
        assert.deepEqual(Object.keys(nested), ["items.0.quantity"]);
    });

    test("validateInput keeps the same message as abortEarly: true", () => {
        const input = { items: [{ quantity: 0 }] };
        const old = schema.validate(input);
        const { error } = validateInput(schema, input);
        assert.equal(error.message, old.error.message);
        assert.equal(error.details.length, 2);
    });

    test("object-level errors (no path) are left out of the map", () => {
        const s = joi.object({ a: joi.string() }).min(1);
        const { error } = validateInput(s, {});
        assert.equal(error.message, '"value" must have at least 1 key');
        assert.deepEqual(joiFieldErrors(error), {});
    });

    test("AppError with a field adds code and errors; without options the body is unchanged", async () => {
        const mini = express();
        mini.get("/field", (req, res) =>
            sendError(res, new AppError(409, "SKU already used", { code: "DUPLICATE", field: "sku" }), "t"));
        mini.get("/plain", (req, res) => sendError(res, new AppError(400, "Not enough stock"), "t"));

        const a = await request(mini).get("/field");
        assert.equal(a.status, 409);
        assert.deepEqual(a.body, {
            success: false, message: "SKU already used", code: "DUPLICATE", errors: { sku: "SKU already used" },
        });

        const b = await request(mini).get("/plain");
        assert.equal(b.status, 400);
        assert.deepEqual(b.body, { success: false, message: "Not enough stock" });
    });
});

describe("migrated endpoints", () => {
    test("customer create without name: 400, unchanged message, VALIDATION_ERROR, errors.name", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/customers", { branchId: String(ctx.branch._id), phone: "0300" });
        assert.equal(res.status, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, '"name" is required');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.name, '"name" is required');
    });

    test("customer update collects every field error", async () => {
        const ctx = await seedOrg();
        const created = await ctx.api.post("/customers", { branchId: String(ctx.branch._id), name: "Bilal" });
        assert.equal(created.status, 201, created.body.message);
        const res = await ctx.api.put(`/customers/${created.body.data._id}`, { name: "B", phone: "x".repeat(30) });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"name" length must be at least 2 characters long');
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["name", "phone"]);
    });

    test("supplier invalid body: errors map per field", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/suppliers", { phone: "1".repeat(40), openingBalance: -5 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"name" is required');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["name", "openingBalance", "phone"]);

        const pay = await ctx.api.post(`/suppliers/${new mongoose.Types.ObjectId()}/payments`, { amount: 0 });
        assert.equal(pay.status, 400);
        assert.equal(pay.body.message, '"amount" must be greater than or equal to 0.01');
        assert.equal(pay.body.errors.amount, pay.body.message);
    });

    test("createClient: invalid body maps to field names; duplicate owner email is 409 DUPLICATE", async () => {
        const bad = await call("post", "/admin/organizations", superToken,
            clientBody({ ownerEmail: "not-an-email", maxBranches: 0 }));
        assert.equal(bad.status, 400);
        assert.equal(bad.body.message, '"ownerEmail" must be a valid email');
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(bad.body.errors).sort(), ["maxBranches", "ownerEmail"]);

        const body = clientBody();
        const first = await call("post", "/admin/organizations", superToken, body);
        assert.equal(first.status, 201, first.body.message);

        const dup = await call("post", "/admin/organizations", superToken,
            clientBody({ ownerEmail: body.ownerEmail.toUpperCase() }));
        assert.equal(dup.status, 409);
        assert.deepEqual(dup.body, {
            success: false,
            message: "An account with this email already exists",
            code: "DUPLICATE",
            errors: { ownerEmail: "An account with this email already exists" },
        });
    });

    test("plan update: invalid body maps to field names", async () => {
        const client = await call("post", "/admin/organizations", superToken, clientBody());
        assert.equal(client.status, 201, client.body.message);
        const res = await call("patch", `/admin/organizations/${client.body.data.organization._id}/plan`, superToken,
            { subscriptionPlan: "gold", maxBranches: 0 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"subscriptionPlan" must be one of [free, basic, pro]');
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["maxBranches", "subscriptionPlan"]);
    });

    test("login: validation errors per field; wrong password stays a plain 400", async () => {
        const res = await call("post", "/login", null, { email: "nope", password: "1" });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"email" must be a valid email');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["email", "password"]);

        const body = clientBody();
        assert.equal((await call("post", "/admin/organizations", superToken, body)).status, 201);
        const wrong = await call("post", "/login", null, { email: body.ownerEmail, password: "wrong-pass" });
        assert.equal(wrong.status, 400);
        assert.deepEqual(wrong.body, { success: false, message: "Invalid Email or Password" });
    });

    test("signup (when enabled): validation map and duplicate email is 409 DUPLICATE errors.email", async () => {
        const previous = process.env.ALLOW_PUBLIC_SIGNUP;
        process.env.ALLOW_PUBLIC_SIGNUP = "true";
        try {
            const bad = await call("post", "/signup", null, { firstName: "A", email: "x" });
            assert.equal(bad.status, 400);
            assert.equal(bad.body.message, '"firstName" length must be at least 2 characters long');
            assert.equal(bad.body.code, "VALIDATION_ERROR");
            assert.deepEqual(Object.keys(bad.body.errors).sort(),
                ["email", "firstName", "lastName", "organizationName", "password"]);

            const body = clientBody();
            assert.equal((await call("post", "/admin/organizations", superToken, body)).status, 201);
            const dup = await call("post", "/signup", null, {
                firstName: "Self", lastName: "Signup", email: body.ownerEmail,
                password: "password123", organizationName: "Dup Store",
            });
            assert.equal(dup.status, 409);
            assert.deepEqual(dup.body, {
                success: false, message: "Email already exists", code: "DUPLICATE",
                errors: { email: "Email already exists" },
            });
        } finally {
            if (previous === undefined) delete process.env.ALLOW_PUBLIC_SIGNUP;
            else process.env.ALLOW_PUBLIC_SIGNUP = previous;
        }
    });
});

// Forms phase 2: Counter and money. Status and message stay exactly as before.
describe("phase 2: business rules tagged with a field", () => {
    test("discount more than the subtotal: 400, same message, errors.discount", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const res = await ctx.api.post("/sales", { ...cashSale(ctx, item._id, 1), discount: 200, amountPaid: 0 });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, {
            success: false,
            message: "Discount cannot be more than the subtotal",
            code: "BUSINESS_RULE",
            errors: { discount: "Discount cannot be more than the subtotal" },
        });
    });

    test("cash sale not fully paid, and paid over the total: errors.amountPaid", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const short = await ctx.api.post("/sales", { ...cashSale(ctx, item._id, 1), amountPaid: 100 });
        assert.equal(short.status, 400);
        assert.equal(short.body.message, "Cash sales require full payment. Expected 150, received 100");
        assert.equal(short.body.code, "BUSINESS_RULE");
        assert.deepEqual(short.body.errors, { amountPaid: short.body.message });

        const cust = await ctx.api.post("/customers", { branchId: String(ctx.branch._id), name: "Credit Buyer" });
        assert.equal(cust.status, 201, cust.body.message);
        const over = await ctx.api.post("/sales", {
            ...cashSale(ctx, item._id, 1), paymentType: "credit", customerId: cust.body.data._id, amountPaid: 200,
        });
        assert.equal(over.status, 400);
        assert.equal(over.body.message, "Amount paid cannot exceed the total amount");
        assert.deepEqual(over.body.errors, { amountPaid: over.body.message });
    });

    test("supplier overpayment: 400, same message, errors.amount", async () => {
        const ctx = await seedOrg();
        const sup = await ctx.api.post("/suppliers", { name: "Kissan Seeds", openingBalance: 100 });
        assert.equal(sup.status, 201, sup.body.message);
        const res = await ctx.api.post(`/suppliers/${sup.body.data._id}/payments`,
            { amount: 150, branchId: String(ctx.branch._id) });
        assert.equal(res.status, 400);
        assert.equal(res.body.message,
            "Payment exceeds what you owe this supplier (balance: 100.00). Send allowAdvance: true to pay in advance.");
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { amount: res.body.message });
    });

    test("stock in with paidAmount over the value: errors.paidAmount", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const sup = await ctx.api.post("/suppliers", { name: "Paid Too Much" });
        assert.equal(sup.status, 201, sup.body.message);
        const res = await ctx.api.post("/stock/add", {
            itemId: item._id, branchId: String(ctx.branch._id), quantity: 5, costPrice: 100,
            supplierId: sup.body.data._id, paidAmount: 501,
        });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "paidAmount cannot be more than the stock value (500)");
        assert.deepEqual(res.body.errors, { paidAmount: res.body.message });
    });

    test("customer overpayment: 400, same message, errors.amount", async () => {
        const ctx = await seedOrg();
        const cust = await ctx.api.post("/customers", { branchId: String(ctx.branch._id), name: "Bilal", openingBalance: 50 });
        assert.equal(cust.status, 201, cust.body.message);
        const res = await ctx.api.post("/payments",
            { customerId: cust.body.data._id, branchId: String(ctx.branch._id), amount: 80 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "Payment exceeds outstanding balance (balance: 50.00)");
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { amount: res.body.message });
    });
});

describe("phase 2: migrated body validation", () => {
    test("record payment invalid body: first message, errors map for every field", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/payments", { amount: 0 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"customerId" is required');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["amount", "branchId", "customerId"]);
    });

    test("day close invalid body: errors map", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/day-close", { date: "12-12-2026", countedCash: -1 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"date" must be a date in YYYY-MM-DD format');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["countedCash", "date"]);
    });

    test("return invalid body: errors map with nested item paths", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post(`/sales/${new mongoose.Types.ObjectId()}/returns`,
            { items: [{ itemId: "bad", quantity: 0 }], reason: "x".repeat(201) });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"items[0].itemId" length must be 24 characters long');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors).sort(), ["items.0.itemId", "items.0.quantity", "reason"]);
    });

    test("sale review invalid body: errors.resolution", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post(`/sales/${new mongoose.Types.ObjectId()}/review`, { resolution: "nope" });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"resolution" must be one of [stock_corrected, accepted, stock_put_back]');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(Object.keys(res.body.errors), ["resolution"]);
    });

    test("sale create stays abortEarly: one message, one field in errors", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/sales", { paymentType: "card", items: [], amountPaid: -1 });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, '"paymentType" must be one of [cash, credit]');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.deepEqual(res.body.errors, { paymentType: res.body.message });
    });
});
