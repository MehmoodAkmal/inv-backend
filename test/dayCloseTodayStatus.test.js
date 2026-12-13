// Day close Phase 1b, step 1b-2 (Q4 backend): GET /day-close returns
// todayStatus, where each branch stands today (open / pending / approved /
// rejected), only for the month that contains today (Karachi).
import { test, before, after, describe, mock } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { M, id } from "./reportFixtures.js";
import { addDays, addMonthsToFirst, todayLocal } from "../src/utils/period.js";
import { listMonth } from "../src/services/dayCloseService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

/** A bare sale row: only the fields the month aggregate reads. */
async function saleRow(ctx, branch, createdAt = new Date(), amountPaid = 100) {
    await M("Sale").collection.insertOne({
        organizationId: ctx.org._id, branchId: branch._id, createdAt, updatedAt: createdAt,
        amountPaid, afterDayClose: false,
    });
}

/** A close stored straight on the collection; status undefined = an old close. */
async function closeRow(ctx, branch, date, { status, difference = 0, decisionNote } = {}) {
    const doc = {
        organizationId: ctx.org._id, branchId: branch._id, date,
        expectedCash: 100, countedCash: 100 + difference, difference, breakdown: {}, expensesIncluded: true,
        note: null, closedBy: ctx.admin._id, closedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
        ...(status ? { status } : {}),
        ...(decisionNote ? { decisionNote } : {}),
    };
    const { insertedId } = await M("DayClose").collection.insertOne(doc);
    return String(insertedId);
}

async function getMonth(who, month, branchId = null) {
    const q = branchId ? `branchId=${id(branchId)}&month=${month}` : `month=${month}`;
    const res = await who.api.get(`/day-close?${q}`);
    assert.equal(res.status, 200, res.body.message);
    assert.equal(res.body.message, "Day closes fetched");
    return res.body.data;
}

describe("day close todayStatus", () => {
    test("one row per branch: open with and without sales, pending, approved, rejected, old close", async () => {
        const ctx = await seedOrg(); // "Main Branch"
        const today = todayLocal();
        const month = today.slice(0, 7);
        const pending = await addBranch(ctx, "Pending Branch");
        const approved = await addBranch(ctx, "Approved Branch");
        const rejected = await addBranch(ctx, "Rejected Branch");
        const old = await addBranch(ctx, "Old Branch");
        const quiet = await addBranch(ctx, "Quiet Branch");
        const shutNothing = await addBranch(ctx, "Shut Branch");
        const shutSales = await addBranch(ctx, "Closed Down With Sales");
        const shutClose = await addBranch(ctx, "Closed Down With Close");
        await M("Branch").updateMany({ _id: { $in: [shutNothing._id, shutSales._id, shutClose._id] } }, { $set: { isActive: false } });

        await saleRow(ctx, ctx.branch);
        await saleRow(ctx, ctx.branch);
        await saleRow(ctx, pending);
        await saleRow(ctx, shutSales);
        const pendingId = await closeRow(ctx, pending, today, { status: "pending", difference: -20 });
        const approvedId = await closeRow(ctx, approved, today, { status: "approved", difference: 5 });
        const rejectedId = await closeRow(ctx, rejected, today, { status: "rejected", difference: -600, decisionNote: "Count again" });
        const oldId = await closeRow(ctx, old, today, { difference: 0 });
        const shutCloseId = await closeRow(ctx, shutClose, today, { status: "approved" });
        // A close on another day is not today's.
        await closeRow(ctx, quiet, addDays(today, -1), { status: "approved" });

        const data = await getMonth(ctx, month);
        assert.equal(data.today, today);
        assert.deepEqual(data.todayStatus, [
            { branchId: id(approved), branchName: "Approved Branch", saleCount: 0, status: "approved", closeId: approvedId, difference: 5, rejectReason: null },
            { branchId: id(shutClose), branchName: "Closed Down With Close", saleCount: 0, status: "approved", closeId: shutCloseId, difference: 0, rejectReason: null },
            { branchId: id(shutSales), branchName: "Closed Down With Sales", saleCount: 1, status: "open", closeId: null, difference: null, rejectReason: null },
            { branchId: id(ctx.branch), branchName: "Main Branch", saleCount: 2, status: "open", closeId: null, difference: null, rejectReason: null },
            { branchId: id(old), branchName: "Old Branch", saleCount: 0, status: "approved", closeId: oldId, difference: 0, rejectReason: null },
            { branchId: id(pending), branchName: "Pending Branch", saleCount: 1, status: "pending", closeId: pendingId, difference: -20, rejectReason: null },
            { branchId: id(quiet), branchName: "Quiet Branch", saleCount: 0, status: "open", closeId: null, difference: null, rejectReason: null },
            { branchId: id(rejected), branchName: "Rejected Branch", saleCount: 0, status: "rejected", closeId: rejectedId, difference: -600, rejectReason: "Count again" },
        ]);
        assert.ok(!data.todayStatus.some((r) => r.branchId === id(shutNothing)), "inactive branch with nothing today is left out");

        // One branch asked for: only that branch.
        const one = await getMonth(ctx, month, pending);
        assert.deepEqual(one.todayStatus.map((r) => r.branchId), [id(pending)]);
    });

    test("a manager and a cashier see only their own branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Another Branch");
        await saleRow(ctx, ctx.branch);
        await saleRow(ctx, b2);
        const month = todayLocal().slice(0, 7);
        for (const role of ["manager", "cashier"]) {
            const who = await staffUser(ctx, role, ctx.branch._id);
            const data = await getMonth(who, month);
            assert.deepEqual(data.todayStatus.map((r) => [r.branchId, r.saleCount, r.status]), [[id(ctx.branch), 1, "open"]]);
            const other = await who.api.get(`/day-close?branchId=${id(b2)}&month=${month}`);
            assert.equal(other.status, 403);
        }
        const owner = await getMonth(ctx, month);
        assert.equal(owner.todayStatus.length, 2);
    });

    test("a past or future month → []", async () => {
        const ctx = await seedOrg();
        const today = todayLocal();
        await saleRow(ctx, ctx.branch);
        const thisFirst = `${today.slice(0, 7)}-01`;
        const past = addMonthsToFirst(thisFirst, -1).slice(0, 7);
        const future = addMonthsToFirst(thisFirst, 1).slice(0, 7);
        assert.deepEqual((await getMonth(ctx, past)).todayStatus, []);
        assert.deepEqual((await getMonth(ctx, future)).todayStatus, []);
        assert.equal((await getMonth(ctx, today.slice(0, 7))).todayStatus.length, 1);
    });

    test("unclosedDays still leaves out today", async () => {
        const ctx = await seedOrg();
        const today = todayLocal();
        await saleRow(ctx, ctx.branch);
        const data = await getMonth(ctx, today.slice(0, 7));
        assert.ok(!data.unclosedDays.some((u) => u.date === today));
        assert.deepEqual(data.todayStatus.map((r) => [r.status, r.saleCount]), [["open", 1]]);
    });
});

