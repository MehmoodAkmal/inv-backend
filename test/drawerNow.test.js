// Home "Cash in drawer now" (plans/better-home.md, B1): the last counted cash
// plus every drawer rupee since, or "not known". Most tests write records
// straight to the collections around a fixed moment, so they do not depend on
// the date or hour they run at.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";
import { M, id, line, cash } from "./reportFixtures.js";
import { drawerNow } from "../src/services/drawerNowService.js";
import { expectedCash, todayTill } from "../src/services/dayCloseService.js";
import { ensureDrawer } from "../src/services/moneyAccountService.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const TODAY = "2026-03-12";
const YESTERDAY = "2026-03-11";
const at = (day, time) => new Date(`${day}T${time}+05:00`); // Karachi
const NOW = at(TODAY, "15:00:00");

/** Writers for one branch: amount, moment, extra fields. */
function writer(ctx, branch = ctx.branch) {
    const base = { organizationId: ctx.org._id, branchId: branch._id };
    const put = async (model, doc) => {
        const _id = oid();
        await M(model).collection.insertOne({ _id, ...base, ...doc });
        return _id;
    };
    return {
        close: (date, leftInDrawer, extra = {}) => put("DayClose", {
            date, countedCash: 10000, expectedCash: 10000, difference: 0, leftInDrawer,
            closedAt: at(date, "21:00:00"), closedBy: ctx.admin._id, status: "approved", ...extra,
        }),
        sale: (amountPaid, createdAt, extra = {}) => put("Sale", {
            paymentType: "cash", totalAmount: amountPaid, amountPaid, createdAt, ...extra,
        }),
        ret: (cashRefund, createdAt, extra = {}) => put("SaleReturn", { cashRefund, createdAt, ...extra }),
        payment: (amount, createdAt, extra = {}) => put("LedgerEntry", { type: "payment", amount, createdAt, ...extra }),
        supplier: (amount, createdAt, extra = {}) => put("SupplierLedger", { type: "payment", amount, createdAt, ...extra }),
        salary: (...payments) => put("SalaryPayment", {
            employeeId: oid(), month: "2026-03", payments: payments.map((p) => ({ branchId: branch._id, ...p })),
        }),
        expense: (amount, date, createdAt = date, extra = {}) => put("Expense", { category: "misc", amount, date, createdAt, ...extra }),
        move: (doc) => put("MoneyMovement", {
            kind: "transfer", status: "active", idempotencyKey: String(oid()), createdAt: NOW, day: TODAY, ...doc,
        }),
    };
}
const now = (ctx, over = {}) => drawerNow({ organizationId: ctx.org._id, now: NOW, ...over });
const known = (r, amount, openDays = 0, branches = 1) => assert.deepEqual(r, {
    amount, branchesKnown: branches, branchesTotal: branches, openDays, unknown: [],
});
const notKnown = (r, reason) => {
    assert.equal(r.amount, null);
    assert.equal(r.branchesKnown, 0);
    assert.deepEqual(r.unknown.map((u) => u.reason), [reason]);
};
/** Today of the plan's table: cash sales 5,000, udhaar 1,000, expense 500 = 5,500. */
async function planDay(w) {
    await w.sale(5000, at(TODAY, "11:00:00"));
    await w.payment(1000, at(TODAY, "12:00:00"));
    await w.expense(500, at(TODAY, "13:00:00"));
}

