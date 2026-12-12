// Forms phase 4b: expense, salary and employee endpoints keep their status and
// `message` text and add `code` plus a per-field `errors` map.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { createExpenseSchema, updateExpenseSchema } from "../src/validation/expense.js";
import { recordSalaryPaymentSchema } from "../src/validation/salary.js";
import { createEmployeeSchema, updateEmployeeSchema } from "../src/validation/employee.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

/** The message the old `schema.validate(body)` (abortEarly) call returned. */
const oldMessage = (schema, body) => schema.validate(body).error.message;

const FAKE_ID = "0123456789abcdef01234567";

async function makeEmployee(ctx, overrides = {}) {
    const res = await ctx.api.post("/employees", {
        branchId: String(ctx.branch._id), name: "Ali Raza", monthlySalary: 30000, ...overrides,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data;
}

describe("expenses", () => {
    test("create with several bad fields: 400, unchanged message, errors for each field", async () => {
        const ctx = await seedOrg();
        const body = { category: "food", amount: 0 };
        const res = await ctx.api.post("/expenses", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, oldMessage(createExpenseSchema, body));
        assert.equal(res.body.message, '"branchId" is required');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.branchId, '"branchId" is required');
        assert.match(res.body.errors.category, /^"category" must be one of/);
        assert.equal(res.body.errors.amount, '"amount" must be greater than or equal to 0.01');
    });

    test("create with a future date: errors.date", async () => {
        const ctx = await seedOrg();
        const body = { branchId: String(ctx.branch._id), category: "rent", amount: 100, date: "2999-01-01" };
        const res = await ctx.api.post("/expenses", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(createExpenseSchema, body));
        assert.equal(res.body.errors.date, res.body.message);
    });

    test("update with bad amount: errors.amount; empty body keeps message with no field", async () => {
        const ctx = await seedOrg();
        const created = await ctx.api.post("/expenses", { branchId: String(ctx.branch._id), category: "rent", amount: 100 });
        assert.equal(created.status, 201);
        const id = created.body.data._id;

        const bad = await ctx.api.put(`/expenses/${id}`, { amount: -5 });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.message, oldMessage(updateExpenseSchema, { amount: -5 }));
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.deepEqual(bad.body.errors, { amount: bad.body.message });

        const empty = await ctx.api.put(`/expenses/${id}`, {});
        assert.equal(empty.status, 400);
        assert.equal(empty.body.message, '"value" must have at least 1 key');
        assert.deepEqual(empty.body.errors, {});

        const ok = await ctx.api.put(`/expenses/${id}`, { amount: 250 });
        assert.equal(ok.status, 200);
        assert.equal(ok.body.data.amount, 250);
    });
});

describe("employees", () => {
    test("create with bad fields: 400, unchanged message, errors map", async () => {
        const ctx = await seedOrg();
        const body = { name: "A", monthlySalary: -1 };
        const res = await ctx.api.post("/employees", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(createEmployeeSchema, body));
        assert.equal(res.body.message, '"branchId" is required');
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.equal(res.body.errors.branchId, '"branchId" is required');
        assert.equal(res.body.errors.name, '"name" length must be at least 2 characters long');
        assert.equal(res.body.errors.monthlySalary, '"monthlySalary" must be greater than or equal to 0');
    });

    test("create with a branch from nowhere: 400 Invalid branch, BUSINESS_RULE on branchId", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/employees", { branchId: FAKE_ID, name: "Ali Raza" });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "Invalid branch");
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { branchId: "Invalid branch" });
    });

    test("update with bad fields: errors map, message unchanged", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const body = { name: "", phone: "x".repeat(25) };
        const res = await ctx.api.put(`/employees/${emp._id}`, body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(updateEmployeeSchema, body));
        assert.equal(res.body.errors.name, res.body.message);
        assert.equal(res.body.errors.phone, '"phone" length must be less than or equal to 20 characters long');
    });
});

describe("salary payments", () => {
    test("bad body: 400, unchanged message, errors map with the custom month text", async () => {
        const ctx = await seedOrg();
        const body = { employeeId: "nope", month: "2026-13", amount: 0 };
        const res = await ctx.api.post("/salary", body);
        assert.equal(res.status, 400);
        assert.equal(res.body.message, oldMessage(recordSalaryPaymentSchema, body));
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.ok(res.body.errors.employeeId);
        assert.equal(res.body.errors.month, "month must be in YYYY-MM format (e.g. 2026-08)");
        assert.equal(res.body.errors.amount, '"amount" must be greater than or equal to 0.01');
    });

    test("unknown employee: 400 unchanged message, BUSINESS_RULE on employeeId", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post("/salary", { employeeId: FAKE_ID, month: "2026-08", amount: 100 });
        assert.equal(res.status, 400);
        const msg = "Employee not found or does not belong to your organization";
        assert.equal(res.body.message, msg);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.deepEqual(res.body.errors, { employeeId: msg });
    });

    test("a second payment in the same month still adds to the first one (200)", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const body = { employeeId: emp._id, month: "2026-08", amount: 1000, status: "partial" };
        const first = await ctx.api.post("/salary", body);
        assert.equal(first.status, 201);
        const second = await ctx.api.post("/salary", body);
        assert.equal(second.status, 200);
        assert.equal(second.body.data.amount, 2000);
    });

    test("duplicate month race (unique index): 409 unchanged message, DUPLICATE on month", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const body = { employeeId: emp._id, month: "2026-09", amount: 500 };
        const first = await ctx.api.post("/salary", body);
        assert.equal(first.status, 201);

        // Simulate the race: the existence check misses the row the other request wrote.
        const SalaryPayment = mongoose.model("SalaryPayment");
        const original = SalaryPayment.findOne;
        SalaryPayment.findOne = function () { return Promise.resolve(null); };
        let res;
        try {
            res = await ctx.api.post("/salary", body);
        } finally {
            SalaryPayment.findOne = original;
        }
        assert.equal(res.status, 409);
        const msg = "A salary payment for this employee and month already exists";
        assert.deepEqual(res.body, { success: false, message: msg, code: "DUPLICATE", errors: { month: msg } });
    });
});
