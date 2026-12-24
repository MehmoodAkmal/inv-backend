// Day close step A: money out of the drawer (expenses, supplier payments incl.
// the part paid at stock in, salary payouts), the Karachi "today" rule for
// expense dates, and salary payments[] on POST /salary.
import { test, before, after, describe, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch } from "./helpers.js";
import { M, id, saleAt, line, cash } from "./reportFixtures.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";
import { createExpenseSchema, updateExpenseSchema } from "../src/validation/expense.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `money-out-${Date.now()}-${++keyN}` });
const oid = (x) => new mongoose.Types.ObjectId(id(x));

async function newSupplier(ctx, name, openingBalance = 0) {
    const res = await ctx.api.post("/suppliers", { name, phone: "0300-1234567", openingBalance });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

async function newEmployee(ctx, branchId, name = "Ali Raza") {
    const res = await ctx.api.post("/employees", { branchId: id(branchId), name, monthlySalary: 30000 });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

async function supplierPay(ctx, sup, branchId, amount) {
    const res = await ctx.api.post(`/suppliers/${id(sup)}/payments`, { amount, branchId: id(branchId) }, key());
    assert.equal(res.status, 201, res.body.message);
    return res.body.data.entry;
}

async function postExpense(ctx, branchId, amount, date) {
    const res = await ctx.api.post("/expenses", { branchId: id(branchId), category: "misc", amount, ...(date ? { date } : {}) });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

const expected = async (ctx, branchId, date) => {
    const res = await ctx.api.get(`/day-close/expected?branchId=${id(branchId)}${date ? `&date=${date}` : ""}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};

/**
 * Today at the main branch:
 *   cash sale 4 × 250 = 1000                       → cashSales 1000
 *   expense 100 (POST, date today) + 40 dated today 00:30 Karachi → expensesPaid 140 (2)
 *   supplier payment 200 + paid at stock in 50     → supplierPayments 250 (2)
 *   salary 300                                     → salaryPayments 300 (1)
 * expected = 1000 − 140 − 250 − 300 = 310.
 * Noise that must not count: the same kinds at the other branch, an expense
 * dated yesterday 23:59 Karachi, a supplier payment yesterday, a salary payout
 * yesterday, a legacy salary record, a legacy entry dated today.
 */
async function moneyOutDay() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const today = todayLocal();
    const yesterday = addDays(today, -1);
    const midnight = localMidnight(today);

    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
    await stockIn(ctx, A._id, 20, 100);
    await saleAt(ctx, cash(ctx.branch, [line(A._id, 4, 250)]));

    // Expenses
    await postExpense(ctx, ctx.branch, 100, today);
    await M("Expense").create({ // today 00:30 Karachi (= yesterday 19:30 UTC)
        organizationId: ctx.org._id, branchId: ctx.branch._id, category: "misc", amount: 40,
        date: new Date(midnight.getTime() + 30 * 60e3), createdBy: ctx.admin._id,
    });
    await M("Expense").create({ // yesterday 23:59 Karachi
        organizationId: ctx.org._id, branchId: ctx.branch._id, category: "misc", amount: 7000,
        date: new Date(midnight.getTime() - 60e3), createdBy: ctx.admin._id,
    });
    await postExpense(ctx, b2, 900, today);

    // Supplier payments
    const sup = await newSupplier(ctx, "Kissan Seeds", 5000);
    await supplierPay(ctx, sup, ctx.branch, 200);
    const add = await ctx.api.post("/stock/add", {
        itemId: id(A), branchId: id(ctx.branch), quantity: 1, costPrice: 100, supplierId: id(sup), paidAmount: 50,
    });
    assert.equal(add.status, 201, add.body.message);
    await supplierPay(ctx, sup, b2, 800);
    const old = await supplierPay(ctx, sup, ctx.branch, 600);
    await M("SupplierLedger").collection.updateOne(
        { _id: oid(old) }, { $set: { createdAt: new Date(midnight.getTime() - 3600e3) } }
    );

    // Salary
    const month = today.slice(0, 7);
    const emp = await newEmployee(ctx, ctx.branch);
    const s1 = await ctx.api.post("/salary", { employeeId: emp._id, month, amount: 300 });
    assert.equal(s1.status, 201, s1.body.message);
    const emp2 = await newEmployee(ctx, b2, "Other Branch Worker");
    assert.equal((await ctx.api.post("/salary", { employeeId: emp2._id, month, amount: 700 })).status, 201);
    const emp3 = await newEmployee(ctx, ctx.branch, "Paid Yesterday");
    const s3 = await ctx.api.post("/salary", { employeeId: emp3._id, month, amount: 650 });
    assert.equal(s3.status, 201);
    await M("SalaryPayment").collection.updateOne(
        { _id: oid(s3.body.data) }, { $set: { "payments.0.paidAt": new Date(midnight.getTime() - 3600e3) } }
    );
    // Legacy record (no payments[]) paid today, and a legacy entry dated today.
    await M("SalaryPayment").create({
        organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: new mongoose.Types.ObjectId(),
        month, amount: 5000, paidOn: new Date(), createdBy: ctx.admin._id,
    });
    await M("SalaryPayment").create({
        organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: new mongoose.Types.ObjectId(),
        month, amount: 4000, paidOn: new Date(), createdBy: ctx.admin._id,
        payments: [{ amount: 4000, paidAt: new Date(), branchId: ctx.branch._id, legacy: true }],
    });

    return { ctx, b2, today, yesterday };
}

describe("day close: money out", () => {
    test("each money-out type is subtracted on its own line; other branch, other day and legacy salary are not", async () => {
        const { ctx, b2, today } = await moneyOutDay();
        const d = await expected(ctx, ctx.branch);
        assert.equal(d.date, today);
        assert.deepEqual(d.breakdown, {
            cashSales: 1000, cashRefunds: 0, customerPaymentsCash: 0,
            expensesPaid: 140, supplierPayments: 250, salaryPayments: 300,
            expensesPaidCash: 140, movesIn: 0, movesOut: 0, paymentsUndone: 0,
            // Money accounts (Phase 1): nothing went to another account.
            notInDrawer: { sales: 0, customerPayments: 0, refunds: 0, expenses: 0, supplierPayments: 0, salary: 0, paymentsUndone: 0 },
        });
        assert.equal(d.expensesIncluded, true);
        assert.equal(d.expensesNote, undefined);
        assert.equal(d.expectedCash, 310);
        assert.equal(d.detail.expenseCount, 2);
        assert.equal(d.detail.supplierPaymentCount, 2);
        assert.equal(d.detail.salaryPaymentCount, 1);
        assert.equal(d.detail.cashSaleCount, 1);

        // The other branch: only its own money out, nothing came in → negative.
        const other = await expected(ctx, b2, today);
        assert.deepEqual(
            [other.breakdown.expensesPaid, other.breakdown.supplierPayments, other.breakdown.salaryPayments],
            [900, 800, 700]
        );
        assert.equal(other.expectedCash, -2400);
    });

    test("yesterday sees only yesterday's money out (expense 23:59, supplier and salary payouts)", async () => {
        const { ctx, yesterday } = await moneyOutDay();
        const d = await expected(ctx, ctx.branch, yesterday);
        assert.equal(d.breakdown.expensesPaid, 7000);
        assert.equal(d.breakdown.supplierPayments, 600);
        assert.equal(d.breakdown.salaryPayments, 650);
        assert.equal(d.expectedCash, -8250);
    });

    test("close saves the money-out lines; difference may be against a negative expected", async () => {
        const ctx = await seedOrg();
        await postExpense(ctx, ctx.branch, 500);
        const res = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 0 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.expectedCash, -500);
        assert.equal(res.body.data.difference, 500);
        assert.equal(res.body.data.expensesIncluded, true);
        assert.equal(res.body.data.breakdown.expensesPaid, 500);
        assert.equal(res.body.data.breakdown.supplierPayments, 0);
        assert.equal(res.body.data.breakdown.salaryPayments, 0);
        assert.equal(res.body.data.detail.expenseCount, 1);

        const saved = await M("DayClose").findOne({ organizationId: ctx.org._id }).lean();
        assert.equal(saved.breakdown.expensesPaid, 500);
        assert.equal(saved.breakdown.supplierPayments, 0);
        assert.equal(saved.breakdown.salaryPayments, 0);
        assert.equal(saved.breakdown.expensesPaidCash, 500);
        assert.equal(saved.expensesIncluded, true);
    });

    test("an old close (saved before money out) is listed without the new lines", async () => {
        const ctx = await seedOrg();
        const yesterday = addDays(todayLocal(), -1);
        await M("DayClose").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, date: yesterday,
            expectedCash: 100, countedCash: 100, difference: 0,
            breakdown: { cashSales: 100, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: null },
            expensesIncluded: false, closedBy: ctx.admin._id,
        });
        const res = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}&month=${yesterday.slice(0, 7)}`);
        assert.equal(res.status, 200, res.body.message);
        const c = res.body.data.closes.find((x) => x.date === yesterday);
        assert.deepEqual(c.breakdown, { cashSales: 100, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: null });
        assert.equal(c.expensesIncluded, false);
    });
});