describe("drawerNow: the plan's worked cases", () => {
    test("yesterday closed: what was left plus today; a sale after that close counts too", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(YESTERDAY, 2000);
        await w.sale(9000, at(YESTERDAY, "20:00:00")); // before the count
        await planDay(w);
        known(await now(ctx), 7500);
        await w.sale(300, at(YESTERDAY, "22:00:00"));
        known(await now(ctx), 7800);
    });

    test("closes without a status (old) and pending ones count the same", async () => {
        for (const status of [undefined, "pending"]) {
            const ctx = await seedOrg();
            const w = writer(ctx);
            await w.close(YESTERDAY, 2000, { status });
            await planDay(w);
            known(await now(ctx), 7500);
        }
    });

    test("yesterday closed this morning, before any cash moved: all of today counts", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(YESTERDAY, 2000, { closedAt: at(TODAY, "10:00:00") });
        await w.sale(700, at(YESTERDAY, "23:00:00")); // inside the count
        await planDay(w);
        known(await now(ctx), 7500);
    });

    test("never closed, or closed over 7 days ago: not known; 7 days ago is still fine", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await planDay(w);
        notKnown(await now(ctx), "notCounted");
        await w.close(addDays(TODAY, -8), 2000);
        notKnown(await now(ctx), "notCounted");
        await w.close(addDays(TODAY, -7), 2000);
        known(await now(ctx), 7500);
    });

    test("days nobody closed are added, and counted in openDays", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(addDays(TODAY, -2), 2000);
        await w.sale(4000, at(YESTERDAY, "11:00:00"));
        await w.sale(2000, at(YESTERDAY, "23:59:00"));
        await planDay(w);
        known(await now(ctx), 13500, 1);

        const ctx2 = await seedOrg();
        const w2 = writer(ctx2);
        await w2.close(addDays(TODAY, -4), 100);
        await w2.sale(10, at(addDays(TODAY, -4), "22:00:00")); // the closed day itself
        for (const back of [-3, -1]) await w2.sale(10, at(addDays(TODAY, back), "11:00:00"));
        await w2.sale(10, at(TODAY, "11:00:00"));
        known(await now(ctx2), 140, 2);
    });

    test("today closed: only what was left, whatever was expected; then a later sale", async () => {
        for (const status of ["approved", "pending"]) {
            const ctx = await seedOrg();
            const w = writer(ctx);
            await w.close(YESTERDAY, 2000);
            await planDay(w);
            await w.close(TODAY, 1000, { status, closedAt: at(TODAY, "14:00:00"), expectedCash: 7500, countedCash: 7300, difference: -200 });
            known(await now(ctx), 1000);
            await w.sale(700, at(TODAY, "14:30:00"));
            known(await now(ctx), 1700);
        }
    });

    test("sent back, no leftInDrawer, and more out than in: not known", async () => {
        const back = await seedOrg();
        await writer(back).close(addDays(TODAY, -2), 2000);
        await writer(back).close(YESTERDAY, 2000, { status: "rejected" });
        notKnown(await now(back), "sentBack");

        for (const left of [undefined, null]) {
            const old = await seedOrg();
            await writer(old).close(YESTERDAY, left);
            notKnown(await now(old), "notCounted");
        }

        const over = await seedOrg();
        const w = writer(over);
        await w.close(YESTERDAY, 2000);
        await planDay(w);
        await w.supplier(7500, at(TODAY, "14:00:00"));
        known(await now(over), 0); // exactly empty is known
        await w.supplier(12500, at(TODAY, "14:10:00"));
        notKnown(await now(over), "overdrawn");
    });

    test("a close sent back and done again counts from the new close", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.sale(400, at(TODAY, "12:30:00")); // after the first count, before the second
        await w.close(TODAY, 1400, {
            closedAt: at(TODAY, "13:00:00"), attempts: [{ leftInDrawer: 1000, closedAt: at(TODAY, "12:00:00"), status: "rejected" }],
        });
        await w.sale(50, at(TODAY, "13:30:00"));
        known(await now(ctx), 1450);
    });

    test("branches: known ones are added, unknown ones named, a godown left out, other shops never mixed", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        await writer(other).close(YESTERDAY, 99999);
        await writer(other).sale(99999, at(TODAY, "11:00:00"));
        const [B, C, godown] = [await addBranch(ctx, "B"), await addBranch(ctx, "C"), await addBranch(ctx, "Godown")];
        await writer(ctx).close(YESTERDAY, 2000);
        await planDay(writer(ctx));
        await writer(ctx, B).close(TODAY, 1000, { closedAt: at(TODAY, "12:30:00") });
        await writer(ctx, B).sale(400, at(TODAY, "12:00:00")); // before B's count, after A's
        await writer(ctx, B).sale(700, at(TODAY, "13:00:00"));
        await writer(ctx, C).sale(50, at(TODAY, "13:00:00"));
        await writer(ctx, godown).expense(80, at(TODAY, "13:00:00")); // no cash ever went in
        assert.deepEqual(await now(ctx), {
            amount: 9200, branchesKnown: 2, branchesTotal: 3, openDays: 0,
            unknown: [{ branchId: id(C), branchName: "C", reason: "notCounted" }],
        });
        // The branch filter, as for a manager, and another shop's branch.
        known(await now(ctx, { branchIds: [id(B)] }), 1700);
        const foreign = await now(ctx, { branchIds: [id(other.branch)] });
        assert.deepEqual(foreign, { amount: null, branchesKnown: 0, branchesTotal: 0, openDays: 0, unknown: [] });
        // Cash moved into the godown's drawer: leaving it out would now hide money.
        const drawer = await ensureDrawer({ ...godown.toObject() });
        await writer(ctx, godown).move({ amount: 10, toAccountId: drawer._id, toBranchId: godown._id });
        assert.deepEqual((await now(ctx)).unknown.map((u) => u.branchName), ["C", "Godown"]);
        // Switched off branches are not on Home.
        await M("Branch").updateOne({ _id: C._id }, { isActive: false });
        assert.deepEqual((await now(ctx)).unknown.map((u) => u.branchName), ["Godown"]);
    });

    test("a new shop with nothing in it: not counted", async () => {
        const ctx = await seedOrg();
        assert.deepEqual(await now(ctx), {
            amount: null, branchesKnown: 0, branchesTotal: 1, openDays: 0,
            unknown: [{ branchId: id(ctx.branch), branchName: "Main Branch", reason: "notCounted" }],
        });
    });
});

