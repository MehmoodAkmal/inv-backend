// General ledger 2c: day close (#16). The close and its posting are one
// transaction; the true-up is counted - ledger drawer (not the stored
// difference); the handover goes to "Cash with owner" or the owner's choice;
// closes post in closedAt order through the sweep.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { id } from "./reportFixtures.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { ledgerState } from "./ledgerInvariant.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import DayClose from "../src/Schemas/dayClose.js";
import Account from "../src/Schemas/account.js";
import { postApprovedCloses } from "../src/services/ledger/dayCloseHooks.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const DAY = 24 * 3600 * 1000;
const yesterday = () => addDays(todayLocal(), -1);
const must = (res, status = 201) => { assert.equal(res.status, status, res.body?.message); return res.body.data; };

/** Start the ledger `daysAgo` days ago with `cash` in branch B's drawer (capital balances it). */
async function started(ctx, { cash = 18400, daysAgo = 3 } = {}) {
    const openingLines = cash > 0 ? [
        { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: cash, credit: 0 },
        { account: "opening_balance_equity", branchId: null, debit: 0, credit: cash },
    ] : null;
    return startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, openingLines,
        now: new Date(Date.now() - daysAgo * DAY),
    });
}

/** The lines of an entry as { account (systemKey or id), branch ("head" or id), dr, cr } sorted. */
async function linesOf(postingKey, ctx) {
    const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey }).lean();
    if (!entry) return null;
    const accounts = await Account.find({ organizationId: ctx.org._id }).select("systemKey name").lean();
    const name = new Map(accounts.map((a) => [String(a._id), a.systemKey ?? a.name]));
    return entry.lines
        .map((l) => ({ account: name.get(String(l.accountId)), branch: l.branchId ? String(l.branchId) : "head", dr: l.debit, cr: l.credit }))
        .sort((a, b) => `${a.account}${a.branch}${a.dr}`.localeCompare(`${b.account}${b.branch}${b.dr}`));
}
const find = (lines, account, branch) => lines.find((l) => l.account === account && l.branch === String(branch));
const drawerKey = (b) => `drawer:${id(b)}`;
const drawerNet = async (ctx, b) => (await ledgerState(ctx.org._id)).net(drawerKey(b), b._id) / 100;

