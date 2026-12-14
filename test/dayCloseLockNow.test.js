// Lock closed days, Step 2 (backend): "now" records made after TODAY is
// already closed (pending or approved close) are allowed for every role,
// flagged afterDayClose: true and logged once in DayCloseChange:
//   customer payment  +amount     supplier payment   −amount
//   stock-in paid part −paid      sale return        −cashRefund
//   salary payout      −amount
// A sent-back (rejected) close leaves the day open. Replays are never
// logged twice. The rows show up in lateChanges on the close.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, staffUser, createItem, stockIn } from "./helpers.js";
import { M, id, customer, cash, credit, line } from "./reportFixtures.js";
import { addDays, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const today = () => todayLocal();
const monthOf = (date) => date.slice(0, 7);
const pause = () => new Promise((r) => setTimeout(r, 5));

async function closeDay(who, date, branchId) {
    const res = await who.api.post("/day-close", { ...(branchId ? { branchId: id(branchId) } : {}), date, countedCash: 0 });
    assert.equal(res.status, 201, res.body.message);
    await pause(); // log rows written after this are strictly after closedAt
    return res.body.data;
}

const logsOf = (ctx) => M("DayCloseChange").find({ organizationId: ctx.org._id }).sort({ createdAt: 1, _id: 1 }).lean();

async function makeSupplier(ctx, openingBalance = 0) {
    const res = await ctx.api.post("/suppliers", { name: `Supplier ${Math.random().toString(36).slice(2, 7)}`, openingBalance });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

async function makeEmployee(ctx) {
    const res = await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Ali Raza", monthlySalary: 30000 });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

/**
 * The five "now" record types. prep(ctx) runs before any close (as the
 * owner); make(who, ctx, p) creates one record and returns
 * { res, flag, refId, amount, cashEffect }.
 */
const TYPES = {
    customer_payment: {
        async prep(ctx) { return { c: await customer(ctx, ctx.branch._id, "Buyer", 1000) }; },
        async make(who, ctx, p) {
            const res = await who.api.post("/payments", { customerId: id(p.c), branchId: id(ctx.branch), amount: 60 });
            const e = res.body.data?.entry;
            return { res, flag: e?.afterDayClose, refId: e?._id, amount: 60, cashEffect: 60 };
        },
    },
    supplier_payment: {
        async prep(ctx) { return { s: await makeSupplier(ctx, 1000) }; },
        async make(who, ctx, p) {
            const res = await who.api.post(`/suppliers/${id(p.s)}/payments`, { amount: 100, branchId: id(ctx.branch) });
            const e = res.body.data?.entry;
            return { res, flag: e?.afterDayClose, refId: e?._id, amount: 100, cashEffect: -100 };
        },
    },
    stock_in_payment: {
        async prep(ctx) { return { s: await makeSupplier(ctx), item: await createItem(ctx, { costPrice: 100, sellingPrice: 150 }) }; },
        async make(who, ctx, p) {
            const res = await who.api.post("/stock/add", {
                itemId: id(p.item), branchId: id(ctx.branch), quantity: 5, costPrice: 100,
                supplierId: id(p.s), paidAmount: 200,
            });
            const pay = res.status === 201
                ? await M("SupplierLedger").findOne({ refId: res.body.data.batch._id, type: "payment" }).lean()
                : null;
            // The payment entry itself carries the flag too.
            if (pay) assert.equal(pay.afterDayClose, res.body.data.supplier.afterDayClose);
            return { res, flag: res.body.data?.supplier?.afterDayClose, refId: pay?._id, amount: 200, cashEffect: -200 };
        },
    },
    return: {
        async prep(ctx) {
            const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
            await stockIn(ctx, item._id, 10, 100);
            const sale = await ctx.api.post("/sales", cash(ctx.branch, [line(item._id, 2, 150)]));
            assert.equal(sale.status, 201, sale.body.message);
            return { item, sale: sale.body.data };
        },
        async make(who, ctx, p) {
            const res = await who.api.post(`/sales/${p.sale._id}/returns`, { items: [{ itemId: id(p.item), quantity: 1 }] });
            if (res.status === 201) assert.equal(res.body.data.cashRefund, 150);
            return { res, flag: res.body.data?.afterDayClose, refId: res.body.data?._id, amount: 150, cashEffect: -150 };
        },
    },
    salary: {
        async prep(ctx) { return { emp: await makeEmployee(ctx) }; },
        async make(who, ctx, p) {
            const res = await who.api.post("/salary", { employeeId: p.emp._id, month: monthOf(today()), amount: 300 });
            const entry = res.body.data?.payments?.at(-1);
            assert.equal(entry?.amount, 300);
            return { res, flag: entry?.afterDayClose, refId: res.body.data?._id, amount: 300, cashEffect: -300 };
        },
    },
};

for (const [kind, T] of Object.entries(TYPES)) {
    describe(`"now" ${kind}`, () => {
        test("today not closed: saved, not flagged, no log", async () => {
            const ctx = await seedOrg();
            const manager = await staffUser(ctx, "manager", ctx.branch._id);
            const p = await T.prep(ctx);
            // A close of yesterday does not touch today's records.
            await closeDay(ctx, addDays(today(), -1), ctx.branch);
            const r = await T.make(manager, ctx, p);
            assert.equal(r.res.status, 201, r.res.body.message);
            assert.equal(r.flag, undefined);
            assert.equal((await logsOf(ctx)).length, 0);
        });

        test("after today's approved close (manager) and pending close (owner): saved, flagged, one log with the right sign", async () => {
            for (const closer of ["owner", "manager"]) {
                const ctx = await seedOrg();
                const manager = await staffUser(ctx, "manager", ctx.branch._id);
                const p = await T.prep(ctx);
                // Owner's close is approved at once; a manager's is pending.
                const close = closer === "owner"
                    ? await closeDay(ctx, today(), ctx.branch)
                    : await closeDay(manager, today());
                const who = closer === "owner" ? manager : ctx;
                const userId = closer === "owner" ? manager.user._id : ctx.admin._id;

                const r = await T.make(who, ctx, p);
                assert.equal(r.res.status, 201, r.res.body.message);
                assert.equal(r.flag, true);

                const logs = await logsOf(ctx);
                assert.equal(logs.length, 1);
                const [row] = logs;
                assert.deepEqual(
                    {
                        kind: row.kind, action: row.action, date: row.date, branchId: id(row.branchId),
                        closeId: id(row.closeId), closeStatus: row.closeStatus, refId: id(row.refId),
                        amount: row.amount, cashEffect: row.cashEffect, override: row.override,
                        reason: row.reason, createdBy: id(row.createdBy),
                    },
                    {
                        kind, action: "create", date: today(), branchId: id(ctx.branch),
                        closeId: close.id, closeStatus: closer === "owner" ? "approved" : "pending", refId: id(r.refId),
                        amount: r.amount, cashEffect: r.cashEffect, override: false,
                        reason: null, createdBy: id(userId),
                    },
                );
            }
        });

        test("after today's close was sent back (rejected): not flagged, no log", async () => {
            const ctx = await seedOrg();
            const manager = await staffUser(ctx, "manager", ctx.branch._id);
            const p = await T.prep(ctx);
            const close = await closeDay(manager, today());
            const rej = await ctx.api.post(`/day-close/${close.id}/reject`, { reason: "count again" });
            assert.equal(rej.status, 200, rej.body.message);

            const r = await T.make(manager, ctx, p);
            assert.equal(r.res.status, 201, r.res.body.message);
            assert.equal(r.flag, undefined);
            assert.equal((await logsOf(ctx)).length, 0);
        });
    });
}

describe("replays after the close", () => {
    test("customer payment with the same Idempotency-Key: original returned, no second log", async () => {
        const ctx = await seedOrg();
        const c = await customer(ctx, ctx.branch._id, "Buyer", 500);
        await closeDay(ctx, today(), ctx.branch);
        const body = { customerId: id(c), branchId: id(ctx.branch), amount: 75 };
        const headers = { "Idempotency-Key": "late-pay-1" };

        const first = await ctx.api.post("/payments", body, headers);
        assert.equal(first.status, 201, first.body.message);
        assert.equal(first.body.data.entry.afterDayClose, true);
        const again = await ctx.api.post("/payments", body, headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data.entry._id, first.body.data.entry._id);
        assert.equal(again.body.data.entry.afterDayClose, true);

        assert.equal((await logsOf(ctx)).length, 1);
        assert.equal(await M("LedgerEntry").countDocuments({ customerId: c._id, type: "payment" }), 1);
        assert.equal((await M("Customer").findById(c._id).lean()).currentBalance, 425);
    });

    test("parallel customer payments with one key after the close: one entry, one log", async () => {
        const ctx = await seedOrg();
        const c = await customer(ctx, ctx.branch._id, "Buyer", 500);
        await closeDay(ctx, today(), ctx.branch);
        const body = { customerId: id(c), branchId: id(ctx.branch), amount: 75 };
        const headers = { "Idempotency-Key": "late-pay-tap" };
        const rs = await Promise.all([1, 2, 3].map(() => ctx.api.post("/payments", body, headers)));
        for (const r of rs) assert.ok([200, 201].includes(r.status), `${r.status} ${r.body.message}`);
        assert.equal(new Set(rs.map((r) => r.body.data.entry._id)).size, 1);
        assert.equal((await logsOf(ctx)).length, 1);
    });

    test("supplier payment with the same Idempotency-Key: no second log", async () => {
        const ctx = await seedOrg();
        const s = await makeSupplier(ctx, 1000);
        await closeDay(ctx, today(), ctx.branch);
        const body = { amount: 100, branchId: id(ctx.branch) };
        const headers = { "Idempotency-Key": "late-sup-1" };
        const first = await ctx.api.post(`/suppliers/${id(s)}/payments`, body, headers);
        assert.equal(first.status, 201, first.body.message);
        const again = await ctx.api.post(`/suppliers/${id(s)}/payments`, body, headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data.entry._id, first.body.data.entry._id);
        assert.equal((await logsOf(ctx)).length, 1);
    });

    test("sale return with the same Idempotency-Key: no second log", async () => {
        const ctx = await seedOrg();
        const p = await TYPES.return.prep(ctx);
        await closeDay(ctx, today(), ctx.branch);
        const body = { items: [{ itemId: id(p.item), quantity: 1 }] };
        const headers = { "Idempotency-Key": "late-ret-1" };
        const first = await ctx.api.post(`/sales/${p.sale._id}/returns`, body, headers);
        assert.equal(first.status, 201, first.body.message);
        const again = await ctx.api.post(`/sales/${p.sale._id}/returns`, body, headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data._id, first.body.data._id);
        assert.equal((await logsOf(ctx)).length, 1);
    });
});

describe("special cases", () => {
    test("stock in fully on credit after the close: no flag, no log (no cash moved)", async () => {
        const ctx = await seedOrg();
        const p = await TYPES.stock_in_payment.prep(ctx);
        await closeDay(ctx, today(), ctx.branch);
        const res = await ctx.api.post("/stock/add", {
            itemId: id(p.item), branchId: id(ctx.branch), quantity: 2, costPrice: 100, supplierId: id(p.s),
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.supplier.afterDayClose, undefined);
        assert.equal((await logsOf(ctx)).length, 0);
    });

    test("credit return all against the balance: flagged and logged with amount 0", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 10, 100);
        const c = await customer(ctx, ctx.branch._id, "Credit Buyer");
        const sale = await ctx.api.post("/sales", credit(ctx.branch, c._id, [line(item._id, 3, 150)]));
        assert.equal(sale.status, 201, sale.body.message);
        await closeDay(ctx, today(), ctx.branch);

        const res = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: id(item), quantity: 1 }] });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.cashRefund, 0);
        assert.equal(res.body.data.afterDayClose, true);
        const [row] = await logsOf(ctx);
        assert.equal(row.kind, "return");
        assert.equal(row.amount, 0);
        assert.equal(row.cashEffect, 0);
        assert.ok(!Object.is(row.cashEffect, -0));
    });

    test("salary follow-up after the close: 200, the new payout is flagged, the earlier one is not; rounding kept", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const month = monthOf(today());
        const first = await ctx.api.post("/salary", { employeeId: emp._id, month, amount: 0.1 });
        assert.equal(first.status, 201, first.body.message);
        await closeDay(ctx, today(), ctx.branch);

        const second = await ctx.api.post("/salary", { employeeId: emp._id, month, amount: 0.2 });
        assert.equal(second.status, 200, second.body.message);
        assert.equal(second.body.message, "Salary payment updated successfully");
        assert.equal(second.body.data.amount, 0.3);
        assert.equal(second.body.data.payments.length, 2);
        assert.equal(second.body.data.payments[0].afterDayClose, undefined);
        assert.equal(second.body.data.payments[1].afterDayClose, true);

        const logs = await logsOf(ctx);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].kind, "salary");
        assert.equal(id(logs[0].refId), first.body.data._id);
        assert.equal(logs[0].cashEffect, -0.2);
    });

    test("salary duplicate-month race after the close: 409 DUPLICATE unchanged, no orphan log", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const body = { employeeId: emp._id, month: monthOf(today()), amount: 500 };
        assert.equal((await ctx.api.post("/salary", body)).status, 201);
        await closeDay(ctx, today(), ctx.branch);

        // Simulate the race: the existence check misses the row the other request wrote.
        const SalaryPayment = M("SalaryPayment");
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
        assert.equal((await logsOf(ctx)).length, 0);
        const doc = await SalaryPayment.findOne({ employeeId: emp._id }).lean();
        assert.equal(doc.amount, 500);
        assert.equal(doc.payments.length, 1);
    });

    test("salary: a failing log write rolls the payout back (create and follow-up)", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const emp2 = await makeEmployee(ctx);
        const month = monthOf(today());
        assert.equal((await ctx.api.post("/salary", { employeeId: emp2._id, month, amount: 100 })).status, 201);
        await closeDay(ctx, today(), ctx.branch);

        const Change = M("DayCloseChange");
        const original = Change.create;
        Change.create = async () => { throw new Error("log write failed"); };
        const quiet = console.error;
        console.error = () => {};
        let created;
        let followUp;
        try {
            created = await ctx.api.post("/salary", { employeeId: emp._id, month, amount: 300 });
            followUp = await ctx.api.post("/salary", { employeeId: emp2._id, month, amount: 50 });
        } finally {
            Change.create = original;
            console.error = quiet;
        }
        assert.equal(created.status, 500);
        assert.equal(followUp.status, 500);
        assert.equal(await M("SalaryPayment").countDocuments({ employeeId: emp._id }), 0);
        const doc = await M("SalaryPayment").findOne({ employeeId: emp2._id }).lean();
        assert.equal(doc.amount, 100);
        assert.equal(doc.payments.length, 1);
        assert.equal((await logsOf(ctx)).length, 0);
    });

    test("parallel salary follow-ups after the close: every payout counted and logged once", async () => {
        const ctx = await seedOrg();
        const emp = await makeEmployee(ctx);
        const body = { employeeId: emp._id, month: monthOf(today()), amount: 10 };
        assert.equal((await ctx.api.post("/salary", body)).status, 201);
        await closeDay(ctx, today(), ctx.branch);
        const rs = await Promise.all([1, 2, 3, 4].map(() => ctx.api.post("/salary", body)));
        for (const r of rs) assert.equal(r.status, 200, r.body.message);
        const doc = await M("SalaryPayment").findOne({ employeeId: emp._id }).lean();
        assert.equal(doc.amount, 50);
        assert.equal(doc.payments.filter((x) => x.afterDayClose).length, 4);
        const logs = await logsOf(ctx);
        assert.equal(logs.length, 4);
        assert.equal(logs.reduce((s, r) => s + r.cashEffect, 0), -40);
    });
});