describe("drawerNow: which side of the count", () => {
    test("a record at the exact moment of the close is after it; 1 ms earlier is in the count", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        const closedAt = at(TODAY, "14:00:00");
        const before = new Date(closedAt.getTime() - 1);
        await w.close(TODAY, 1000, { closedAt });
        for (const t of [before, closedAt]) {
            await w.sale(100, t);
            await w.payment(20, t);
            await w.ret(5, t);
            await w.supplier(3, t);
            await w.salary({ amount: 1, paidAt: t });
        }
        known(await now(ctx), 1000 + 100 + 20 - 5 - 3 - 1);
    });

    test("closed after midnight with cash moved in between: not known, unless it adds up to nothing", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        // The shop sold at 00:10 and closed yesterday at 00:40: was the 500 counted?
        await w.close(YESTERDAY, 2000, { closedAt: at(TODAY, "00:40:00") });
        await w.sale(500, at(TODAY, "00:10:00"));
        await w.sale(100, at(TODAY, "09:00:00"));
        notKnown(await now(ctx), "notCounted");
        await w.ret(500, at(TODAY, "00:20:00")); // both ways give the same cash now
        known(await now(ctx), 2100);
        await w.sale(9, at(TODAY, "00:30:00"));
        notKnown(await now(ctx), "notCounted");
        // Closing today settles it.
        await w.close(TODAY, 800, { closedAt: at(TODAY, "14:00:00") });
        known(await now(ctx), 800);
    });

    test("a late close is just as unsure about an expense, a money move, a payout or JazzCash is not", async () => {
        const closedAt = at(TODAY, "10:00:00");
        const early = at(TODAY, "09:00:00");
        const kinds = {
            expense: (w) => w.expense(10, at(TODAY, "05:00:00"), early),
            payout: (w) => w.salary({ amount: 10, paidAt: early }),
            move: (w, d) => w.move({ amount: 10, toAccountId: d._id, toBranchId: d.branchId, createdAt: early }),
        };
        for (const [name, write] of Object.entries(kinds)) {
            const ctx = await seedOrg();
            const w = writer(ctx);
            await w.close(YESTERDAY, 2000, { closedAt });
            await w.sale(700, early, { moneyAccountId: oid() }); // not drawer money
            known(await now(ctx), 2000);
            await write(w, await ensureDrawer(ctx.branch.toObject()));
            const r = await now(ctx);
            assert.equal(r.unknown[0]?.reason, "notCounted", name);
        }
        // Closed two days late; an expense of the day between, written after the close.
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(addDays(TODAY, -2), 2000, { closedAt });
        await w.expense(10, at(YESTERDAY, "05:00:00"), at(TODAY, "11:00:00"));
        notKnown(await now(ctx), "notCounted");
    });

    test("11:59 pm and 12:01 am Karachi", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(YESTERDAY, 1000, { closedAt: at(YESTERDAY, "23:58:00") });
        await w.sale(10, at(YESTERDAY, "23:59:00"));
        await w.expense(3, at(YESTERDAY, "05:00:00"), at(YESTERDAY, "23:59:00"));
        known(await now(ctx, { now: at(YESTERDAY, "23:59:30") }), 1007);
        await w.sale(100, at(TODAY, "00:01:00"));
        known(await now(ctx, { now: at(TODAY, "00:01:30") }), 1107);
        // Seven days back is counted in Karachi days.
        await w.close(addDays(TODAY, 7), 5, { closedAt: at(addDays(TODAY, 7), "23:58:00") });
        known(await now(ctx, { now: at(addDays(TODAY, 14), "23:59:00") }), 5);
        notKnown(await now(ctx, { now: at(addDays(TODAY, 15), "00:01:00") }), "notCounted");
    });

    test("offline sales count from when they were sold, not from when they arrived", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(TODAY, 1000, { closedAt: at(TODAY, "14:00:00") });
        const offline = { offline: true, syncedAt: at(TODAY, "14:50:00"), afterDayClose: true };
        await w.sale(100, at(TODAY, "13:00:00"), offline); // its cash was counted
        await w.sale(20, at(TODAY, "14:10:00"), offline);
        await w.sale(3, NOW, { ...offline, soldAtOriginal: at(TODAY, "13:00:00") }); // moved by a closed month
        await w.sale(4, NOW, { ...offline, soldAtOriginal: at(TODAY, "14:20:00") });
        await w.sale(5, new Date(NOW.getTime() + 240000), offline); // a phone clock a little ahead
        known(await now(ctx), 1029);
    });

    test("expenses: before and after today's close, added later to the counted day, or to an older open day", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        const day = at(YESTERDAY, "05:00:00"); // a date without a time, as the form sends it
        await w.close(YESTERDAY, 1000);
        await w.expense(1, day, at(YESTERDAY, "20:00:00")); // before the count
        await w.expense(20, day, at(YESTERDAY, "22:00:00")); // after it, the same day
        await w.expense(300, day, at(TODAY, "09:00:00")); // forgotten, added the next day
        await w.expense(400, at(addDays(YESTERDAY, -1), "05:00:00"), at(TODAY, "09:00:00"));
        known(await now(ctx), 980);
        await w.expense(50, at(TODAY, "05:00:00"), at(TODAY, "09:00:00"));
        known(await now(ctx), 930);
        // Changed and deleted expenses: the record as it is now.
        await M("Expense").updateOne({ amount: 50, organizationId: ctx.org._id }, { amount: 60 });
        known(await now(ctx), 920);
        await M("Expense").deleteOne({ amount: 60, organizationId: ctx.org._id });
        known(await now(ctx), 980);
    });
});

