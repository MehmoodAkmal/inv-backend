// General ledger Phase 1: the day close counts the CASH DRAWER only. Money
// that went to another account (JazzCash, bank, ...) is left out of expected
// cash and shown in breakdown.notInDrawer. Old records (no account) and the
// branch's own drawer still count as drawer money.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn } from "./helpers.js";
import { M, id, line, cash } from "./reportFixtures.js";
import { ensureDrawer } from "../src/services/moneyAccountService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const oid = (x) => new mongoose.Types.ObjectId(id(x));

async function post(ctx, path, body, status = 201) {
    const res = await ctx.api.post(path, body);
    assert.equal(res.status, status, res.body.message);
    return res.body.data;
}

const expected = async (ctx) => {
    const res = await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};

/**
 * Today at the main branch, half in the drawer and half in JazzCash / bank:
 *   cash sales 1000 drawer + 500 JazzCash
 *   credit sale paid 200 up front to JazzCash (rest on credit)
 *   customer payments 300 drawer + 400 JazzCash
 *   returns: cash refund 250 drawer + 250 JazzCash
 *   expenses 100 drawer + 60 bank
 *   supplier payments 200 drawer + 150 bank, stock-in paid part 50 bank
 *   salary 300 drawer + 700 bank
 */
async function mixedDay() {
    const ctx = await seedOrg();
    const drawer = await ensureDrawer(ctx.branch._id);
    const jazz = await post(ctx, "/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
    const bank = await post(ctx, "/money-accounts", { name: "Meezan", moneyKind: "bank" });

    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
    await stockIn(ctx, A._id, 100, 100);

    await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 4, 250)]));
    const jazzSale = await post(ctx, "/sales", { ...cash(ctx.branch, [line(A._id, 2, 250)]), moneyAccountId: id(jazz) });
    // The drawer's own id counts as the drawer (stored as absent).
    const drawerSale = await post(ctx, "/sales", { ...cash(ctx.branch, [line(A._id, 1, 250)]), moneyAccountId: id(drawer) });

    const cust = await post(ctx, "/customers", { branchId: id(ctx.branch), name: `Cust ${++n}`, phone: "0300-1234567", openingBalance: 1000 });
    await post(ctx, "/sales", {
        branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id,
        items: [line(A._id, 2, 250)], amountPaid: 200, moneyAccountId: id(jazz),
    });
    await post(ctx, "/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 300 });
    await post(ctx, "/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 400, moneyAccountId: id(jazz) });

    await post(ctx, `/sales/${drawerSale._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }] });
    await post(ctx, `/sales/${jazzSale._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }], refundAccountId: id(jazz) });

    await post(ctx, "/expenses", { branchId: id(ctx.branch), category: "misc", amount: 100 });
    await post(ctx, "/expenses", { branchId: id(ctx.branch), category: "misc", amount: 60, moneyAccountId: id(bank) });

    const sup = await post(ctx, "/suppliers", { name: `Sup ${++n}`, openingBalance: 5000 });
    await post(ctx, `/suppliers/${sup._id}/payments`, { amount: 200, branchId: id(ctx.branch) });
    await post(ctx, `/suppliers/${sup._id}/payments`, { amount: 150, branchId: id(ctx.branch), moneyAccountId: id(bank) });
    await post(ctx, "/stock/add", {
        itemId: id(A), branchId: id(ctx.branch), quantity: 1, costPrice: 100,
        supplierId: sup._id, paidAmount: 50, paidFromAccountId: id(bank),
    });

    const emp = await post(ctx, "/employees", { branchId: id(ctx.branch), name: "Ali Raza", monthlySalary: 30000 });
    await post(ctx, "/salary", { employeeId: emp._id, month: "2026-11", amount: 300 });
    const emp2 = await post(ctx, "/employees", { branchId: id(ctx.branch), name: "Bilal", monthlySalary: 30000 });
    await post(ctx, "/salary", { employeeId: emp2._id, month: "2026-11", amount: 700, moneyAccountId: id(bank) });

    return { ctx, jazz, bank, drawer };
}