describe("day close posting: true-up and handover", () => {
    test("worked example 6e: drawer 18,400, counted 18,150, left 5,000 -> short 250, 13,150 to Cash with owner", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 18400 });
        const B1 = ctx.branch;

        const close = must(await ctx.api.post("/day-close", {
            branchId: id(B1), date: todayLocal(), countedCash: 18150, leftInDrawer: 5000, openingCash: 18400,
        }));
        assert.equal(close.status, "approved");
        assert.equal(close.handedOver, 13150);
        assert.equal(close.handedToAccountId, null);

        const lines = await linesOf(`dclose:${close.id}`, ctx);
        assert.deepEqual(find(lines, "cash_short_over", B1._id), { account: "cash_short_over", branch: id(B1), dr: 250, cr: 0 });
        const drawerLines = lines.filter((l) => l.account === drawerKey(B1));
        assert.equal(drawerLines.reduce((s, l) => s + l.cr, 0), 13400, "drawer credited 250 + 13,150");
        assert.deepEqual(find(lines, "cash_with_owner", "head"), { account: "cash_with_owner", branch: "head", dr: 13150, cr: 0 });
        // Head office account takes the branch/HO difference (13,150 each way).
        assert.deepEqual(find(lines, "ho_account", B1._id), { account: "ho_account", branch: id(B1), dr: 13150, cr: 0 });
        assert.deepEqual(find(lines, "ho_account", "head"), { account: "ho_account", branch: "head", dr: 0, cr: 13150 });
        // The drawer is what was left in it.
        assert.equal(await drawerNet(ctx, B1), 5000);
    });

    test("the true-up is counted - ledger drawer, NOT the stored difference; a surplus is Dr drawer / Cr Cash short-over", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 18400 });
        // The owner types a different opening cash (18,000): the stored difference is +150 but the ledger drawer is 18,400.
        const close = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: todayLocal(), countedCash: 18150, openingCash: 18000,
        }));
        assert.equal(close.difference, 150);
        const lines = await linesOf(`dclose:${close.id}`, ctx);
        assert.equal(find(lines, "cash_short_over", ctx.branch._id).dr, 250, "short by 250 against the books");
        assert.equal(await drawerNet(ctx, ctx.branch), 18150, "no handover without leftInDrawer: drawer = counted");

        // Positive true-up (counted above the books) on another org.
        const c2 = await seedOrg();
        await started(c2, { cash: 1000 });
        const close2 = must(await c2.api.post("/day-close", { branchId: id(c2.branch), date: todayLocal(), countedCash: 1100, openingCash: 1000 }));
        const l2 = await linesOf(`dclose:${close2.id}`, c2);
        assert.equal(find(l2, "cash_short_over", c2.branch._id).cr, 100);
        assert.equal(find(l2, drawerKey(c2.branch), c2.branch._id).dr, 100);
    });

    test("an exact count with nothing handed over posts no entry", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 500 });
        const close = must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 500, openingCash: 500 }));
        assert.equal(await JournalEntry.countDocuments({ postingKey: `dclose:${close.id}` }), 0);
    });

    test("owner picks where the cash went: Head office bank, or a branch wallet (own partition); Cash with owner means nothing stored", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 10000 });
        const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
        const jazz = must(await ctx.api.post("/money-accounts", { name: "Jazz", moneyKind: "jazzcash", branchId: id(ctx.branch), last4: "2222" }));

        const d1 = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: yesterday(), countedCash: 10000, leftInDrawer: 4000, openingCash: 10000, handedToAccountId: id(hbl),
        }));
        assert.equal(d1.handedToAccountId, id(hbl));
        const l1 = await linesOf(`dclose:${d1.id}`, ctx);
        assert.deepEqual(find(l1, "HBL", "head"), { account: "HBL", branch: "head", dr: 6000, cr: 0 });

        const d2 = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: todayLocal(), countedCash: 4000, leftInDrawer: 1000, openingCash: 4000, handedToAccountId: id(jazz),
        }));
        const l2 = await linesOf(`dclose:${d2.id}`, ctx);
        assert.deepEqual(find(l2, "Jazz", ctx.branch._id), { account: "Jazz", branch: id(ctx.branch), dr: 3000, cr: 0 });
        assert.equal(l2.filter((l) => l.account === "ho_account").length, 0, "same branch: no Head office account line");

        // Cash with owner chosen explicitly is the default: stored as nothing.
        const cwo = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cash_with_owner" }).lean();
        const ctx2 = await seedOrg();
        await started(ctx2, { cash: 100 });
        const cwo2 = (await ctx2.api.get(`/money-accounts?branchId=${id(ctx2.branch)}&purpose=handover`)).body.data
            .find((a) => a.name === "Cash with owner");
        assert.ok(cwo2 && cwo);
        const d3 = must(await ctx2.api.post("/day-close", {
            branchId: id(ctx2.branch), date: todayLocal(), countedCash: 100, leftInDrawer: 0, openingCash: 100, handedToAccountId: cwo2._id,
        }));
        assert.equal(d3.handedToAccountId, null);
        assert.equal((await DayClose.findById(d3.id).lean()).handedToAccountId, undefined);
    });

    test("handedToAccountId is validated: inactive, another branch's account, a drawer, unknown -> 400 on errors.handedToAccountId", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx, "Gulshan");
        await started(ctx, { cash: 5000 });
        const inactive = must(await ctx.api.post("/money-accounts", { name: "Old", moneyKind: "bank", branchId: null }));
        must(await ctx.api.delete(`/money-accounts/${inactive._id}`, {}), 200);
        const other = must(await ctx.api.post("/money-accounts", { name: "B2 wallet", moneyKind: "jazzcash", branchId: id(B2) }));
        const drawers = (await ctx.api.get("/money-accounts/all")).body.data.filter((a) => a.isDrawer);
        const ownDrawer = drawers.find((a) => a.branchId === id(ctx.branch));

        for (const bad of [id(inactive), id(other), id(ownDrawer), new mongoose.Types.ObjectId().toString()]) {
            const res = await ctx.api.post("/day-close", {
                branchId: id(ctx.branch), date: todayLocal(), countedCash: 5000, leftInDrawer: 1000, openingCash: 5000, handedToAccountId: bad,
            });
            assert.equal(res.status, 400, `${bad}: ${res.body.message}`);
            assert.equal(res.body.code, "BUSINESS_RULE");
            assert.ok(res.body.errors.handedToAccountId);
        }
        assert.equal(await DayClose.countDocuments({ organizationId: ctx.org._id }), 0, "nothing was saved");
        // A malformed id is a validation error.
        const res = await ctx.api.post("/day-close", { branchId: id(ctx.branch), countedCash: 1, handedToAccountId: "nope" });
        assert.equal(res.status, 400);
    });

    test("managers and cashiers cannot choose: the account is ignored, Cash with owner is used", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 8000 });
        const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }));
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const close = must(await manager.api.post("/day-close", {
            date: todayLocal(), countedCash: 8000, leftInDrawer: 2000, openingCash: 8000, handedToAccountId: id(hbl),
        }));
        assert.equal(close.status, "pending");
        assert.equal(close.handedToAccountId, null);
        assert.equal((await DayClose.findById(close.id).lean()).handedToAccountId, undefined);

        must(await ctx.api.post(`/day-close/${close.id}/approve`, {}), 200);
        const lines = await linesOf(`dclose:${close.id}`, ctx);
        assert.equal(find(lines, "cash_with_owner", "head").dr, 6000);
        assert.equal(find(lines, "HBL", "head"), undefined);
    });

    test("handedToAccountId is stored only when cash was handed over", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 300 });
        const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }));
        // leftInDrawer = counted: handedOver 0.
        const none = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: todayLocal(), countedCash: 300, leftInDrawer: 300, openingCash: 300, handedToAccountId: id(hbl),
        }));
        assert.equal(none.handedOver, 0);
        assert.equal(none.handedToAccountId, null);
        // No leftInDrawer at all.
        const ctx2 = await seedOrg();
        await started(ctx2, { cash: 300 });
        const hbl2 = must(await ctx2.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }));
        const none2 = must(await ctx2.api.post("/day-close", { branchId: id(ctx2.branch), date: todayLocal(), countedCash: 300, openingCash: 300, handedToAccountId: id(hbl2) }));
        assert.equal(none2.handedToAccountId, null);
    });
});