describe("drawerNow: which money", () => {
    test("money in other accounts, legacy salary and the at-sale payment rows are not added", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        const t = at(TODAY, "11:00:00");
        const jazz = { moneyAccountId: oid() };
        await w.close(YESTERDAY, 1000);
        await w.sale(100, t, jazz);
        await w.payment(100, t, jazz);
        await w.payment(100, t, { type: "payment_reversal", ...jazz });
        await w.ret(100, t, { refundAccountId: oid() });
        await w.supplier(100, t, jazz);
        await w.supplier(100, t, { type: "purchase" });
        await w.supplier(100, t, { type: "purchase_reversal" });
        await w.expense(100, t, t, jazz);
        await w.salary({ amount: 100, paidAt: t, ...jazz }, { amount: 100, paidAt: t, legacy: true });
        await w.payment(100, t, { type: "return" });
        await w.payment(100, t, { type: "writeoff" });
        known(await now(ctx), 1000);
        // Credit sale with 40 paid at the counter: the 40 once, new and old rows.
        await w.sale(40, t, { paymentType: "credit", totalAmount: 100 });
        await w.payment(40, t, { atSale: true });
        await w.payment(40, t, { referenceSaleId: oid(), note: "Partial payment at time of sale" });
        known(await now(ctx), 1040);
        // A record that stores the drawer's own id is drawer money.
        const drawer = await ensureDrawer(ctx.branch.toObject());
        await w.sale(7, t, { moneyAccountId: drawer._id });
        known(await now(ctx), 1047);
        // The seller chose another account, which was refused at sync: not cash.
        await w.sale(500, t, { offline: true, moneyAccountFallback: true });
        known(await now(ctx), 1047);
    });

    test("undone payments and payouts leave or return the cash when they are undone", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        const old = at(YESTERDAY, "12:00:00");
        const t = at(TODAY, "11:00:00");
        await w.close(YESTERDAY, 1000);
        await w.payment(100, old, { reversedAt: t });
        await w.payment(100, t, { type: "payment_reversal" });
        known(await now(ctx), 900);
        await w.salary({ amount: 50, paidAt: old, reversedAt: t }, { amount: -50, paidAt: t, kind: "reversal" }, { amount: 5, paidAt: t });
        known(await now(ctx), 945);
    });

    test("money moves: into and out of the drawer, between two drawers, reversed and backdated ones", async () => {
        const ctx = await seedOrg();
        const B = await addBranch(ctx, "B");
        const [a, b] = [await ensureDrawer(ctx.branch.toObject()), await ensureDrawer(B.toObject())];
        const w = writer(ctx);
        await w.close(YESTERDAY, 1000);
        await writer(ctx, B).close(TODAY, 500, { closedAt: at(TODAY, "10:00:00") });
        const from = { fromAccountId: a._id, fromBranchId: ctx.branch._id };
        const to = { toAccountId: a._id, toBranchId: ctx.branch._id };
        const bank = { toAccountId: oid(), toBranchId: ctx.branch._id }; // a bank account of the branch
        await w.move({ amount: 300, ...from, ...bank });
        await w.move({ amount: 50, kind: "capital", ...to });
        await w.move({ amount: 999, ...to, status: "reversed" });
        await w.move({ amount: 999, ...to, day: addDays(YESTERDAY, -1) }); // an older day still open
        // A gave B 70 today, before B closed today: out of A, already in B's count.
        await w.move({ amount: 70, ...from, toAccountId: b._id, toBranchId: B._id });
        known(await now(ctx, { branchIds: [id(ctx.branch)] }), 680);
        known(await now(ctx, { branchIds: [id(B)] }), 500);
        assert.equal((await now(ctx)).amount, 1180);
    });

    test("paisa add up exactly", async () => {
        const ctx = await seedOrg();
        const w = writer(ctx);
        await w.close(YESTERDAY, 0.1);
        for (let i = 0; i < 7; i += 1) await w.sale(0.1, at(TODAY, "11:00:00"));
        await w.expense(0.8, at(TODAY, "12:00:00"));
        known(await now(ctx), 0);
    });
});

