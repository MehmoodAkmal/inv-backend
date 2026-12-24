// QA fix A6 (item 4): the dashboard "Today's till" uses the same maths as
// Close the day (expectedCash), so the two numbers cannot disagree.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { id, line, cash } from "./reportFixtures.js";
import { todayTill } from "../src/services/dayCloseService.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
async function post(ctx, path, body, status = 201) {
    const res = await ctx.api.post(path, body);
    assert.equal(res.status, status, res.body.message);
    return res.body.data;
}
const dash = async (api, q = "") => {
    const res = await api.get(`/reports/dashboard-summary${q}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};
const expected = async (ctx, branch = ctx.branch) => {
    const res = await ctx.api.get(`/day-close/expected?branchId=${id(branch)}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};

async function qaDay() {
    const ctx = await seedOrg();
    const jazz = await post(ctx, "/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
    const A = await createItem(ctx, { costPrice: 5, sellingPrice: 10 });
    await stockIn(ctx, A._id, 5000, 5);
    const B = await createItem(ctx, { costPrice: 500, sellingPrice: 1100 });
    await stockIn(ctx, B._id, 50, 500);
    // The QA scenario: cash 14,850 + credit 1,100 with 100 paid now + JazzCash 1,100.
    await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 1485, 10)]));
    const cust = await post(ctx, "/customers", { branchId: id(ctx.branch), name: `Cust ${++n}`, phone: "0300-1234567" });
    await post(ctx, "/sales", {
        branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id,
        items: [line(B._id, 1, 1100)], amountPaid: 100,
    });
    await post(ctx, "/sales", { ...cash(ctx.branch, [line(B._id, 1, 1100)]), moneyAccountId: id(jazz) });
    return { ctx, jazz, A, B, cust };
}

describe("dashboard today.till", () => {
    test("QA scenario: cash in drawer equals Close the day expected cash, credit owed is 1,000", async () => {
        const { ctx } = await qaDay();
        const d = await dash(ctx.api);
        const till = d.today.till;
        const exp = await expected(ctx);

        assert.equal(exp.expectedCash, 14950);
        assert.equal(till.cashInDrawerNow, exp.expectedCash);
        assert.equal(till.otherAccounts, 1100);
        assert.equal(till.owedFromToday, 1000);
        assert.equal(till.salesToday, 17050);
        assert.equal(till.salesToday, d.today.totalAmount);
        assert.equal(till.cashSalesInDrawer, 14950);
        assert.equal(till.customerPaymentsCash, 0);
        // Old fields stay for old clients.
        assert.equal(d.today.cashSales, 15950);
        assert.equal(d.today.creditSales, 1100);
    });

    test("refund, customer payment and expense move the till exactly like Close the day", async () => {
        const { ctx, cust, A } = await qaDay();
        const sale = (await ctx.api.get("/sales?limit=50")).body.data.find((s) => s.paymentType === "cash" && s.totalAmount === 14850);
        await post(ctx, `/sales/${sale._id}/returns`, { items: [{ itemId: id(A), quantity: 10 }] }); // 100 refund
        await post(ctx, "/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 300 });
        await post(ctx, "/expenses", { branchId: id(ctx.branch), category: "misc", amount: 50 });

        const till = (await dash(ctx.api)).today.till;
        const exp = await expected(ctx);
        assert.equal(exp.expectedCash, 14950 - 100 + 300 - 50);
        assert.equal(till.cashInDrawerNow, exp.expectedCash);
        assert.equal(till.customerPaymentsCash, 300);
        // Net sales are net of the return; owed is the credit left at sale.
        assert.equal(till.salesToday, 17050 - 100);
        assert.equal(till.owedFromToday, 1000);
    });

    test("an empty day is all zeros", async () => {
        const ctx = await seedOrg();
        const till = (await dash(ctx.api)).today.till;
        assert.deepEqual(till, {
            salesToday: 0, cashInDrawerNow: 0, otherAccounts: 0, owedFromToday: 0,
            cashSalesInDrawer: 0, customerPaymentsCash: 0, paymentsUndone: 0,
        });
    });

    test("after Close the day the till still equals that day's expected cash", async () => {
        const { ctx } = await qaDay();
        const exp = await expected(ctx);
        const res = await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: todayLocal(), countedCash: exp.expectedCash, openingCash: 0, leftInDrawer: exp.expectedCash,
        });
        assert.equal(res.status, 201, res.body.message);
        const till = (await dash(ctx.api)).today.till;
        assert.equal(till.cashInDrawerNow, 14950);
    });

    test("multi branch: all branches sums, a branch filter shows one, a cashier sees only theirs", async () => {
        const { ctx } = await qaDay();
        const b2 = await addBranch(ctx, "Second");
        const C = await createItem(ctx, { costPrice: 50, sellingPrice: 100 });
        await stockIn(ctx, C._id, 100, 50, b2._id);
        await post(ctx, "/sales", cash(b2._id, [line(C._id, 3, 100)])); // 300 at branch 2

        const all = (await dash(ctx.api)).today.till;
        assert.equal(all.cashInDrawerNow, 14950 + 300);
        assert.equal(all.salesToday, 17050 + 300);
        assert.equal(all.cashInDrawerNow, (await expected(ctx)).expectedCash + (await expected(ctx, b2)).expectedCash);

        const one = (await dash(ctx.api, `?branchId=${id(b2)}`)).today.till;
        assert.equal(one.cashInDrawerNow, 300);
        assert.equal(one.otherAccounts, 0);
        assert.equal(one.owedFromToday, 0);

        const cashier = await staffUser(ctx, "cashier", b2._id);
        const mine = (await dash(cashier.api)).today.till;
        assert.equal(mine.cashInDrawerNow, 300);
        assert.equal(mine.salesToday, 300);
    });

    test("an inactive branch is not counted in the all-branches till", async () => {
        const { ctx } = await qaDay();
        const b2 = await addBranch(ctx, "Closed one");
        await b2.constructor.updateOne({ _id: b2._id }, { isActive: false });
        const till = await todayTill({ organizationId: ctx.org._id });
        assert.equal(till.cashInDrawerNow, 14950);
    });
});
