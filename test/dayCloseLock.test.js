// Lock closed days, Step 1 (backend): expenses in a closed day (pending or
// approved close) are locked for staff, the owner may override with a
// reason, an expense dated today after today's close is allowed and flagged,
// every change to a closed day is logged (DayCloseChange) and shown on the
// close as lateChanges. Plus the cashier branch fixes (expenses, salary).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { M, id } from "./reportFixtures.js";
import { addDays, todayLocal } from "../src/utils/period.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const today = () => todayLocal();
const daysAgo = (n) => addDays(todayLocal(), -n);
const monthOf = (date) => date.slice(0, 7);
const pause = () => new Promise((r) => setTimeout(r, 5));

/** "2026-12-05" → "5 Dec 2026" */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pretty = (d) => { const [y, m, dd] = d.split("-").map(Number); return `${dd} ${MONTHS[m - 1]} ${y}`; };
const lockedMsg = (d) => `${pretty(d)} is already closed for this branch. Only the owner can change it.`;

const del = (who, expenseId, body) => {
    const r = request(app).delete(`/api/v1/expenses/${expenseId}`).set("Authorization", `Bearer ${who.token}`);
    return body === undefined ? r : r.send(body);
};

async function closeDay(who, date, branchId) {
    const res = await who.api.post("/day-close", { ...(branchId ? { branchId: id(branchId) } : {}), date, countedCash: 0 });
    assert.equal(res.status, 201, res.body.message);
    await pause(); // log rows written after this are strictly after closedAt
    return res.body.data;
}

async function addExpense(who, body) {
    return who.api.post("/expenses", { category: "misc", ...body });
}