// ── Through the API, on the real today ─────────────────────────────────────

const ok = (res) => { assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body)); return res.body.data; };
const home = async (api, q = "") => ok(await api.get(`/reports/dashboard-summary${q}`)).today;
let n = 0;
const key = () => ({ "Idempotency-Key": `drawer-${Date.now()}-${++n}` });

/** One of every kind of drawer record, and some JazzCash, through the API. */
async function busyDay(ctx, { moves = true } = {}) {
    const { api } = ctx;
    const branchId = id(ctx.branch);
    const today = todayLocal();
    const jazz = ok(await api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId }));
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, item._id, 1000, 100);
    const sale = ok(await api.post("/sales", cash(branchId, [line(item._id, 100, 150)]))); // +15,000
    ok(await api.post("/sales", { ...cash(branchId, [line(item._id, 2, 150)]), moneyAccountId: id(jazz) }));
    const cust = ok(await api.post("/customers", { branchId, name: "Bilal", openingBalance: 5000 }));
    ok(await api.post("/sales", { branchId, paymentType: "credit", customerId: id(cust), items: [line(item._id, 4, 150)], amountPaid: 100 })); // +100
    ok(await api.post(`/sales/${id(sale)}/returns`, { items: [{ itemId: id(item), quantity: 2 }] })); // −300
    ok(await api.post("/payments", { customerId: id(cust), branchId, amount: 900 }, key())); // +900
    const wrong = ok(await api.post("/payments", { customerId: id(cust), branchId, amount: 70 }, key())).entry;
    ok(await api.post(`/payments/${id(wrong)}/reverse`, { reason: "Typed wrong" })); // ±0
    ok(await api.post("/expenses", { branchId, category: "misc", amount: 250, date: today })); // −250
    const supplier = ok(await api.post("/suppliers", { name: "Wholesaler", openingBalance: 5000 }));
    ok(await api.post(`/suppliers/${id(supplier)}/payments`, { amount: 400, branchId }, key())); // −400
    ok(await api.post("/stock/add", { itemId: id(item), branchId, quantity: 1, costPrice: 100, supplierId: id(supplier), paidAmount: 60 })); // −60
    const emp = ok(await api.post("/employees", { branchId, name: "Ali Raza", monthlySalary: 30000 }));
    const salary = ok(await api.post("/salary", { employeeId: emp._id, month: today.slice(0, 7), amount: 1000 })); // −1,000
    ok(await api.post("/salary", { employeeId: emp._id, month: today.slice(0, 7), amount: 500 }));
    ok(await api.post(`/salary/${id(salary)}/reverse`, { paymentIndex: 1, reason: "Paid by mistake" })); // ±0
    let net = 15000 + 100 - 300 + 900 - 250 - 400 - 60 - 1000;
    if (moves) {
        const drawer = await ensureDrawer(ctx.branch.toObject());
        ok(await api.post("/ledger/moves", { day: today, kind: "transfer", amount: 2000, fromAccountId: id(drawer), toAccountId: id(jazz) }, key()));
        ok(await api.post("/ledger/moves", { day: today, kind: "capital", amount: 30, toAccountId: id(drawer) }, key()));
        net += 30 - 2000;
    }
    return net;
}