describe("day close: re-close attempts and the allow-list", () => {
    test("a re-close pushes the old handedToAccountId into attempts[] and replaces / clears it", async () => {
        const ctx = await seedOrg();
        const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }));
        const jazz = must(await ctx.api.post("/money-accounts", { name: "Jazz", moneyKind: "jazzcash", branchId: id(ctx.branch) }));
        // A sent-back close that had handed cash to HBL (written straight, as the owner flow cannot send back its own close).
        const date = yesterday();
        const [rejected] = await DayClose.create([{
            organizationId: ctx.org._id, branchId: ctx.branch._id, date,
            expectedCash: 1000, countedCash: 1000, difference: 0, openingCash: 1000, leftInDrawer: 400, handedOver: 600,
            handedToAccountId: hbl._id, closedBy: ctx.admin._id, closedAt: new Date(Date.now() - 3600 * 1000),
            status: "rejected", decidedBy: ctx.admin._id, decidedAt: new Date(), decisionNote: "recount",
        }]);

        const again = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date, countedCash: 1000, leftInDrawer: 500, openingCash: 1000, handedToAccountId: id(jazz),
        }));
        assert.equal(again.handedToAccountId, id(jazz));
        assert.equal(again.attempts.length, 1);
        assert.equal(String(again.attempts[0].handedToAccountId), id(hbl));
        assert.equal(again.attempts[0].handedOver, 600);
        assert.equal(again.attempts[0].status, "rejected");

        // Sent back again (a pending re-close by a manager), then closed by the owner without a choice: cleared.
        const stored = await DayClose.findById(rejected._id).lean();
        assert.equal(String(stored.handedToAccountId), id(jazz));
        await DayClose.collection.updateOne({ _id: rejected._id }, { $set: { status: "rejected" } });
        const third = must(await ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date, countedCash: 1000, leftInDrawer: 500, openingCash: 1000,
        }));
        assert.equal(third.handedToAccountId, null);
        assert.equal(third.attempts.length, 2);
        assert.equal(String(third.attempts[1].handedToAccountId), id(jazz));
    });
});