describe("day close with money accounts", () => {
    test("JazzCash / bank money is left out of expected cash and shown in notInDrawer", async () => {
        const { ctx } = await mixedDay();
        const exp = await expected(ctx);
        const b = exp.breakdown;

        // Drawer: sales 1000 + 250 (drawer id) ; refunds 250 ; payments 300 ;
        // expenses 100 ; supplier 200 ; salary 300.
        assert.equal(b.cashSales, 1250);
        assert.equal(b.cashRefunds, 250);
        assert.equal(b.customerPaymentsCash, 300);
        assert.equal(b.expensesPaid, 100);
        assert.equal(b.expensesPaidCash, 100);
        assert.equal(b.supplierPayments, 200);
        assert.equal(b.salaryPayments, 300);
        assert.equal(exp.expectedCash, 1250 - 250 + 300 - 100 - 200 - 300);

        assert.deepEqual(b.notInDrawer, {
            sales: 700,             // 500 JazzCash cash sale + 200 paid up front on credit
            customerPayments: 400,
            refunds: 250,
            expenses: 60,
            supplierPayments: 200,  // 150 payment + 50 paid at stock in
            salary: 700,
            paymentsUndone: 0,
        });

        // Counts are drawer-only (each matches its amount); the rest is notInDrawerCount.
        assert.equal(exp.detail.cashSaleCount, 2);       // 1000 + the drawer-id sale 250
        assert.equal(exp.detail.creditSaleCount, 0);     // its up-front 200 went to JazzCash
        assert.equal(exp.detail.customerPaymentCount, 1);
        assert.equal(exp.detail.refundCount, 1);
        assert.equal(exp.detail.expenseCount, 1);
        assert.equal(exp.detail.supplierPaymentCount, 1);
        assert.equal(exp.detail.salaryPaymentCount, 1);
        assert.equal(exp.detail.notInDrawerCount, 2 + 1 + 1 + 1 + 2 + 1);
        assert.equal(exp.detail.cashSalesFull, 1250);
        assert.equal(exp.detail.creditSalesUpfront, 0);
    });

    test("old records without the field and a stored drawer id count as drawer money; closing still works", async () => {
        const ctx = await seedOrg();
        const drawer = await ensureDrawer(ctx.branch._id);
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
        await stockIn(ctx, A._id, 10, 100);
        const s1 = await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 2, 250)]));
        const s2 = await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 1, 250)]));
        // A record that stores the drawer's own id (written directly).
        await M("Sale").collection.updateOne({ _id: oid(s2) }, { $set: { moneyAccountId: drawer._id } });
        void s1;

        const exp = await expected(ctx);
        assert.equal(exp.breakdown.cashSales, 750);
        assert.equal(exp.expectedCash, 750);
        assert.deepEqual(exp.breakdown.notInDrawer, {
            sales: 0, customerPayments: 0, refunds: 0, expenses: 0, supplierPayments: 0, salary: 0, paymentsUndone: 0,
        });
        assert.equal(exp.detail.notInDrawerCount, 0);

        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 750, openingCash: 0, leftInDrawer: 0 });
        assert.ok([200, 201].includes(close.status), close.body.message);
        assert.equal(close.body.data.difference, 0);
    });

    test("a close counts the drawer only: JazzCash sale is not 'extra' cash", async () => {
        const { ctx } = await mixedDay();
        const exp = await expected(ctx);
        const res = await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), countedCash: exp.expectedCash, openingCash: 0, leftInDrawer: 0,
        });
        assert.ok([200, 201].includes(res.status), res.body.message);
        assert.equal(res.body.data.expectedCash, exp.expectedCash);
        assert.equal(res.body.data.difference, 0);
    });

    test("after today's close: a JazzCash payment logs cashEffect 0, a drawer one its amount", async () => {
        const ctx = await seedOrg();
        const jazz = await post(ctx, "/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
        const cust = await post(ctx, "/customers", { branchId: id(ctx.branch), name: `Cust ${++n}`, phone: "0300-1234567", openingBalance: 1000 });
        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 0, openingCash: 0, leftInDrawer: 0 });
        assert.ok([200, 201].includes(close.status), close.body.message);

        const viaJazz = await post(ctx, "/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 100, moneyAccountId: id(jazz) });
        const viaDrawer = await post(ctx, "/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 40 });
        const rows = await M("DayCloseChange").find({ organizationId: ctx.org._id }).lean();
        const effect = (entry) => rows.find((r) => String(r.refId) === id(entry.entry)).cashEffect;
        assert.equal(effect(viaJazz), 0);
        assert.equal(effect(viaDrawer), 40);
    });

    test("expense moved between the drawer and the bank in a closed day: owner override logs the drawer effect", async () => {
        const ctx = await seedOrg();
        const bank = await post(ctx, "/money-accounts", { name: "Meezan", moneyKind: "bank" });
        const exp = await post(ctx, "/expenses", { branchId: id(ctx.branch), category: "misc", amount: 80 });
        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 0, openingCash: 80, leftInDrawer: 0 });
        assert.ok([200, 201].includes(close.status), close.body.message);

        // Changing only the account is a money change: locked without a reason.
        const locked = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: id(bank) });
        assert.equal(locked.status, 409);
        assert.equal(locked.body.code, "DAY_CLOSED");

        const moved = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: id(bank), closedDayReason: "Paid by bank" });
        assert.equal(moved.status, 200, moved.body.message);
        const back = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: null, closedDayReason: "Was cash" });
        assert.equal(back.status, 200, back.body.message);

        const rows = await M("DayCloseChange").find({ organizationId: ctx.org._id, refId: oid(exp) }).sort({ createdAt: 1, _id: 1 }).lean();
        assert.deepEqual(rows.map((r) => r.cashEffect), [80, -80]);

        // Same category-only edit is still not a money change.
        const cat = await ctx.api.put(`/expenses/${exp._id}`, { category: "rent" });
        assert.equal(cat.status, 200, cat.body.message);
    });

    test("late sales: lateSales.cash counts drawer money only; JazzCash / bank goes to lateSales.notInDrawer", async () => {
        const ctx = await seedOrg();
        const drawer = await ensureDrawer(ctx.branch._id);
        const jazz = await post(ctx, "/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
        const bank = await post(ctx, "/money-accounts", { name: "Meezan", moneyKind: "bank" });
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
        await stockIn(ctx, A._id, 20, 100);
        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 0, openingCash: 0, leftInDrawer: 0 });
        assert.ok([200, 201].includes(close.status), close.body.message);

        await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 1, 250)]));                                   // drawer
        await post(ctx, "/sales", { ...cash(ctx.branch, [line(A._id, 2, 250)]), moneyAccountId: id(jazz) }); // 500 JazzCash
        await post(ctx, "/sales", { ...cash(ctx.branch, [line(A._id, 1, 250)]), moneyAccountId: id(bank) }); // 250 bank (HO)
        const s4 = await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 2, 250)]));
        // A record storing the drawer's own id still counts as drawer money.
        await M("Sale").collection.updateOne({ _id: oid(s4) }, { $set: { moneyAccountId: drawer._id } });

        const res = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}`);
        assert.equal(res.status, 200, res.body.message);
        const today = res.body.data.closes.find((c) => c.date === res.body.data.today);
        assert.deepEqual(today.lateSales, { count: 4, cash: 750, notInDrawer: 750 });

        // All branches view gives the same answer.
        const all = await ctx.api.get("/day-close");
        const t2 = all.body.data.closes.find((c) => c.date === all.body.data.today && c.branchId === id(ctx.branch));
        assert.deepEqual(t2.lateSales, { count: 4, cash: 750, notInDrawer: 750 });
    });

    test("repro: one drawer sale + one JazzCash sale → 1 cash sale counted; the saved close keeps the same counts", async () => {
        const ctx = await seedOrg();
        const jazz = await post(ctx, "/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(ctx.branch) });
        const A = await createItem(ctx, { costPrice: 10000, sellingPrice: 13900 });
        await stockIn(ctx, A._id, 5, 10000);
        await post(ctx, "/sales", cash(ctx.branch, [line(A._id, 1, 13900)]));
        await post(ctx, "/sales", { ...cash(ctx.branch, [line(A._id, 1, 13900)]), moneyAccountId: id(jazz) });

        const exp = await expected(ctx);
        assert.equal(exp.breakdown.cashSales, 13900);
        assert.equal(exp.breakdown.notInDrawer.sales, 13900);
        assert.equal(exp.detail.cashSaleCount, 1);
        assert.equal(exp.detail.cashSalesFull, 13900);
        assert.equal(exp.detail.notInDrawerCount, 1);

        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 13900, openingCash: 0, leftInDrawer: 0 });
        assert.ok([200, 201].includes(close.status), close.body.message);
        assert.equal(close.body.data.detail.cashSaleCount, 1);
        assert.equal(close.body.data.detail.notInDrawerCount, 1);
        assert.equal(close.body.data.breakdown.notInDrawer.sales, 13900);
        const month = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}`);
        const saved = month.body.data.closes.find((c) => c.date === month.body.data.today);
        assert.equal(saved.detail.cashSaleCount, 1);
        assert.equal(saved.detail.notInDrawerCount, 1);
    });
});