describe("day close todayStatus with a fixed clock", () => {
    test("works on the 1st of the month (no past days yet)", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Another Branch");
        // 10:00 Karachi on 1 Nov 2026 = 05:00 UTC
        await saleRow(ctx, ctx.branch, new Date("2026-11-01T04:00:00.000Z"));
        const closeId = await closeRow(ctx, b2, "2026-11-01", { status: "pending", difference: 0 });
        mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-01T05:00:00.000Z") });
        let data;
        try {
            data = await listMonth({ organizationId: ctx.org._id, month: "2026-11" });
        } finally {
            mock.timers.reset();
        }
        assert.equal(data.today, "2026-11-01");
        assert.deepEqual(data.unclosedDays, []);
        assert.deepEqual(data.todayStatus, [
            { branchId: id(b2), branchName: "Another Branch", saleCount: 0, status: "pending", closeId, difference: 0, rejectReason: null },
            { branchId: id(ctx.branch), branchName: "Main Branch", saleCount: 1, status: "open", closeId: null, difference: null, rejectReason: null },
        ]);
    });

    test("Karachi day: yesterday's late-night sales are not today's; they stay in unclosedDays", async () => {
        const ctx = await seedOrg();
        // 23:30 Karachi on 10 Nov = 18:30 UTC; 00:10 Karachi on 11 Nov = 19:10 UTC (still 10 Nov in UTC).
        await saleRow(ctx, ctx.branch, new Date("2026-11-10T18:30:00.000Z"));
        await saleRow(ctx, ctx.branch, new Date("2026-11-10T19:10:00.000Z"));
        // Now: 00:30 Karachi on 11 Nov.
        mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-10T19:30:00.000Z") });
        let data;
        try {
            data = await listMonth({ organizationId: ctx.org._id, branchId: ctx.branch._id, month: "2026-11" });
        } finally {
            mock.timers.reset();
        }
        assert.equal(data.today, "2026-11-11");
        assert.deepEqual(data.todayStatus.map((r) => [r.branchId, r.saleCount, r.status]), [[id(ctx.branch), 1, "open"]]);
        assert.deepEqual(data.unclosedDays.map((u) => [u.date, u.saleCount]), [["2026-11-10", 1]]);
    });
});