describe("day close posting: approval paths and the sweep", () => {
    const mgrClose = (mgr, date, counted, left, opening) => mgr.api.post("/day-close", {
        date, countedCash: counted, leftInDrawer: left, openingCash: opening,
    });

    test("pending and rejected closes post nothing; approval posts; the reject-then-re-close path", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 10000 });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const date = todayLocal();

        const c1 = must(await mgrClose(mgr, date, 9900, 3000, 10000));
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0, "pending posts nothing");

        const rej = must(await ctx.api.post(`/day-close/${c1.id}/reject`, { reason: "recount please" }), 200);
        assert.equal(rej.status, "rejected");
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0, "rejected posts nothing");

        const c2 = must(await mgrClose(mgr, date, 9950, 3000, 10000));
        assert.equal(c2.id, c1.id, "the same document is re-closed");
        assert.equal(c2.attempts.length, 1);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0);

        must(await ctx.api.post(`/day-close/${c2.id}/approve`, {}), 200);
        const lines = await linesOf(`dclose:${c1.id}`, ctx);
        assert.equal(find(lines, "cash_short_over", ctx.branch._id).dr, 50);
        assert.equal(find(lines, "cash_with_owner", "head").dr, 6950);
        assert.equal(await drawerNet(ctx, ctx.branch), 3000);
        // Approving again is refused and posts nothing more.
        assert.equal((await ctx.api.post(`/day-close/${c2.id}/approve`, {})).status, 409);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 1);
    });

    test("approvals out of order post in closedAt order through the sweep", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 10000 });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);

        // Day 1 closes first (counted 9,900: short 100, left 3,000). Day 2 closes after it (counted 3,200: over 200 against the 3,000 left).
        const d1 = must(await mgrClose(mgr, yesterday(), 9900, 3000, 10000));
        const d2 = must(await mgrClose(mgr, todayLocal(), 3200, 1000, 3000));

        // Approve day 2 first: it must wait, day 1 is still pending.
        must(await ctx.api.post(`/day-close/${d2.id}/approve`, {}), 200);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0, "waits behind the pending day 1");

        // Approve day 1: both post, day 1 first.
        must(await ctx.api.post(`/day-close/${d1.id}/approve`, {}), 200);
        const entries = await JournalEntry.find({ organizationId: ctx.org._id, sourceType: "day_close" }).sort({ date: 1 }).lean();
        assert.deepEqual(entries.map((e) => e.postingKey), [`dclose:${d1.id}`, `dclose:${d2.id}`]);
        const l1 = await linesOf(`dclose:${d1.id}`, ctx);
        const l2 = await linesOf(`dclose:${d2.id}`, ctx);
        assert.equal(find(l1, "cash_short_over", ctx.branch._id).dr, 100);
        assert.equal(find(l1, "cash_with_owner", "head").dr, 6900);
        // Day 2 is measured against the drawer AFTER day 1 (3,000): counted 3,200 is 200 over.
        assert.equal(find(l2, "cash_short_over", ctx.branch._id).cr, 200);
        assert.equal(find(l2, "cash_with_owner", "head").dr, 2200);
        assert.equal(await drawerNet(ctx, ctx.branch), 1000, "= day 2 leftInDrawer");
    });

    test("rejecting the earlier close frees the later approved one", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 10000 });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const d1 = must(await mgrClose(mgr, yesterday(), 9900, 3000, 10000));
        const d2 = must(await mgrClose(mgr, todayLocal(), 3000, 1000, 3000));
        must(await ctx.api.post(`/day-close/${d2.id}/approve`, {}), 200);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0);

        must(await ctx.api.post(`/day-close/${d1.id}/reject`, { reason: "wrong count" }), 200);
        const entries = await JournalEntry.find({ organizationId: ctx.org._id, sourceType: "day_close" }).lean();
        assert.deepEqual(entries.map((e) => e.postingKey), [`dclose:${d2.id}`], "day 2 posts, day 1 is sent back");
        // Day 2 is measured against the opening drawer (10,000): counted 3,000, handed 2,000 -> short 7,000.
        const l2 = await linesOf(`dclose:${d2.id}`, ctx);
        assert.equal(find(l2, "cash_short_over", ctx.branch._id).dr, 7000);
    });

    test("the owner's own close waits behind a pending earlier close of the same branch", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 1000 });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const d1 = must(await mgrClose(mgr, yesterday(), 1000, 500, 1000));
        const d2 = must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 500, openingCash: 500 }));
        assert.equal(d2.status, "approved");
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0);
        must(await ctx.api.post(`/day-close/${d1.id}/approve`, {}), 200);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 1, "day 1 hands over 500; day 2 is exactly the drawer: nothing to post");
    });

    test("sweeps are per branch: a pending close of another branch does not block", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx, "Gulshan");
        await started(ctx, { cash: 1000 });
        const mgr2 = await staffUser(ctx, "manager", B2._id);
        must(await mgr2.api.post("/day-close", { date: todayLocal(), countedCash: 0, openingCash: 0 }));
        const c = must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 900, leftInDrawer: 400, openingCash: 1000 }));
        assert.ok(await JournalEntry.exists({ postingKey: `dclose:${c.id}` }));
    });

    test("a close made before go-live (closedAt < startedAt) is never posted", async () => {
        const ctx = await seedOrg();
        // Start in the FUTURE: every close made now has closedAt before startedAt.
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() + 3600 * 1000),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 100, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 100 },
            ],
        });
        const c = must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 50, leftInDrawer: 10, openingCash: 100 }));
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0);
        const sweep = await postApprovedCloses(null, ctx.org._id, ctx.branch._id);
        assert.equal(sweep.posted, 0);
        assert.ok(c.id);
    });

    test("the sweep is idempotent and catch-up lists older unposted closes (dry run)", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 1000 });
        const c = must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 900, leftInDrawer: 400, openingCash: 1000 }));
        const again = await postApprovedCloses(null, ctx.org._id, ctx.branch._id, { catchUp: true });
        assert.equal(again.posted, 0, "already posted");
        // Delete the entry on the raw collection: the dry run finds the close again.
        await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `dclose:${c.id}` });
        const dry = await postApprovedCloses(null, ctx.org._id, ctx.branch._id, { dryRun: true });
        assert.deepEqual(dry.ids.map(String), [c.id]);
        const real = await postApprovedCloses(null, ctx.org._id, ctx.branch._id);
        assert.equal(real.posted, 1);
        assert.ok(await JournalEntry.exists({ postingKey: `dclose:${c.id}` }));
    });
});