describe("lateChanges on today's close", () => {
    test("all five kinds after the close show up with the right cashEffect total", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const preps = {};
        for (const [kind, T] of Object.entries(TYPES)) preps[kind] = await T.prep(ctx);
        const close = await closeDay(ctx, today(), ctx.branch);

        let total = 0;
        for (const [kind, T] of Object.entries(TYPES)) {
            const r = await T.make(manager, ctx, preps[kind]);
            assert.equal(r.res.status, 201, `${kind}: ${r.res.body.message}`);
            assert.equal(r.flag, true, kind);
            total += r.cashEffect;
        }
        assert.equal(total, 60 - 100 - 200 - 150 - 300);

        const res = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}&month=${monthOf(today())}`);
        assert.equal(res.status, 200, res.body.message);
        const c = res.body.data.closes.find((x) => x.id === close.id);
        assert.equal(c.lateChanges.count, 5);
        assert.equal(c.lateChanges.cashEffect, total);
        assert.deepEqual(
            c.lateChanges.items.map((i) => [i.kind, i.action, i.cashEffect]).sort(),
            [
                ["customer_payment", "create", 60],
                ["return", "create", -150],
                ["salary", "create", -300],
                ["stock_in_payment", "create", -200],
                ["supplier_payment", "create", -100],
            ],
        );
        for (const i of c.lateChanges.items) assert.equal(i.by.id, id(manager.user));
    });
});