describe("expense date: not after today in Karachi time", () => {
    test("schema: today accepted at 01:00 Karachi (UTC is still yesterday); tomorrow refused", () => {
        const today = "2026-12-13";
        // 01:00 Karachi on 13 Dec = 20:00 UTC on 12 Dec
        mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-12T20:00:00.000Z") });
        try {
            const body = { branchId: "0123456789abcdef01234567", category: "rent", amount: 10 };
            const ok = createExpenseSchema.validate({ ...body, date: today });
            assert.equal(ok.error, undefined);
            const tomorrow = createExpenseSchema.validate({ ...body, date: "2026-12-14" });
            assert.equal(tomorrow.error?.message, "date cannot be after today");
            assert.equal(tomorrow.error.details[0].path[0], "date");

            assert.equal(updateExpenseSchema.validate({ date: today }).error, undefined);
            assert.equal(updateExpenseSchema.validate({ date: "2026-12-14" }).error?.message, "date cannot be after today");
            // A full ISO instant is judged by its Karachi day too.
            assert.equal(updateExpenseSchema.validate({ date: "2026-12-13T18:59:00.000Z" }).error, undefined); // 23:59 Karachi
            assert.equal(updateExpenseSchema.validate({ date: "2026-12-13T19:00:00.000Z" }).error?.message, "date cannot be after today");
        } finally {
            mock.timers.reset();
        }
    });

    test("API: expense for today posted at 01:00 Karachi is saved and counted in that day's close", async () => {
        const ctx = await seedOrg();
        const today = todayLocal();
        const oneAm = new Date(localMidnight(today).getTime() + 3600e3);
        let res;
        let tomorrow;
        mock.timers.enable({ apis: ["Date"], now: oneAm });
        try {
            assert.equal(todayLocal(), today);
            res = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 75, date: today });
            tomorrow = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 75, date: addDays(today, 1) });
        } finally {
            mock.timers.reset();
        }
        assert.equal(res.status, 201, res.body.message);
        assert.equal(tomorrow.status, 400);
        assert.equal(tomorrow.body.message, "date cannot be after today");
        assert.equal(tomorrow.body.errors.date, "date cannot be after today");

        const d = await expected(ctx, ctx.branch, today);
        assert.equal(d.breakdown.expensesPaid, 75);
        assert.equal(d.expectedCash, -75);
    });

    test("update to tomorrow refused with the same message", async () => {
        const ctx = await seedOrg();
        const e = await postExpense(ctx, ctx.branch, 10);
        const res = await ctx.api.put(`/expenses/${e._id}`, { date: addDays(todayLocal(), 1) });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, "date cannot be after today");
        assert.equal((await ctx.api.put(`/expenses/${e._id}`, { date: todayLocal() })).status, 200);
    });
});

