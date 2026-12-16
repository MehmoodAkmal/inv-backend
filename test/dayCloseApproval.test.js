// Day close Phase 1, Step C (backend): owner approval (pending / approved /
// sent back), re-close after a send-back, the pending list, late sales
// flagged "day_closed", and the stock_corrected review rule.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, line } from "./reportFixtures.js";
import { addDays, localDateString, todayLocal } from "../src/utils/period.js";
import { PENDING_MESSAGE } from "../src/services/dayCloseService.js";
import { STOCK_CORRECTED_NEEDS_SHORT } from "../src/services/saleService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const HOUR = 3600 * 1000;
let keyN = 0;
const key = () => ({ "Idempotency-Key": `dayclose-c-${Date.now()}-${++keyN}` });

const yesterday = () => addDays(todayLocal(), -1);
const monthOf = (date) => date.slice(0, 7);

async function closeAs(who, body) {
    const res = await who.api.post("/day-close", body);
    return res;
}
async function listMonth(ctx, branchId, month) {
    const res = await ctx.api.get(`/day-close?branchId=${id(branchId)}&month=${month}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
}

function cashSale(branchId, itemId, qty = 1, price = 150, extra = {}) {
    return { branchId: id(branchId), paymentType: "cash", items: [line(itemId, qty, price)], amountPaid: qty * price, ...extra };
}

describe("day close approval: status on close", () => {
    test("cashier close is pending; owner close is approved at once", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const c = await closeAs(cashier, { date: yesterday(), countedCash: 0 });
        assert.equal(c.status, 201, c.body.message);
        assert.equal(c.body.message, `Day ${yesterday()} closed`);
        assert.equal(c.body.data.status, "pending");
        assert.equal(c.body.data.decidedBy, null);
        assert.equal(c.body.data.decidedAt, null);
        assert.deepEqual(c.body.data.attempts, []);

        const o = await closeAs(ctx, { branchId: id(ctx.branch), date: todayLocal(), countedCash: 0 });
        assert.equal(o.status, 201, o.body.message);
        assert.equal(o.body.data.status, "approved");
        assert.equal(String(o.body.data.decidedBy), id(ctx.admin));
        assert.ok(o.body.data.decidedAt);

        const stored = await M("DayClose").findById(c.body.data.id).lean();
        assert.equal(stored.status, "pending");
    });

    test("closing a pending day again → 409 waiting message; an approved day → the old message", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const d = yesterday();
        assert.equal((await closeAs(manager, { date: d, countedCash: 0 })).status, 201);

        const again = await closeAs(manager, { date: d, countedCash: 0 });
        assert.equal(again.status, 409);
        assert.equal(again.body.message, PENDING_MESSAGE);
        assert.equal(PENDING_MESSAGE, "This day is waiting for the owner's OK");
        const owner = await closeAs(ctx, { branchId: id(ctx.branch), date: d, countedCash: 0 });
        assert.equal(owner.status, 409);
        assert.equal(owner.body.message, PENDING_MESSAGE);

        const t = todayLocal();
        assert.equal((await closeAs(ctx, { branchId: id(ctx.branch), date: t, countedCash: 0 })).status, 201);
        const dup = await closeAs(manager, { date: t, countedCash: 0 });
        assert.equal(dup.status, 409);
        assert.equal(dup.body.message, `${t} is already closed for this branch`);
    });

    test("an old close (no status) counts as approved", async () => {
        const ctx = await seedOrg();
        const d = yesterday();
        await M("DayClose").collection.insertOne({
            organizationId: ctx.org._id, branchId: ctx.branch._id, date: d,
            expectedCash: 0, countedCash: 0, difference: 0, breakdown: {}, expensesIncluded: false,
            note: null, closedBy: ctx.admin._id, closedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
        });
        const dup = await closeAs(ctx, { branchId: id(ctx.branch), date: d, countedCash: 0 });
        assert.equal(dup.status, 409);
        assert.equal(dup.body.message, `${d} is already closed for this branch`);
        const list = await listMonth(ctx, ctx.branch, monthOf(d));
        const c = list.closes.find((x) => x.date === d);
        assert.equal(c.status, "approved");
        assert.equal(c.decidedBy, null);
        assert.deepEqual(c.attempts, []);
        assert.ok(!list.unclosedDays.some((u) => u.date === d));
        const appr = await ctx.api.post(`/day-close/${c.id}/approve`, {});
        assert.equal(appr.status, 409);
        assert.equal(appr.body.message, "This day close was already approved");
    });
});

describe("day close approval: approve and send back", () => {
    test("only the owner decides (manager 403); a second decision → 409", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const c = await closeAs(cashier, { date: yesterday(), countedCash: 0 });
        const closeId = c.body.data.id;

        for (const who of [manager, cashier]) {
            assert.equal((await who.api.post(`/day-close/${closeId}/approve`, {})).status, 403);
            assert.equal((await who.api.post(`/day-close/${closeId}/reject`, { reason: "no" })).status, 403);
            assert.equal((await who.api.get("/day-close/pending")).status, 403);
        }

        const ok = await ctx.api.post(`/day-close/${closeId}/approve`, { note: "  Theek hai  " });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.message, `Day ${yesterday()} approved`);
        assert.equal(ok.body.data.status, "approved");
        assert.deepEqual(ok.body.data.decidedBy, { id: id(ctx.admin), name: "Owner Test" });
        assert.equal(ok.body.data.decisionNote, "Theek hai");
        assert.equal(ok.body.data.branchName, "Main Branch");

        const again = await ctx.api.post(`/day-close/${closeId}/approve`, {});
        assert.equal(again.status, 409);
        assert.equal(again.body.message, "This day close was already approved");
        const rej = await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "late" });
        assert.equal(rej.status, 409);
        assert.equal(rej.body.message, "This day close was already approved");
    });

    test("send back: reason required; figures kept; a second decision → 409", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const c = await closeAs(cashier, { date: yesterday(), countedCash: 40, note: "few coins" });
        const closeId = c.body.data.id;

        const noReason = await ctx.api.post(`/day-close/${closeId}/reject`, {});
        assert.equal(noReason.status, 400);
        assert.equal(noReason.body.code, "VALIDATION_ERROR");
        assert.equal(noReason.body.errors.reason, "Please write why the day is sent back");
        const blank = await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "   " });
        assert.equal(blank.status, 400);
        const long = await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "x".repeat(501) });
        assert.equal(long.status, 400);
        assert.ok(long.body.errors.reason);

        const res = await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "Count again please" });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.message, `Day ${yesterday()} sent back`);
        assert.equal(res.body.data.status, "rejected");
        assert.equal(res.body.data.decisionNote, "Count again please");
        assert.equal(res.body.data.countedCash, 40, "figures stay on the sent-back close");
        assert.equal(res.body.data.note, "few coins");
        assert.deepEqual(res.body.data.attempts, []);

        const twice = await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "again" });
        assert.equal(twice.status, 409);
        assert.equal(twice.body.message, "This day close was already sent back");
        const appr = await ctx.api.post(`/day-close/${closeId}/approve`, {});
        assert.equal(appr.status, 409);
    });

    test("bad id → 404; a close of another organization → 404", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const cashier = await staffUser(other, "cashier", other.branch._id);
        const c = await closeAs(cashier, { date: yesterday(), countedCash: 0 });

        const bad = await ctx.api.post("/day-close/not-an-id/approve", {});
        assert.equal(bad.status, 404);
        assert.equal(bad.body.message, "Day close not found");
        const foreign = await ctx.api.post(`/day-close/${c.body.data.id}/approve`, {});
        assert.equal(foreign.status, 404);
        const foreignRej = await ctx.api.post(`/day-close/${c.body.data.id}/reject`, { reason: "x" });
        assert.equal(foreignRej.status, 404);
        assert.equal((await M("DayClose").findById(c.body.data.id).lean()).status, "pending");
    });

    test("sent-back day: listed as unclosed (rejected), re-closed with the old attempt kept", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const d = yesterday();
        const first = await closeAs(cashier, { date: d, countedCash: 30, leftInDrawer: 10 });
        const closeId = first.body.data.id;
        await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "Count again" });

        let list = await listMonth(ctx, ctx.branch, monthOf(d));
        const u = list.unclosedDays.find((x) => x.date === d);
        assert.ok(u, "sent-back day is in unclosedDays even without sales");
        assert.equal(u.rejected, true);
        assert.equal(u.rejectReason, "Count again");
        assert.equal(u.saleCount, 0);
        assert.equal(list.closes.find((x) => x.date === d).status, "rejected");

        // The sent-back close does not seed the next day's opening cash.
        const exp = await ctx.api.get(`/day-close/expected?branchId=${id(ctx.branch)}`);
        assert.equal(exp.body.data.openingSuggested, null);

        const again = await closeAs(cashier, { date: d, countedCash: 0 });
        assert.equal(again.status, 201, again.body.message);
        assert.equal(again.body.data.id, closeId, "same document");
        assert.equal(again.body.data.status, "pending");
        assert.equal(again.body.data.countedCash, 0);
        assert.equal(again.body.data.leftInDrawer, null);
        assert.equal(again.body.data.decisionNote, null);
        assert.equal(again.body.data.decidedBy, null);
        assert.equal(again.body.data.attempts.length, 1);
        const a = again.body.data.attempts[0];
        assert.equal(a.countedCash, 30);
        assert.equal(a.leftInDrawer, 10);
        assert.equal(a.status, "rejected");
        assert.equal(a.decisionNote, "Count again");
        assert.equal(a.decidedBy, id(ctx.admin), "users are ids in the close response");
        assert.equal(a.closedBy, id(cashier.user));

        const whilePending = await closeAs(cashier, { date: d, countedCash: 0 });
        assert.equal(whilePending.status, 409);
        assert.equal(whilePending.body.message, PENDING_MESSAGE);

        list = await listMonth(ctx, ctx.branch, monthOf(d));
        assert.ok(!list.unclosedDays.some((x) => x.date === d), "pending close closes the day");
        const listed = list.closes.find((x) => x.date === d).attempts[0];
        assert.deepEqual(listed.decidedBy, { id: id(ctx.admin), name: "Owner Test" }, "names in the list");
        assert.equal(listed.closedBy.id, id(cashier.user));

        // Second send-back, then the owner closes it: approved at once, two attempts.
        await ctx.api.post(`/day-close/${closeId}/reject`, { reason: "Still wrong" });
        const byOwner = await closeAs(ctx, { branchId: id(ctx.branch), date: d, countedCash: 0 });
        assert.equal(byOwner.status, 201, byOwner.body.message);
        assert.equal(byOwner.body.data.status, "approved");
        assert.equal(byOwner.body.data.decidedBy, id(ctx.admin));
        assert.deepEqual(byOwner.body.data.attempts.map((x) => x.decisionNote), ["Count again", "Still wrong"]);
        assert.equal(await M("DayClose").countDocuments({ organizationId: ctx.org._id }), 1);
    });

    test("updates and deletes outside the workflow are still blocked", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const c = await closeAs(cashier, { date: yesterday(), countedCash: 0 });
        const DayClose = M("DayClose");
        const _id = c.body.data.id;
        await assert.rejects(DayClose.updateOne({ _id }, { $set: { status: "approved" } }), /immutable/);
        await assert.rejects(DayClose.updateOne({ _id }, { $set: { attempts: [] } }, { dayCloseWorkflow: true }), /immutable/);
        await assert.rejects(DayClose.updateMany({ _id }, { $set: { status: "approved" } }, { dayCloseWorkflow: true }), /immutable/);
        await assert.rejects(DayClose.deleteOne({ _id }), /immutable/);
        assert.equal((await DayClose.findById(_id).lean()).status, "pending");
    });
});

describe("day close approval: pending list", () => {
    test("owner sees pending closes of all branches, oldest first, with branch names", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second Branch");
        const c1 = await staffUser(ctx, "cashier", ctx.branch._id);
        const c2 = await staffUser(ctx, "cashier", b2._id);
        const d2 = addDays(todayLocal(), -2);
        await closeAs(c1, { date: yesterday(), countedCash: 0 });
        await closeAs(c2, { date: d2, countedCash: 0 });
        const approved = await closeAs(c1, { date: d2, countedCash: 0 });
        await ctx.api.post(`/day-close/${approved.body.data.id}/approve`, {});
        await closeAs(ctx, { branchId: id(ctx.branch), date: todayLocal(), countedCash: 0 }); // owner: approved

        const res = await ctx.api.get("/day-close/pending");
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.message, "Pending day closes fetched");
        assert.equal(res.body.data.total, 2);
        assert.deepEqual(res.body.data.closes.map((c) => [c.date, c.branchName]), [[d2, "Second Branch"], [yesterday(), "Main Branch"]]);
        assert.ok(res.body.data.closes.every((c) => c.status === "pending"));
        assert.equal(res.body.data.closes[0].closedBy.id, id(c2.user));
    });
});

describe("day close approval: late sales", () => {
    test("online sale after today's close is flagged day_closed and shown as lateSales", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);

        const before = await ctx.api.post("/sales", cashSale(ctx.branch, A._id));
        assert.equal(before.status, 201, before.body.message);
        assert.equal(before.body.data.needsReview, false);
        assert.equal(before.body.data.afterDayClose, undefined);

        const c = await closeAs(ctx, { branchId: id(ctx.branch), countedCash: 150 });
        assert.equal(c.status, 201, c.body.message);

        const late = await ctx.api.post("/sales", cashSale(ctx.branch, A._id, 2));
        assert.equal(late.status, 201, late.body.message);
        assert.equal(late.body.data.afterDayClose, true);
        assert.equal(late.body.data.needsReview, true);
        assert.equal(late.body.data.reviewStatus, "pending");
        assert.deepEqual(late.body.data.reviewReasons, ["day_closed"]);

        // Another branch's close does not flag this branch's sales.
        const b2 = await addBranch(ctx, "Second Branch");
        await stockIn(ctx, A._id, 5, 100, b2._id);
        const other = await ctx.api.post("/sales", cashSale(b2, A._id));
        assert.equal(other.status, 201, other.body.message);
        assert.equal(other.body.data.needsReview, false);

        const list = await listMonth(ctx, ctx.branch, monthOf(todayLocal()));
        const today = list.closes.find((x) => x.date === todayLocal());
        assert.deepEqual(today.lateSales, { count: 1, cash: 300, notInDrawer: 0 });
    });

    test("offline sale into a pending or approved day is flagged; into a sent-back day it is not", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 20, 100);
        const offline = (soldAt) => ctx.api.post("/sales", cashSale(ctx.branch, A._id, 1, 150, { offline: true, soldAt: soldAt.toISOString() }), key());

        const at2 = new Date(Date.now() - 2 * 24 * HOUR);
        const at3 = new Date(Date.now() - 3 * 24 * HOUR);
        const at4 = new Date(Date.now() - 4 * 24 * HOUR);
        const d2 = localDateString(at2);
        const d3 = localDateString(at3);
        const d4 = localDateString(at4);

        await closeAs(cashier, { date: d2, countedCash: 0 }); // pending
        await closeAs(ctx, { branchId: id(ctx.branch), date: d3, countedCash: 0 }); // approved
        const r = await closeAs(cashier, { date: d4, countedCash: 0 });
        await ctx.api.post(`/day-close/${r.body.data.id}/reject`, { reason: "recount" }); // sent back

        const s2 = await offline(at2);
        assert.equal(s2.status, 201, s2.body.message);
        assert.equal(s2.body.data.afterDayClose, true);
        assert.deepEqual(s2.body.data.reviewReasons, ["day_closed"]);
        const s3 = await offline(at3);
        assert.equal(s3.body.data.afterDayClose, true);
        assert.equal(s3.body.data.needsReview, true);
        const s4 = await offline(at4);
        assert.equal(s4.status, 201, s4.body.message);
        assert.equal(s4.body.data.needsReview, false);
        assert.equal(s4.body.data.afterDayClose, undefined);
    });

    test("day_closed merges with short_stock", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 1, 100);
        await closeAs(ctx, { branchId: id(ctx.branch), countedCash: 0 });
        const res = await ctx.api.post("/sales", cashSale(ctx.branch, A._id, 3, 150, { offline: true }), key());
        assert.equal(res.status, 201, res.body.message);
        assert.deepEqual(res.body.data.reviewReasons, ["short_stock", "day_closed"]);
        assert.equal(res.body.data.afterDayClose, true);
    });

    test("offline sale inside a closed month is checked against the day it is recorded on", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const soldAt = new Date(Date.now() - 2 * 24 * HOUR);
        const soldDay = localDateString(soldAt);
        const monthKey = soldDay.slice(0, 7);
        await M("MonthClose").create({
            organizationId: ctx.org._id, year: +monthKey.slice(0, 4), month: +monthKey.slice(5, 7),
            monthKey, branchId: null, figures: { totals: {} }, closedBy: ctx.admin._id,
        });
        // The day it really happened is closed, but the sale is recorded today.
        await closeAs(ctx, { branchId: id(ctx.branch), date: soldDay, countedCash: 0 });
        const body = () => cashSale(ctx.branch, A._id, 1, 150, { offline: true, soldAt: soldAt.toISOString() });

        const s1 = await ctx.api.post("/sales", body(), key());
        assert.equal(s1.status, 201, s1.body.message);
        assert.ok(s1.body.data.soldAtOriginal, "shifted to sync time");
        assert.equal(s1.body.data.needsReview, false);

        await closeAs(ctx, { branchId: id(ctx.branch), countedCash: 150, note: "late one" });
        const s2 = await ctx.api.post("/sales", body(), key());
        assert.equal(s2.status, 201, s2.body.message);
        assert.equal(s2.body.data.afterDayClose, true);
        assert.deepEqual(s2.body.data.reviewReasons, ["day_closed"]);
    });
});

describe("sale review: stock_corrected needs short_stock", () => {
    test("a day_closed-only sale can't be stock_corrected, but can be accepted", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        await closeAs(ctx, { branchId: id(ctx.branch), countedCash: 0 });
        const sale = (await ctx.api.post("/sales", cashSale(ctx.branch, A._id))).body.data;

        const res = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "stock_corrected" });
        assert.equal(res.status, 400);
        assert.equal(res.body.message, STOCK_CORRECTED_NEEDS_SHORT);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.equal(res.body.errors.resolution, STOCK_CORRECTED_NEEDS_SHORT);
        assert.equal((await M("Sale").findById(sale._id).lean()).reviewStatus, "pending");

        const ok = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "accepted" });
        assert.equal(ok.status, 200, ok.body.message);
        const twice = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "stock_corrected" });
        assert.equal(twice.status, 409);
        assert.equal(twice.body.message, "This sale was already reviewed (accepted)");
    });

    test("a short sale flagged before reviewReasons existed can still be stock_corrected", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 1, 100);
        const sale = (await ctx.api.post("/sales", cashSale(ctx.branch, A._id, 2, 150, { offline: true }), key())).body.data;
        await M("Sale").collection.updateOne({ _id: M("Sale").castObject({ _id: sale._id })._id }, { $unset: { reviewReasons: "" } });

        const res = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "stock_corrected" });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.reviewStatus, "stock_corrected");
    });
});