async function makeExpense(who, branchId, amount, date) {
    const res = await addExpense(who, { branchId: id(branchId), amount, date });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

const logOf = (expenseId) => M("DayCloseChange").find({ refId: expenseId }).sort({ createdAt: 1, _id: 1 }).lean();

async function listMonth(ctx, branchId, month) {
    const res = await ctx.api.get(`/day-close?branchId=${id(branchId)}&month=${month}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
}

describe("staff are blocked in a closed day", () => {
    test("manager: past approved day and past pending day → 409 DAY_CLOSED, canOverride false", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const approvedDay = daysAgo(3);
        const pendingDay = daysAgo(2);
        const approved = await closeDay(ctx, approvedDay, ctx.branch);
        const pending = await closeDay(manager, pendingDay);
        assert.equal(approved.status, "approved");
        assert.equal(pending.status, "pending");

        for (const [d, close] of [[approvedDay, approved], [pendingDay, pending]]) {
            const res = await addExpense(manager, { branchId: id(ctx.branch), amount: 100, date: d });
            assert.equal(res.status, 409);
            assert.deepEqual(res.body, {
                success: false,
                message: lockedMsg(d),
                code: "DAY_CLOSED",
                errors: { date: lockedMsg(d) },
                day: { date: d, status: close.status, closeId: close.id },
                canOverride: false,
            });
            // A reason does not help staff.
            const withReason = await addExpense(manager, { branchId: id(ctx.branch), amount: 100, date: d, closedDayReason: "please" });
            assert.equal(withReason.status, 409);
            assert.equal(withReason.body.canOverride, false);
        }
        assert.equal(await M("Expense").countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: ctx.org._id }), 0);
    });

    test("editing the amount of an expense in a closed day is blocked (no errors map); nothing changes", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        const e = await makeExpense(manager, ctx.branch, 100, d);
        const close = await closeDay(ctx, d, ctx.branch);

        const res = await manager.api.put(`/expenses/${e._id}`, { amount: 150 });
        assert.equal(res.status, 409);
        assert.deepEqual(res.body, {
            success: false, message: lockedMsg(d), code: "DAY_CLOSED",
            day: { date: d, status: "approved", closeId: close.id }, canOverride: false,
        });
        assert.equal((await M("Expense").findById(e._id).lean()).amount, 100);
    });

    test("moving the date into or out of a closed day is blocked", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const closed = daysAgo(3);
        const open = daysAgo(2);
        const inClosed = await makeExpense(manager, ctx.branch, 100, closed);
        const inOpen = await makeExpense(manager, ctx.branch, 50, open);
        await closeDay(manager, closed);

        const into = await manager.api.put(`/expenses/${inOpen._id}`, { date: closed });
        assert.equal(into.status, 409);
        assert.equal(into.body.day.date, closed);
        assert.deepEqual(into.body.errors, { date: lockedMsg(closed) });

        const outOf = await manager.api.put(`/expenses/${inClosed._id}`, { date: open });
        assert.equal(outOf.status, 409);
        assert.equal(outOf.body.day.date, closed);
        assert.equal(outOf.body.errors, undefined); // the requested date itself is open
    });

    test("category / description edits and the same date sent again are allowed, with no log", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        const e = await makeExpense(manager, ctx.branch, 100, d);
        await closeDay(manager, d);

        const cat = await manager.api.put(`/expenses/${e._id}`, { category: "rent", description: "June rent" });
        assert.equal(cat.status, 200, cat.body.message);
        assert.equal(cat.body.data.category, "rent");
        assert.equal(cat.body.data.afterDayClose, undefined);

        const same = await manager.api.put(`/expenses/${e._id}`, { date: d, amount: 100, description: "x" });
        assert.equal(same.status, 200, same.body.message);
        // Another time on the same Karachi day is the same day.
        const sameDay = await manager.api.put(`/expenses/${e._id}`, { date: `${d}T10:00:00+05:00` });
        assert.equal(sameDay.status, 200, sameDay.body.message);

        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: ctx.org._id }), 0);
    });

    test("a rejected (sent back) day is open: create and edit allowed, nothing logged", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        const close = await closeDay(manager, d);
        const rej = await ctx.api.post(`/day-close/${close.id}/reject`, { reason: "count again" });
        assert.equal(rej.status, 200, rej.body.message);

        const e = await makeExpense(manager, ctx.branch, 100, d);
        assert.equal(e.afterDayClose, undefined);
        const ed = await manager.api.put(`/expenses/${e._id}`, { amount: 120 });
        assert.equal(ed.status, 200, ed.body.message);
        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: ctx.org._id }), 0);
    });
});

describe("owner override", () => {
    test("without a reason → 409 canOverride true; bad reason → 400; with a reason → saved, flagged, logged", async () => {
        const ctx = await seedOrg();
        const d = daysAgo(2);
        const close = await closeDay(ctx, d, ctx.branch);
        const body = { branchId: id(ctx.branch), amount: 300, date: d };

        const no = await addExpense(ctx, body);
        assert.equal(no.status, 409);
        assert.deepEqual(no.body, {
            success: false, message: lockedMsg(d), code: "DAY_CLOSED",
            errors: { date: lockedMsg(d) },
            day: { date: d, status: "approved", closeId: close.id }, canOverride: true,
        });

        const bad = await addExpense(ctx, { ...body, closedDayReason: "  x " });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "VALIDATION_ERROR");
        assert.equal(bad.body.errors.closedDayReason, '"closedDayReason" length must be at least 3 characters long');
        const long = await addExpense(ctx, { ...body, closedDayReason: "a".repeat(301) });
        assert.equal(long.status, 400);
        assert.ok(long.body.errors.closedDayReason);

        const ok = await addExpense(ctx, { ...body, closedDayReason: "  Forgot the electrician  " });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(ok.body.data.afterDayClose, true);
        assert.equal(ok.body.data.closedDayReason, "Forgot the electrician");
        assert.equal(String(ok.body.data.closedDayBy), id(ctx.admin));

        const [row, ...rest] = await logOf(ok.body.data._id);
        assert.equal(rest.length, 0);
        assert.equal(row.date, d);
        assert.equal(String(row.closeId), close.id);
        assert.equal(row.closeStatus, "approved");
        assert.equal(row.kind, "expense");
        assert.equal(row.action, "create");
        assert.equal(row.amount, 300);
        assert.equal(row.cashEffect, -300);
        assert.equal(row.override, true);
        assert.equal(row.reason, "Forgot the electrician");
        assert.equal(String(row.createdBy), id(ctx.admin));
        assert.equal(row.before, undefined);
    });

    test("owner edit of the amount in a closed day: one row with −(new − old)", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        const e = await makeExpense(manager, ctx.branch, 100, d);
        const close = await closeDay(manager, d); // pending

        const no = await ctx.api.put(`/expenses/${e._id}`, { amount: 160 });
        assert.equal(no.status, 409);
        assert.equal(no.body.canOverride, true);
        assert.equal(no.body.day.status, "pending");

        // The reason alone is not an edit.
        const onlyReason = await ctx.api.put(`/expenses/${e._id}`, { closedDayReason: "just a reason" });
        assert.equal(onlyReason.status, 400);
        assert.equal(onlyReason.body.message, '"value" must have at least 1 key');

        const ok = await ctx.api.put(`/expenses/${e._id}`, { amount: 160, closedDayReason: "Wrong amount" });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.amount, 160);
        assert.equal(ok.body.data.afterDayClose, true);
        assert.equal(ok.body.data.closedDayReason, "Wrong amount");

        const rows = await logOf(e._id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].action, "edit");
        assert.equal(rows[0].closeStatus, "pending");
        assert.equal(String(rows[0].closeId), close.id);
        assert.equal(rows[0].cashEffect, -60);
        assert.equal(rows[0].amount, 160);
        assert.equal(rows[0].before.amount, 100);
        assert.equal(rows[0].after.amount, 160);
        assert.ok(rows[0].before.date instanceof Date);
    });

    test("owner moves an expense between two closed days: a row for each day", async () => {
        const ctx = await seedOrg();
        const from = daysAgo(3);
        const to = daysAgo(2);
        const e = await makeExpense(ctx, ctx.branch, 100, from);
        await closeDay(ctx, from, ctx.branch);
        await closeDay(ctx, to, ctx.branch);

        const ok = await ctx.api.put(`/expenses/${e._id}`, { date: to, amount: 120, closedDayReason: "Wrong day" });
        assert.equal(ok.status, 200, ok.body.message);
        const rows = await logOf(e._id);
        assert.equal(rows.length, 2);
        const byDay = Object.fromEntries(rows.map((r) => [r.date, r]));
        assert.equal(byDay[from].cashEffect, 100);
        assert.equal(byDay[from].amount, 100);
        assert.equal(byDay[to].cashEffect, -120);
        assert.equal(byDay[to].amount, 120);
        for (const r of rows) {
            assert.equal(r.action, "edit");
            assert.equal(r.override, true);
            assert.equal(r.before.amount, 100);
            assert.equal(r.after.amount, 120);
        }
    });

    test("owner moves an expense out of a closed day into an open one: only the closed day is logged", async () => {
        const ctx = await seedOrg();
        const closed = daysAgo(3);
        const e = await makeExpense(ctx, ctx.branch, 80, closed);
        await closeDay(ctx, closed, ctx.branch);
        const ok = await ctx.api.put(`/expenses/${e._id}`, { date: daysAgo(2), closedDayReason: "Wrong day" });
        assert.equal(ok.status, 200, ok.body.message);
        const rows = await logOf(e._id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].date, closed);
        assert.equal(rows[0].cashEffect, 80);
    });

    test("delete in a closed day: 409 without a reason, then logged with +old amount", async () => {
        const ctx = await seedOrg();
        const d = daysAgo(2);
        const e = await makeExpense(ctx, ctx.branch, 250, d);
        const close = await closeDay(ctx, d, ctx.branch);

        const noBody = await del(ctx, e._id);
        assert.equal(noBody.status, 409);
        assert.deepEqual(noBody.body, {
            success: false, message: lockedMsg(d), code: "DAY_CLOSED",
            day: { date: d, status: "approved", closeId: close.id }, canOverride: true,
        });
        const bad = await del(ctx, e._id, { closedDayReason: "" });
        assert.equal(bad.status, 400);
        assert.ok(bad.body.errors.closedDayReason);

        const ok = await del(ctx, e._id, { closedDayReason: "Entered twice" });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(await M("Expense").countDocuments({ _id: e._id }), 0);
        const rows = await logOf(e._id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].action, "delete");
        assert.equal(rows[0].amount, 250);
        assert.equal(rows[0].cashEffect, 250);
        assert.equal(rows[0].before.amount, 250);
        assert.equal(rows[0].after, undefined);
        assert.equal(rows[0].reason, "Entered twice");
    });

    test("delete in an open day needs no body and logs nothing; a bad id is 404", async () => {
        const ctx = await seedOrg();
        const e = await makeExpense(ctx, ctx.branch, 10, daysAgo(2));
        const ok = await del(ctx, e._id);
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal((await del(ctx, "not-an-id")).status, 404);
        assert.equal((await del(ctx, e._id)).status, 404);
    });
});

describe("an expense dated today after today's close", () => {
    test("allowed for a manager without a reason, flagged and logged; edits of it are locked", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const close = await closeDay(manager, today()); // pending

        const res = await addExpense(manager, { branchId: id(ctx.branch), amount: 40, date: today() });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.afterDayClose, true);
        assert.equal(res.body.data.closedDayReason, undefined);
        assert.equal(res.body.data.closedDayBy, undefined);

        const noDate = await addExpense(manager, { branchId: id(ctx.branch), amount: 15 });
        assert.equal(noDate.status, 201, noDate.body.message);
        assert.equal(noDate.body.data.afterDayClose, true);

        const [row] = await logOf(res.body.data._id);
        assert.equal(row.date, today());
        assert.equal(String(row.closeId), close.id);
        assert.equal(row.closeStatus, "pending");
        assert.equal(row.action, "create");
        assert.equal(row.cashEffect, -40);
        assert.equal(row.override, false);
        assert.equal(row.reason, null);

        // Changing it afterwards is an edit of a closed day.
        const edit = await manager.api.put(`/expenses/${res.body.data._id}`, { amount: 45 });
        assert.equal(edit.status, 409);
        assert.equal(edit.body.code, "DAY_CLOSED");
    });

    test("an expense today when today is not closed is not flagged", async () => {
        const ctx = await seedOrg();
        const e = await makeExpense(ctx, ctx.branch, 5, today());
        assert.equal(e.afterDayClose, undefined);
        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: ctx.org._id }), 0);
    });
});

describe("lateChanges on the close (GET /day-close)", () => {
    test("count and cashEffect, rows before a re-close excluded", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        const first = await closeDay(manager, d); // pending

        // Logged during the first close (later sent back and closed again).
        assert.equal((await addExpense(ctx, { branchId: id(ctx.branch), amount: 70, date: d, closedDayReason: "Old one" })).status, 201);
        assert.equal((await ctx.api.post(`/day-close/${first.id}/reject`, { reason: "recount" })).status, 200);
        await pause();
        const again = await closeDay(manager, d);
        assert.equal(again.id, first.id);

        const keep = await makeExpense(manager, ctx.branch, 30, daysAgo(3));
        await closeDay(ctx, daysAgo(3), ctx.branch);
        const a = await addExpense(ctx, { branchId: id(ctx.branch), amount: 100, date: d, closedDayReason: "Late bill" });
        assert.equal(a.status, 201);
        const b = await makeExpense(ctx, ctx.branch, 20, daysAgo(4));
        // move b (open day) into d (closed): −20 on d
        assert.equal((await ctx.api.put(`/expenses/${b._id}`, { date: d, closedDayReason: "Wrong day" })).status, 200);
        // delete the expense of the other closed day: +30 there, not on d
        assert.equal((await del(ctx, keep._id, { closedDayReason: "Duplicate" })).status, 200);

        const list = await listMonth(ctx, ctx.branch, monthOf(d));
        const close = list.closes.find((c) => c.date === d);
        assert.equal(close.lateChanges.count, 2);
        assert.equal(close.lateChanges.cashEffect, -120);
        assert.equal(close.lateChanges.items.length, 2);
        const [i1, i2] = close.lateChanges.items;
        assert.deepEqual(
            { kind: i1.kind, action: i1.action, amount: i1.amount, cashEffect: i1.cashEffect, reason: i1.reason, override: i1.override, before: i1.before, after: i1.after },
            { kind: "expense", action: "create", amount: 100, cashEffect: -100, reason: "Late bill", override: true, before: null, after: null },
        );
        assert.deepEqual(i1.by, { id: id(ctx.admin), name: "Owner Test" });
        assert.ok(i1.at);
        assert.equal(i2.action, "edit");
        assert.equal(i2.cashEffect, -20);
        assert.equal(i2.before.amount, 20);
        assert.equal(i2.after.amount, 20);

        if (monthOf(daysAgo(3)) === monthOf(d)) {
            const other = list.closes.find((c) => c.date === daysAgo(3));
            assert.equal(other.lateChanges.count, 1);
            assert.equal(other.lateChanges.cashEffect, 30);
            assert.equal(other.lateChanges.items[0].action, "delete");
        }
    });

    test("a close with no changes has an empty lateChanges", async () => {
        const ctx = await seedOrg();
        const d = daysAgo(2);
        await closeDay(ctx, d, ctx.branch);
        const list = await listMonth(ctx, ctx.branch, monthOf(d));
        assert.deepEqual(list.closes.find((c) => c.date === d).lateChanges, { count: 0, cashEffect: 0, items: [] });
    });

    test("items are capped at 20, count and cashEffect cover all", async () => {
        const ctx = await seedOrg();
        const close = await closeDay(ctx, today(), ctx.branch);
        for (let i = 0; i < 22; i += 1) {
            assert.equal((await addExpense(ctx, { branchId: id(ctx.branch), amount: 1 })).status, 201);
        }
        const list = await listMonth(ctx, ctx.branch, monthOf(today()));
        const c = list.closes.find((x) => x.id === close.id);
        assert.equal(c.lateChanges.count, 22);
        assert.equal(c.lateChanges.cashEffect, -22);
        assert.equal(c.lateChanges.items.length, 20);
    });
});

describe("Karachi day boundary", () => {
    test("00:30 Karachi on a closed day is locked; 23:59 the evening before is not", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = daysAgo(2);
        await closeDay(manager, d);
        const prev = addDays(d, -1);

        // d 00:30 Karachi = prev 19:30 UTC: still the closed day d.
        const early = await addExpense(manager, { branchId: id(ctx.branch), amount: 10, date: `${prev}T19:30:00.000Z` });
        assert.equal(early.status, 409);
        assert.equal(early.body.day.date, d);

        // prev 23:59 Karachi = prev 18:59 UTC: the open day before.
        const late = await addExpense(manager, { branchId: id(ctx.branch), amount: 10, date: `${prev}T18:59:00.000Z` });
        assert.equal(late.status, 201, late.body.message);

        // Moving it by one minute into d crosses into the closed day.
        const move = await manager.api.put(`/expenses/${late.body.data._id}`, { date: `${prev}T19:00:00.000Z` });
        assert.equal(move.status, 409);
    });
});

describe("branch fixes for cashiers", () => {
    async function cashierWith(ctx, permissions) {
        await M("Permission").create({ organizationId: ctx.org._id, role: "cashier", userId: null, permissions });
        return staffUser(ctx, "cashier", ctx.branch._id);
    }

    test("createExpense: a cashier is locked to their own branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const cashier = await cashierWith(ctx, { expenses: { view: true, create: true, edit: true } });
        const res = await addExpense(cashier, { branchId: id(b2), amount: 10 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String(res.body.data.branchId), id(ctx.branch));
    });

    test("updateExpense: a cashier cannot edit other branches' or other people's expenses", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const cashier = await cashierWith(ctx, { expenses: { view: true, create: true, edit: true } });
        const otherBranch = await makeExpense(ctx, b2, 10, daysAgo(1));
        const ownBranchByOwner = await makeExpense(ctx, ctx.branch, 10, daysAgo(1));
        const own = await makeExpense(cashier, ctx.branch, 10, daysAgo(1));

        assert.equal((await cashier.api.put(`/expenses/${otherBranch._id}`, { amount: 99 })).status, 404);
        assert.equal((await cashier.api.put(`/expenses/${ownBranchByOwner._id}`, { amount: 99 })).status, 404);
        assert.equal((await M("Expense").findById(otherBranch._id).lean()).amount, 10);
        const ok = await cashier.api.put(`/expenses/${own._id}`, { amount: 99 });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.amount, 99);
    });

    test("deleteExpense stays owner only", async () => {
        const ctx = await seedOrg();
        const cashier = await cashierWith(ctx, { expenses: { view: true, create: true, edit: true } });
        const e = await makeExpense(cashier, ctx.branch, 10, daysAgo(1));
        assert.equal((await del(cashier, e._id)).status, 403);
    });

    test("salary: a cashier can only pay employees of their own branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        const cashier = await cashierWith(ctx, { salary: { view: true, record: true } });
        const mk = async (branchId) => {
            const r = await ctx.api.post("/employees", { branchId: id(branchId), name: "Ali Raza", monthlySalary: 30000 });
            assert.equal(r.status, 201, r.body.message);
            return r.body.data;
        };
        const far = await mk(b2);
        const near = await mk(ctx.branch);
        const month = monthOf(today());

        const refused = await cashier.api.post("/salary", { employeeId: far._id, month, amount: 100 });
        assert.equal(refused.status, 403);
        assert.equal(refused.body.message, "You can only record salary payments for employees in your branch");
        const ok = await cashier.api.post("/salary", { employeeId: near._id, month, amount: 100 });
        assert.equal(ok.status, 201, ok.body.message);
    });
});

describe("list scoping: every non-admin sees their own branch only", () => {
    async function twoBranches() {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx);
        await M("Permission").create({
            organizationId: ctx.org._id, role: "cashier", userId: null,
            permissions: { expenses: { view: true }, salary: { view: true } },
        });
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        return { ctx, b2, cashier, manager };
    }
    const branchesOf = (rows) => [...new Set(rows.map((r) => String(r.branchId?._id ?? r.branchId)))].sort();

    test("GET /expenses: cashier and manager get their branch (query branchId ignored); owner sees all", async () => {
        const { ctx, b2, cashier, manager } = await twoBranches();
        await makeExpense(ctx, ctx.branch, 10, daysAgo(1));
        await makeExpense(ctx, b2, 20, daysAgo(1));

        for (const who of [cashier, manager]) {
            for (const q of ["", `?branchId=${id(b2)}`]) {
                const res = await who.api.get(`/expenses${q}`);
                assert.equal(res.status, 200, res.body.message);
                assert.deepEqual(branchesOf(res.body.data), [id(ctx.branch)]);
                assert.equal(res.body.pagination.total, 1);
            }
        }
        const all = await ctx.api.get("/expenses");
        assert.equal(all.status, 200);
        assert.deepEqual(branchesOf(all.body.data), [id(ctx.branch), id(b2)].sort());
        const one = await ctx.api.get(`/expenses?branchId=${id(b2)}`);
        assert.deepEqual(branchesOf(one.body.data), [id(b2)]);
    });

    test("GET /salary: cashier and manager get their branch (query branchId ignored); owner sees all", async () => {
        const { ctx, b2, cashier, manager } = await twoBranches();
        const month = monthOf(today());
        for (const b of [ctx.branch, b2]) {
            const emp = await ctx.api.post("/employees", { branchId: id(b), name: "Ali Raza", monthlySalary: 30000 });
            assert.equal(emp.status, 201, emp.body.message);
            const pay = await ctx.api.post("/salary", { employeeId: emp.body.data._id, month, amount: 100 });
            assert.equal(pay.status, 201, pay.body.message);
        }

        for (const who of [cashier, manager]) {
            for (const q of ["", `?branchId=${id(b2)}`]) {
                const res = await who.api.get(`/salary${q}`);
                assert.equal(res.status, 200, res.body.message);
                assert.deepEqual(branchesOf(res.body.data), [id(ctx.branch)]);
                assert.equal(res.body.pagination.total, 1);
            }
        }
        const all = await ctx.api.get("/salary");
        assert.equal(all.status, 200);
        assert.deepEqual(branchesOf(all.body.data), [id(ctx.branch), id(b2)].sort());
    });

    test("a cashier without a branch gets the manager's 400", async () => {
        const ctx = await seedOrg();
        await M("Permission").create({
            organizationId: ctx.org._id, role: "cashier", userId: null,
            permissions: { expenses: { view: true }, salary: { view: true } },
        });
        const cashier = await staffUser(ctx, "cashier", null);
        for (const path of ["/expenses", "/salary"]) {
            const res = await cashier.api.get(path);
            assert.equal(res.status, 400);
            assert.equal(res.body.message, "No branch assigned to your account");
        }
    });
});
