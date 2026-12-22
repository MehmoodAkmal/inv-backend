// QA A8 (items 11, 13): salary overpay is refused unless it is a bonus, and
// the status is computed on the server.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { salaryStatus, assertNotOverpaid } from "../src/services/salaryService.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
async function employee(ctx, monthlySalary = 30000, branch = ctx.branch, name = "Ali Raza") {
    const res = await ctx.api.post("/employees", { branchId: id(branch), name, monthlySalary });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}
const pay = (ctx, emp, body) => ctx.api.post("/salary", { employeeId: emp._id, month: "2026-11", ...body });

describe("salaryStatus (pure)", () => {
    test("paid at or above the salary, partial below, paid when the salary is 0", () => {
        assert.equal(salaryStatus(30000, 29999.99), "partial");
        assert.equal(salaryStatus(30000, 30000), "paid");
        assert.equal(salaryStatus(30000, 40000), "paid");
        assert.equal(salaryStatus(0, 100), "paid");
        assert.equal(salaryStatus(undefined, 0), "paid");
        assert.equal(salaryStatus(0.3, 0.1 + 0.2), "paid", "paisa compare, no float noise");
    });
    test("assertNotOverpaid refuses only over the salary", () => {
        assert.doesNotThrow(() => assertNotOverpaid({ monthlySalary: 100, existingTotal: 50, amount: 50 }));
        assert.throws(() => assertNotOverpaid({ monthlySalary: 100, existingTotal: 50, amount: 50.01 }), { status: 400, field: "amount" });
        assert.doesNotThrow(() => assertNotOverpaid({ monthlySalary: 100, existingTotal: 50, amount: 500, isBonus: true }));
        assert.doesNotThrow(() => assertNotOverpaid({ monthlySalary: 0, existingTotal: 0, amount: 500 }));
    });
});

describe("POST /salary rules", () => {
    test("below -> partial, equal -> paid, over -> refused with errors.amount, nothing saved", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);

        let res = await pay(ctx, emp, { amount: 40000 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.match(res.body.errors.amount, /Rs 10,000 more than the monthly salary of Rs 30,000/);
        assert.equal(await SalaryPayment.countDocuments({ employeeId: emp._id }), 0);

        res = await pay(ctx, emp, { amount: 20000 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.status, "partial");

        res = await pay(ctx, emp, { amount: 10000.01 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.amount);

        res = await pay(ctx, emp, { amount: 10000 });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.status, "paid");
        assert.equal(res.body.data.amount, 30000);
        assert.equal(res.body.data.payments.length, 2);

        // Already fully paid: any more is over.
        res = await pay(ctx, emp, { amount: 1 });
        assert.equal(res.status, 400);
    });

    test("a client-sent status is accepted and ignored", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        let res = await pay(ctx, emp, { amount: 10000, status: "paid" });
        assert.equal(res.status, 201);
        assert.equal(res.body.data.status, "partial");
        res = await pay(ctx, emp, { amount: 20000, status: "partial" });
        assert.equal(res.body.data.status, "paid");
        res = await pay(ctx, emp, { amount: 1, status: "bogus" });
        assert.equal(res.status, 400, "an unknown status is still a joi error");
    });

    test("bonus: needs a note, allowed over the salary, stored as kind bonus, status paid", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        assert.equal((await pay(ctx, emp, { amount: 30000 })).status, 201);

        for (const note of [undefined, "", "   ", null]) {
            const res = await pay(ctx, emp, { amount: 5000, isBonus: true, ...(note !== undefined ? { note } : {}) });
            assert.equal(res.status, 400, `note ${JSON.stringify(note)}`);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(res.body.errors.note, "note error is on the note field");
        }
        const ok = await pay(ctx, emp, { amount: 5000, isBonus: true, note: "Eid bonus" });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.amount, 35000);
        assert.equal(ok.body.data.status, "paid");
        const last = ok.body.data.payments.at(-1);
        assert.equal(last.kind, "bonus");
        assert.equal(last.note, "Eid bonus");
        assert.equal(ok.body.data.payments[0].kind, undefined);
    });

    test("bonus as the first payment of a month with a low base is just a bigger payment", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const res = await pay(ctx, emp, { amount: 50000, isBonus: true, note: "Advance + bonus" });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.status, "paid");
    });

    test("salary 0 (not set): any amount allowed, status paid", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx, 0);
        const res = await pay(ctx, emp, { amount: 123 });
        assert.equal(res.status, 201);
        assert.equal(res.body.data.status, "paid");
    });

    test("the old body (status, no isBonus) keeps working for a normal payment", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx, 500);
        const res = await pay(ctx, emp, { amount: 500, status: "partial", note: "hi" });
        assert.equal(res.status, 201);
        assert.equal(res.body.data.status, "paid", "server decides, not the tab");
    });

    test("manager of the branch can pay; the overpay rule applies to them too", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx, 1000);
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const bad = await mgr.api.post("/salary", { employeeId: emp._id, month: "2026-11", amount: 2000 });
        assert.equal(bad.status, 400);
        assert.ok(bad.body.errors.amount);
        const ok = await mgr.api.post("/salary", { employeeId: emp._id, month: "2026-11", amount: 1000 });
        assert.equal(ok.status, 201);
    });
});