describe("salary payments[]", () => {
    test("201 then 200: payments has both payouts, amount is the sum; server status, paidOn and note", async () => {
        const ctx = await seedOrg();
        const emp = await newEmployee(ctx, ctx.branch);
        const first = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-08", amount: 1000.1, status: "partial", note: "Advance" });
        assert.equal(first.status, 201, first.body.message);
        assert.equal(first.body.data.payments.length, 1);
        const p0 = first.body.data.payments[0];
        assert.equal(p0.amount, 1000.1);
        assert.equal(p0.branchId, id(ctx.branch));
        assert.equal(p0.createdBy, id(ctx.admin));
        assert.equal(p0.note, "Advance");
        assert.equal(p0.legacy, undefined);
        assert.equal(p0.paidAt, first.body.data.paidOn);

        const second = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-08", amount: 0.2 });
        assert.equal(second.status, 200, second.body.message);
        assert.equal(second.body.message, "Salary payment updated successfully");
        const d = second.body.data;
        assert.equal(d._id, first.body.data._id);
        assert.equal(d.amount, 1000.3, "rounded to 2 decimals like before");
        assert.equal(d.status, "partial"); // computed on the server: 1,000.30 of 30,000 (A8)
        assert.equal(d.note, "Advance"); // no new note → old note kept, as before
        assert.equal(d.payments.length, 2);
        assert.deepEqual(d.payments.map((p) => p.amount), [1000.1, 0.2]);
        assert.equal(d.payments[1].note, null);
        assert.equal(d.payments[1].paidAt, d.paidOn);
        assert.ok(new Date(d.paidOn) >= new Date(first.body.data.paidOn));

        const third = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-08", amount: 500, status: "partial", note: "Rest" });
        assert.equal(third.status, 200);
        assert.equal(third.body.data.amount, 1500.3);
        assert.equal(third.body.data.status, "partial");
        assert.equal(third.body.data.note, "Rest");
        assert.equal(third.body.data.payments.length, 3);

        const dc = await expected(ctx, ctx.branch);
        assert.equal(dc.breakdown.salaryPayments, 1500.3);
        assert.equal(dc.detail.salaryPaymentCount, 3);
    });

    test("concurrent follow-ups both count (atomic $inc + $push)", async () => {
        const ctx = await seedOrg();
        const emp = await newEmployee(ctx, ctx.branch);
        const body = { employeeId: emp._id, month: "2026-07", amount: 100 };
        assert.equal((await ctx.api.post("/salary", body)).status, 201);
        const rs = await Promise.all([1, 2, 3, 4].map(() => ctx.api.post("/salary", body)));
        assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200]);
        const doc = await M("SalaryPayment").findOne({ employeeId: emp._id }).lean();
        assert.equal(doc.amount, 500);
        assert.equal(doc.payments.length, 5);
    });

    test("legacy record: first new payment back-fills one legacy entry; day close counts only the new one", async () => {
        const ctx = await seedOrg();
        const emp = await newEmployee(ctx, ctx.branch);
        const oldPaidOn = new Date(Date.now() - 2 * 3600e3);
        const legacy = await M("SalaryPayment").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: emp._id,
            month: "2026-06", amount: 300, paidOn: oldPaidOn, status: "partial", note: "Old", createdBy: ctx.admin._id,
        });
        assert.equal((await M("SalaryPayment").findById(legacy._id).lean()).payments, undefined);

        const res = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-06", amount: 100 });
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.amount, 400);
        assert.equal(d.payments.length, 2);
        assert.deepEqual(
            { amount: d.payments[0].amount, paidAt: d.payments[0].paidAt, legacy: d.payments[0].legacy },
            { amount: 300, paidAt: oldPaidOn.toISOString(), legacy: true }
        );
        assert.equal(d.payments[1].amount, 100);
        assert.equal(d.payments[1].legacy, undefined);
        assert.equal(d.note, "Old");

        // A second follow-up does not back-fill again.
        const again = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-06", amount: 50 });
        assert.equal(again.status, 200);
        assert.equal(again.body.data.amount, 450);
        assert.deepEqual(again.body.data.payments.map((p) => [p.amount, p.legacy === true]), [[300, true], [100, false], [50, false]]);

        // oldPaidOn may fall on yesterday (Karachi) if the test runs just after midnight; either way legacy is skipped.
        const dc = await expected(ctx, ctx.branch);
        assert.equal(dc.breakdown.salaryPayments, 150);
        assert.equal(dc.detail.salaryPaymentCount, 2);
    });
});