describe("today.drawerNow on GET /reports/dashboard-summary", () => {
    test("drift guard: what was left yesterday + expectedCash(today), with every kind of record", async () => {
        const ctx = await seedOrg();
        const yesterday = addDays(todayLocal(), -1);
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(localMidnight(yesterday).getTime() - 86400000),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 2000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 2000 },
            ],
        });
        await writer(ctx).close(yesterday, 2000);
        const net = await busyDay(ctx);
        const till = await todayTill({ organizationId: ctx.org._id });
        const exp = await expectedCash({ organizationId: ctx.org._id, branchId: ctx.branch._id, date: todayLocal() });
        for (const [part, value] of Object.entries(exp.breakdown)) {
            if (part !== "notInDrawer") assert.notEqual(value, 0, `the guard needs a record of ${part}`);
        }
        assert.equal(exp.expectedCash, net);

        const today = await home(ctx.api);
        known(today.drawerNow, 2000 + net);
        assert.equal(today.till.cashInDrawerNow, till.cashInDrawerNow, "the old figure is unchanged");
        assert.equal(today.till.cashInDrawerNow, net);
    });

    test("closing today from the app, then every kind of record after it", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        ok(await ctx.api.post("/sales", cash(ctx.branch, [line(item._id, 4, 150)])));
        assert.equal((await home(ctx.api)).drawerNow.unknown[0].reason, "notCounted");
        const close = (countedCash, leftInDrawer) => ({ branchId: id(ctx.branch), openingCash: 0, countedCash, leftInDrawer });

        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const first = ok(await cashier.api.post("/day-close", close(600, 300)));
        known((await home(ctx.api)).drawerNow, 300);
        ok(await ctx.api.post(`/day-close/${first.id}/reject`, { reason: "Count again" }));
        assert.equal((await home(ctx.api)).drawerNow.unknown[0].reason, "sentBack");
        ok(await ctx.api.post("/day-close", close(600, 600)));
        known((await home(ctx.api)).drawerNow, 600);
        const net = await busyDay(ctx, { moves: false });
        known((await home(ctx.api)).drawerNow, 600 + net);
    });

    test("a manager and a cashier see their own branch only", async () => {
        const ctx = await seedOrg();
        const B = await addBranch(ctx, "B");
        const yesterday = addDays(todayLocal(), -1);
        await writer(ctx).close(yesterday, 2000);
        await writer(ctx, B).close(yesterday, 30);
        assert.equal((await home(ctx.api)).drawerNow.amount, 2030);
        known((await home(ctx.api, `?branchId=${id(B)}`)).drawerNow, 30);
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(ctx, role, B._id);
            known((await home(staff.api, `?branchId=${id(ctx.branch)}`)).drawerNow, 30);
        }
    });

    test("when it can't be worked out the page still loads, with drawerNow null", async (t) => {
        const ctx = await seedOrg();
        const DayClose = M("DayClose");
        t.mock.method(console, "error", () => {});
        const find = DayClose.find.bind(DayClose);
        t.mock.method(DayClose, "find", (filter, ...rest) => {
            if (filter?.date?.$lte) throw new Error("boom"); // only drawerNow asks this way
            return find(filter, ...rest);
        });
        const today = await home(ctx.api);
        assert.equal(today.drawerNow, null);
        assert.equal(today.till.cashInDrawerNow, 0);
    });

    test("one read per collection, whatever the number of branches, and each on an index", async () => {
        const ctx = await seedOrg();
        const branches = [ctx.branch, await addBranch(ctx, "B"), await addBranch(ctx, "C")];
        for (const b of branches) await writer(ctx, b).close(YESTERDAY, 10, { closedAt: at(TODAY, "00:10:00") });
        const seen = [];
        mongoose.set("debug", (coll, method, ...args) => seen.push({ coll, method, args }));
        try {
            known(await now(ctx), 30, 0, 3);
        } finally {
            mongoose.set("debug", false);
        }
        assert.equal(seen.length, 10, seen.map((s) => `${s.coll}.${s.method}`).join(", "));
        for (const { coll, method, args } of seen) {
            if (["branches", "accounts", "daycloses"].includes(coll)) continue; // a few rows per shop
            const c = mongoose.connection.db.collection(coll);
            const cursor = method === "aggregate" ? c.aggregate(args[0]) : c.find(args[0]);
            const out = await cursor.explain("queryPlanner");
            const plan = JSON.stringify((out.queryPlanner ?? out.stages[0].$cursor.queryPlanner).winningPlan);
            const indexes = plan.match(/"indexName":"[^"]+"/g) ?? [];
            assert.ok(indexes.length >= branches.length, `${coll} reads an index for each branch`);
            assert.ok(indexes.every((i) => /branchId/i.test(i)), `${coll}: ${indexes.join(" ")}`);
            assert.ok(!plan.includes("COLLSCAN"), `${coll} does not read everything`);
        }
    });
});