describe("day close: one transaction, for every organization", () => {
    test("a database failure while posting rolls the close back (the entry and the close are one unit)", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 1000 });
        const original = JournalEntry.prototype.save;
        JournalEntry.prototype.save = async function failing() { throw new Error("simulated database failure"); };
        try {
            const res = await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 900, leftInDrawer: 400, openingCash: 1000 });
            assert.equal(res.status, 500);
        } finally {
            JournalEntry.prototype.save = original;
        }
        assert.equal(await DayClose.countDocuments({ organizationId: ctx.org._id }), 0, "no half-closed day");
        // And the day can be closed afterwards.
        must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 900, leftInDrawer: 400, openingCash: 1000 }));
    });

    test("a failed approval rolls the decision back", async () => {
        const ctx = await seedOrg();
        await started(ctx, { cash: 1000 });
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const c = must(await mgr.api.post("/day-close", { date: todayLocal(), countedCash: 900, leftInDrawer: 400, openingCash: 1000 }));
        const original = JournalEntry.prototype.save;
        JournalEntry.prototype.save = async function failing() { throw new Error("simulated database failure"); };
        try {
            assert.equal((await ctx.api.post(`/day-close/${c.id}/approve`, {})).status, 500);
        } finally {
            JournalEntry.prototype.save = original;
        }
        assert.equal((await DayClose.findById(c.id).lean()).status, "pending", "still waiting for the owner");
        must(await ctx.api.post(`/day-close/${c.id}/approve`, {}), 200);
        assert.ok(await JournalEntry.exists({ postingKey: `dclose:${c.id}` }));
    });

    test("before the ledger starts: closes, approval and re-close work exactly as before and write no entries", async () => {
        const ctx = await seedOrg();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const c = must(await mgr.api.post("/day-close", { date: todayLocal(), countedCash: 10, openingCash: 10, leftInDrawer: 5 }));
        assert.equal(c.status, "pending");
        must(await ctx.api.post(`/day-close/${c.id}/reject`, { reason: "again" }), 200);
        const re = must(await mgr.api.post("/day-close", { date: todayLocal(), countedCash: 10, openingCash: 10, leftInDrawer: 5 }));
        assert.equal(re.attempts.length, 1);
        must(await ctx.api.post(`/day-close/${c.id}/approve`, {}), 200);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 0);
        // Same error contract: closing again is a 409.
        assert.equal((await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 1 })).status, 409);
    });

    test("two closes of the same day at once: exactly one wins, the other gets the 409", async () => {
        const ctx = await seedOrg();
        const results = await Promise.all([1, 2, 3].map(() => ctx.api.post("/day-close", {
            branchId: id(ctx.branch), date: todayLocal(), countedCash: 10, openingCash: 10,
        })));
        const codes = results.map((r) => r.status).sort();
        assert.deepEqual(codes, [201, 409, 409]);
        assert.equal(await DayClose.countDocuments({ organizationId: ctx.org._id }), 1);
    });
});
