// Day close Phase 1, Step B (backend): opening cash suggestion, cash left in
// the drawer / handed over, note count, and the reason rule for big differences.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch } from "./helpers.js";
import { M, id, saleAt, line, cash } from "./reportFixtures.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import { DIFF_REASON_THRESHOLD } from "../src/services/dayCloseService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const expected = async (ctx, branchId, date) => {
    const res = await ctx.api.get(`/day-close/expected?branchId=${id(branchId)}${date ? `&date=${date}` : ""}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};
const close = (ctx, body) => ctx.api.post("/day-close", { branchId: id(ctx.branch), ...body });

/** An old close (saved before Step B): no opening / left / handover fields. */
const insertOldClose = (ctx, date, branchId = ctx.branch._id) => M("DayClose").collection.insertOne({
    organizationId: ctx.org._id, branchId, date,
    expectedCash: 100, countedCash: 100, difference: 0,
    breakdown: { cashSales: 100, cashRefunds: 0, customerPaymentsCash: 0, expensesPaidCash: null },
    expensesIncluded: false, note: null, closedBy: ctx.admin._id, closedAt: new Date(),
    createdAt: new Date(), updatedAt: new Date(),
});

describe("day close: opening cash suggestion", () => {
    test("first close of a branch: no suggestion; threshold returned; expectedCash stays the net", async () => {
        const ctx = await seedOrg();
        const d = await expected(ctx, ctx.branch);
        assert.equal(d.openingSuggested, null);
        assert.equal(d.openingFrom, null);
        assert.equal(d.reasonRequiredAbove, 500);
        assert.equal(DIFF_REASON_THRESHOLD, 500);
        assert.equal(d.expectedCash, 0);
    });

    test("suggestion = leftInDrawer of the latest earlier close, skipping gap days and other branches", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second Branch");
        const today = todayLocal();
        const d5 = addDays(today, -5);
        const d3 = addDays(today, -3);

        const r5 = await close(ctx, { date: d5, countedCash: 900, openingCash: 0, leftInDrawer: 400, note: "first" });
        assert.equal(r5.status, 201, r5.body.message);
        const r3 = await close(ctx, { date: d3, countedCash: 1500, openingCash: 400, leftInDrawer: 1200, note: "x" });
        assert.equal(r3.status, 201, r3.body.message);
        assert.equal(r3.body.data.openingFrom, d5);
        // Another branch closed yesterday: not this branch's drawer.
        const rb = await ctx.api.post("/day-close", { branchId: id(b2), date: addDays(today, -1), countedCash: 50, openingCash: 0, leftInDrawer: 50 });
        assert.equal(rb.status, 201, rb.body.message);

        const d = await expected(ctx, ctx.branch); // today; -2 and -1 are gap days
        assert.equal(d.openingSuggested, 1200);
        assert.equal(d.openingFrom, d3);
        assert.equal(d.expectedCash, 0, "expectedCash is the day's net, without opening cash");

        // Asking for d3 itself looks before d3.
        const at3 = await expected(ctx, ctx.branch, d3);
        assert.equal(at3.openingSuggested, 400);
        assert.equal(at3.openingFrom, d5);

        const other = await expected(ctx, b2);
        assert.equal(other.openingSuggested, 50);
    });

    test("an old previous close (no leftInDrawer) gives null, with its date", async () => {
        const ctx = await seedOrg();
        const yesterday = addDays(todayLocal(), -1);
        await insertOldClose(ctx, yesterday);
        const d = await expected(ctx, ctx.branch);
        assert.equal(d.openingSuggested, null);
        assert.equal(d.openingFrom, yesterday);
    });

    test("a previous close saved without leftInDrawer (old app) gives null", async () => {
        const ctx = await seedOrg();
        const yesterday = addDays(todayLocal(), -1);
        assert.equal((await close(ctx, { date: yesterday, countedCash: 0 })).status, 201);
        const d = await expected(ctx, ctx.branch);
        assert.equal(d.openingSuggested, null);
        assert.equal(d.openingFrom, yesterday);
    });
});

describe("day close: close with opening cash, left in drawer, note count", () => {
    test("expected = opening + net; difference against that; handedOver = counted − left; all saved and listed", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
        await stockIn(ctx, A._id, 10, 100);
        await saleAt(ctx, cash(ctx.branch, [line(A._id, 4, 250)])); // net 1000
        const today = todayLocal();
        const yesterday = addDays(today, -1);
        assert.equal((await close(ctx, { date: yesterday, countedCash: 2000, openingCash: 0, leftInDrawer: 1500, note: "start" })).status, 201);

        const denominations = { counts: { 1000: 2, 500: 1, 100: 4, 50: 1, 10: 3 }, coins: 20 }; // the server saves the count as given (it does not check it against countedCash)
        const res = await close(ctx, { countedCash: 2480, openingCash: 1500, leftInDrawer: 1000, denominations, note: "Short 20" });
        assert.equal(res.status, 201, res.body.message);
        const c = res.body.data;
        assert.equal(c.openingCash, 1500);
        assert.equal(c.openingFrom, yesterday);
        assert.equal(c.expectedCash, 2500);
        assert.equal(c.countedCash, 2480);
        assert.equal(c.difference, -20);
        assert.equal(c.leftInDrawer, 1000);
        assert.equal(c.handedOver, 1480);
        assert.deepEqual(c.denominations, denominations);
        assert.equal(c.breakdown.cashSales, 1000);

        const saved = await M("DayClose").findOne({ organizationId: ctx.org._id, date: today }).lean();
        assert.equal(saved.openingCash, 1500);
        assert.equal(saved.openingFrom, yesterday);
        assert.equal(saved.expectedCash, 2500);
        assert.equal(saved.difference, -20);
        assert.equal(saved.leftInDrawer, 1000);
        assert.equal(saved.handedOver, 1480);
        assert.deepEqual(saved.denominations, denominations);

        const list = await ctx.api.get(`/day-close?branchId=${id(ctx.branch)}&month=${today.slice(0, 7)}`);
        assert.equal(list.status, 200);
        const listed = list.body.data.closes.find((x) => x.date === today);
        assert.equal(listed.handedOver, 1480);
        assert.equal(listed.openingCash, 1500);
        assert.deepEqual(listed.denominations, denominations);

        // Next day suggestion comes from today's leftInDrawer.
        const next = await M("DayClose").findOne({ organizationId: ctx.org._id, date: { $lt: addDays(today, 1) } }).sort({ date: -1 }).lean();
        assert.equal(next.leftInDrawer, 1000);
    });

    test("left in drawer = counted (hand over 0) and = 0 (hand over all) are OK", async () => {
        const ctx = await seedOrg();
        const today = todayLocal();
        const a = await close(ctx, { date: addDays(today, -1), countedCash: 300, openingCash: 300, leftInDrawer: 300 });
        assert.equal(a.status, 201, a.body.message);
        assert.equal(a.body.data.handedOver, 0);
        const b = await close(ctx, { countedCash: 300, openingCash: 300, leftInDrawer: 0 });
        assert.equal(b.status, 201, b.body.message);
        assert.equal(b.body.data.handedOver, 300);
    });

    test("left in drawer above counted → 400 BUSINESS_RULE errors.leftInDrawer; nothing saved", async () => {
        const ctx = await seedOrg();
        const res = await close(ctx, { countedCash: 100, openingCash: 100, leftInDrawer: 100.5 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.equal(res.body.message, "Cash left in the drawer must be between 0 and the counted cash (Rs 100)");
        assert.equal(res.body.errors.leftInDrawer, res.body.message);
        assert.equal(await M("DayClose").countDocuments({ organizationId: ctx.org._id }), 0);

        const neg = await close(ctx, { countedCash: 100, leftInDrawer: -1 });
        assert.equal(neg.status, 400);
        assert.equal(neg.body.code, "VALIDATION_ERROR");
        assert.ok(neg.body.errors.leftInDrawer);
    });

    test("old-style body (no opening, no left) still closes, using the suggested opening", async () => {
        const ctx = await seedOrg();
        const today = todayLocal();
        assert.equal((await close(ctx, { date: addDays(today, -2), countedCash: 800, openingCash: 0, leftInDrawer: 700, note: "ok" })).status, 201);

        const res = await close(ctx, { countedCash: 700 });
        assert.equal(res.status, 201, res.body.message);
        const c = res.body.data;
        assert.equal(c.openingCash, 700);
        assert.equal(c.openingFrom, addDays(today, -2));
        assert.equal(c.expectedCash, 700);
        assert.equal(c.difference, 0);
        assert.equal(c.leftInDrawer, null);
        assert.equal(c.handedOver, null);
        assert.equal(c.denominations, undefined);
        const saved = await M("DayClose").findOne({ organizationId: ctx.org._id, date: today }).lean();
        assert.equal(saved.leftInDrawer, null);
        assert.equal(saved.handedOver, null);
        assert.equal("denominations" in saved, false);
    });

    test("old-style body with no suggestion uses opening 0 (as before Step B)", async () => {
        const ctx = await seedOrg();
        await insertOldClose(ctx, addDays(todayLocal(), -1));
        const res = await close(ctx, { countedCash: 40 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.openingCash, 0);
        assert.equal(res.body.data.expectedCash, 0);
        assert.equal(res.body.data.difference, 40);
    });

    test("typed opening cash overrides the suggestion", async () => {
        const ctx = await seedOrg();
        assert.equal((await close(ctx, { date: addDays(todayLocal(), -1), countedCash: 500, openingCash: 0, leftInDrawer: 500 })).status, 201);
        const res = await close(ctx, { countedCash: 450, openingCash: 450 });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.openingCash, 450);
        assert.equal(res.body.data.expectedCash, 450);
        assert.equal(res.body.data.difference, 0);
    });
});

describe("day close: reason required above Rs 500", () => {
    const MSG = "Please write a reason: the cash is more than Rs 500 off";

    test("|difference| = 500 without a note is OK (short and extra)", async () => {
        const ctx = await seedOrg();
        const extra = await close(ctx, { date: addDays(todayLocal(), -1), countedCash: 500, openingCash: 0 });
        assert.equal(extra.status, 201, extra.body.message);
        assert.equal(extra.body.data.difference, 500);
        const short = await close(ctx, { countedCash: 0, openingCash: 500 });
        assert.equal(short.status, 201, short.body.message);
        assert.equal(short.body.data.difference, -500);
    });

    test("|difference| = 501 without a note (or blank note) → 400 errors.note; with a note OK", async () => {
        const ctx = await seedOrg();
        for (const note of [undefined, "", "   ", null]) {
            const res = await close(ctx, { countedCash: 0, openingCash: 501, ...(note !== undefined ? { note } : {}) });
            assert.equal(res.status, 400, `note=${JSON.stringify(note)}`);
            assert.equal(res.body.code, "BUSINESS_RULE");
            assert.equal(res.body.message, MSG);
            assert.deepEqual(res.body.errors, { note: MSG });
        }
        const over = await close(ctx, { countedCash: 500.5, openingCash: 0 });
        assert.equal(over.status, 400, "500.5 is above 500");
        assert.equal(await M("DayClose").countDocuments({ organizationId: ctx.org._id }), 0);

        const ok = await close(ctx, { countedCash: 0, openingCash: 501, note: "  Paid the electrician from the drawer  " });
        assert.equal(ok.status, 201, ok.body.message);
        assert.equal(ok.body.data.difference, -501);
        assert.equal(ok.body.data.note, "Paid the electrician from the drawer");
    });

    test("old-style body: difference against the suggested opening also needs a reason", async () => {
        const ctx = await seedOrg();
        assert.equal((await close(ctx, { date: addDays(todayLocal(), -1), countedCash: 2000, openingCash: 2000, leftInDrawer: 2000 })).status, 201);
        const res = await close(ctx, { countedCash: 0 });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body.errors, { note: MSG });
    });
});

describe("day close: denominations validation", () => {
    test("bad note keys, fractions, negatives, too big → 400 VALIDATION_ERROR", async () => {
        const ctx = await seedOrg();
        for (const denominations of [
            { counts: { 2000: 1 } },
            { counts: { 500: 1.5 } },
            { counts: { 100: -1 } },
            { counts: { 10: 100000 } },
            { counts: {}, coins: -1 },
            { counts: {}, extra: 1 },
        ]) {
            const res = await close(ctx, { countedCash: 0, openingCash: 0, denominations });
            assert.equal(res.status, 400, JSON.stringify(denominations));
            assert.equal(res.body.code, "VALIDATION_ERROR");
        }
        const neg = await close(ctx, { countedCash: 0, openingCash: -1 });
        assert.equal(neg.status, 400);
        assert.ok(neg.body.errors.openingCash);
        assert.equal(await M("DayClose").countDocuments({ organizationId: ctx.org._id }), 0);

        const ok = await close(ctx, { countedCash: 99999 * 10, openingCash: 99999 * 10, denominations: { counts: { 10: 99999 } } });
        assert.equal(ok.status, 201, ok.body.message);
        assert.deepEqual(ok.body.data.denominations, { counts: { 10: 99999 }, coins: 0 });
    });
});
