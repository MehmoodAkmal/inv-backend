// General ledger 3a: the balance sheet report (read only, owner only).
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { busyBusiness, id, must } from "./ledgerScenario.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { insertEntry } from "../src/services/ledger/postingService.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Organization from "../src/Schemas/organization.js";
import Branch from "../src/Schemas/branch.js";
import { todayLocal } from "../src/utils/period.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const get = async (ctx, path, status = 200) => {
    const res = await ctx.api.get(path);
    assert.equal(res.status, status, res.body?.message);
    return status === 200 ? res.body.data : res.body;
};
const sheetOf = (ctx, asOf, branch = "all") => get(ctx, `/ledger/balance-sheet?asOf=${asOf}&branch=${branch}`);
const line = (side, key) => side.lines.find((l) => l.key === key || l.account?.systemKey === key || l.labelKey === key);
const amountOf = (side, key) => line(side, key)?.amount ?? 0;
const sum = (xs) => Math.round(xs.reduce((s, x) => s + Math.round(x * 100), 0)) / 100;

/** A started ledger (go-live at `startAt`) where entries are placed by hand, so dates and amounts are exact. */
async function books({ startAt = "2026-03-01T07:00:00Z", openingLines = null, extra = null } = {}) {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Gulshan");
    const extras = extra ? await extra(ctx, b1, b2) : {};
    const startedAt = new Date(startAt);
    await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: startedAt, openingLines: openingLines?.({ b1, b2, ...extras }) });
    let n = 0;
    const post = (iso, lines, memo = "t") => insertEntry(null, ctx.org._id, {
        date: new Date(iso), sourceType: "money_move", sourceId: new mongoose.Types.ObjectId(), postingKey: `bs:${++n}`, memo, lines,
    }, { startedAt });
    return { ctx, b1, b2, post, startedAt, ...extras };
}

const dr = (account, branchId, amount) => ({ account, branchId, debit: amount, credit: 0 });
const cr = (account, branchId, amount) => ({ account, branchId, debit: 0, credit: amount });

/** The worked numbers of plan section 2.5 (31 Jan 2027, FY 2026-27). */
async function workedBooks() {
    return books({
        startAt: "2026-07-15T07:00:00Z",
        extra: async (ctx, b1, b2) => {
            const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
            const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(b2), last4: "2222" }));
            return { hbl, jazz };
        },
        openingLines: ({ b1, b2, hbl, jazz }) => [
            { account: { drawerOf: b1._id }, branchId: b1._id, debit: 45000, credit: 0 },
            dr("ar", b1._id, 95150), dr("inventory", b1._id, 980000), dr("stock_in_transit", b1._id, 30000),
            { account: { drawerOf: b2._id }, branchId: b2._id, debit: 18000, credit: 0 },
            { account: { moneyAccountId: jazz._id }, branchId: b2._id, debit: 14000, credit: 0 },
            dr("ar", b2._id, 65000), dr("inventory", b2._id, 790000),
            { account: { moneyAccountId: hbl._id }, branchId: null, debit: 650000, credit: 0 },
            dr("cash_with_owner", null, 239850),
            cr("ap", null, 410000), cr("opening_balance_equity", null, 2517000),
        ],
    });
}
async function worked() {
    const w = await workedBooks();
    await w.post("2027-01-10T07:00:00Z", [dr("ar", w.b1._id, 74850), cr("sales", w.b1._id, 74850)], "b1 profit");
    await w.post("2027-01-11T07:00:00Z", [dr("ar", w.b2._id, 30000), cr("sales", w.b2._id, 30000)], "b2 profit");
    await w.post("2027-01-12T07:00:00Z", [dr("drawings", null, 10000), cr("cash_with_owner", null, 10000)], "drawings");
    return w;
}

describe("balance sheet on a busy business", () => {
    test("Difference is 0 for All, Head office and every branch; the books agree with the invariants", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });
        const asOf = todayLocal();
        for (const branch of ["all", "head", id(B1), id(B2)]) {
            const s = await sheetOf(ctx, asOf, branch);
            assert.equal(s.started, true);
            assert.equal(s.beforeStart, false);
            assert.equal(s.difference, 0, branch);
            assert.equal(s.balanced, true, branch);
            assert.equal(s.assets.total, sum(s.assets.lines.map((l) => l.amount)));
            assert.equal(s.liabilities.total, sum(s.liabilities.lines.map((l) => l.amount)));
            assert.equal(s.equity.total, sum(s.equity.lines.map((l) => l.amount)));
            assert.equal(sum([s.assets.total]), sum([s.liabilities.total, s.equity.total]));
            assert.ok(s.assets.lines.length > 0);
            assert.ok(s.generatedAt && s.fy.key && s.fy.label && s.fy.startDate);
            assert.ok(s.equity.lines.some((l) => l.key === "profitEarlier") && s.equity.lines.some((l) => l.key === "profitThisFy"));
        }
    });

    test("equity and profit of the partitions add up to All; ho_account is hidden in All with a net of 0", async () => {
        const { ctx, B1 } = await busyBusiness();
        const asOf = todayLocal();
        const all = await sheetOf(ctx, asOf, "all");
        assert.equal(all.partitions.length, 3);
        assert.equal(all.partitions[0].branch, "head");
        assert.equal(sum(all.partitions.map((p) => p.equity)), all.equity.total);
        const profitAll = sum(all.equity.lines.filter((l) => l.key.startsWith("profit")).map((l) => l.amount));
        assert.equal(sum(all.partitions.map((p) => p.profit)), profitAll);
        for (const p of all.partitions) assert.equal(p.difference, 0);
        assert.ok(![...all.assets.lines, ...all.liabilities.lines].some((l) => l.account?.systemKey === "ho_account"));
        assert.equal(all.hoAccount.side, null);
        assert.equal(all.hoAccount.amount, 0);
        assert.equal(all.hoAccount.byBranch, null);
        const tb = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=all`);
        assert.equal(tb.hoAccountNet, 0);
        // The Karachi day and the all-time view agree for a business whose go-live is today.
        assert.equal((await sheetOf(ctx, asOf, id(B1))).branch, id(B1));
    });

    test("a branch's Due to Head office is its ho_account net, and Head office's Due from branches is the per-branch rows", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        const asOf = todayLocal();
        const head = await sheetOf(ctx, asOf, "head");
        let totalDue = 0;
        for (const B of [B1, B2]) {
            const s = await sheetOf(ctx, asOf, id(B));
            const tb = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=${id(B)}`);
            const ho = tb.rows.find((r) => r.account.systemKey === "ho_account");
            assert.equal(s.hoAccount.label, "branch");
            if (ho.credit > 0) {
                assert.equal(s.hoAccount.side, "due_to");
                assert.equal(amountOf(s.liabilities, "dueToHo"), ho.credit);
                assert.equal(s.hoAccount.amount, ho.credit);
                totalDue += ho.credit;
                const row = head.hoAccount.byBranch.find((r) => r.branchId === id(B));
                assert.equal(row.amount, ho.credit);
            } else {
                assert.equal(s.hoAccount.side, "due_from");
                assert.equal(amountOf(s.assets, "dueFromHo"), ho.debit);
                totalDue -= ho.debit;
            }
        }
        assert.equal(head.hoAccount.label, "branches");
        assert.equal(sum(head.hoAccount.byBranch.map((r) => r.amount)), totalDue);
        assert.equal(head.hoAccount.side, totalDue >= 0 ? "due_from" : "due_to");
        assert.equal(head.hoAccount.amount, Math.abs(totalDue));
        assert.equal(amountOf(head.assets, "dueFromBranches") + amountOf(head.liabilities, "dueToBranches"), Math.abs(totalDue));
    });

    test("line shape: account block, drill link, groups and sorting", async () => {
        const { ctx, B1 } = await busyBusiness();
        const s = await sheetOf(ctx, todayLocal(), id(B1));
        const drawer = s.assets.lines.find((l) => l.account?.systemKey === `drawer:${id(B1)}`);
        assert.equal(drawer.group, "cash");
        assert.equal(drawer.labelKey, null);
        assert.deepEqual(drawer.drill, { accountId: drawer.account.id, branch: id(B1) });
        assert.ok(drawer.account.name && drawer.account.code !== undefined && "nameUr" in drawer.account && drawer.account.type === "asset");
        const order = ["cash", "bank", "wallet", "otherMoney", "receivable", "inventory", "transit", "ho", "advances"];
        const ranks = s.assets.lines.map((l) => order.indexOf(l.group));
        assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
        assert.ok(s.assets.lines.every((l) => l.amount !== 0));
        const profit = s.equity.lines.find((l) => l.key === "profitThisFy");
        assert.deepEqual(profit.drill, { pl: { period: "year", date: todayLocal() } });
        assert.equal(profit.account, null);
    });
});

describe("worked numbers (plan 2.5)", () => {
    test("B1, B2, Head office and All on 31 Jan 2027", async () => {
        const { ctx, b1, b2 } = await worked();
        const asOf = "2027-01-31";
        const s1 = await sheetOf(ctx, asOf, id(b1));
        assert.equal(s1.assets.total, 1225000);
        assert.equal(s1.liabilities.total, 1150150);
        assert.equal(amountOf(s1.liabilities, "dueToHo"), 1150150);
        assert.equal(s1.assets.lines.find((l) => l.group === "receivable").amount, 170000);
        assert.equal(s1.assets.lines.find((l) => l.group === "inventory").amount, 980000);
        assert.equal(s1.assets.lines.find((l) => l.group === "transit").amount, 30000);
        assert.equal(s1.assets.lines.find((l) => l.group === "cash").amount, 45000);
        assert.equal(line(s1.equity, "profitThisFy").amount, 74850);
        assert.equal(line(s1.equity, "profitEarlier").amount, 0);
        assert.equal(s1.equity.total, 74850);
        assert.equal(s1.difference, 0);

        const s2 = await sheetOf(ctx, asOf, id(b2));
        assert.equal(s2.assets.total, 917000);
        assert.equal(s2.assets.lines.find((l) => l.group === "wallet").amount, 14000);
        assert.equal(s2.assets.lines.find((l) => l.group === "cash").amount, 18000);
        assert.equal(amountOf(s2.liabilities, "dueToHo"), 887000);
        assert.equal(line(s2.equity, "profitThisFy").amount, 30000);

        const head = await sheetOf(ctx, asOf, "head");
        assert.equal(head.assets.total, 2917000);
        assert.equal(head.liabilities.total, 410000);
        assert.equal(amountOf(head.assets, "dueFromBranches"), 2037150);
        assert.deepEqual(head.hoAccount.byBranch.map((r) => [r.name, r.amount]).sort(), [["Gulshan", 887000], ["Main Branch", 1150150]]);
        assert.equal(head.assets.lines.find((l) => l.group === "bank").amount, 650000);
        assert.equal(head.assets.lines.find((l) => l.account?.systemKey === "cash_with_owner").amount, 229850);
        assert.equal(line(head.equity, "opening").amount, 2517000);
        assert.equal(line(head.equity, "drawings").amount, -10000);
        assert.equal(head.equity.total, 2507000);
        assert.equal(head.difference, 0);

        const all = await sheetOf(ctx, asOf, "all");
        assert.equal(all.assets.total, 3021850);
        assert.equal(all.liabilities.total, 410000);
        assert.equal(all.equity.total, 2611850);
        assert.equal(line(all.equity, "profitThisFy").amount, 104850);
        assert.equal(all.assets.lines.filter((l) => l.group === "cash").map((l) => l.amount).sort((a, b) => a - b).join(), "18000,45000,229850");
        assert.equal(all.assets.lines.find((l) => l.group === "receivable").amount, 265000);
        assert.equal(all.assets.lines.find((l) => l.group === "inventory").amount, 1770000);
        assert.equal(all.difference, 0);
        // No gross assets across partitions: the rule is on equity and profit.
        assert.equal(sum([s1.equity.total, s2.equity.total, head.equity.total]), all.equity.total);
        assert.equal(all.partitions.find((p) => p.branch === id(b1)).totalAssets, 1225000);
    });
});

describe("reclassification and warnings", () => {
    test("over-paid customers become Customer advances, over-paid suppliers become Supplier advances", async () => {
        const { ctx, b1, post } = await books({
            openingLines: ({ b1 }) => [{ account: { drawerOf: b1._id }, branchId: b1._id, debit: 1000, credit: 0 }, cr("opening_balance_equity", b1._id, 1000)],
        });
        // The customer paid 500 more than they owe (Cr Customer dues), we paid the supplier 700 more than we owe.
        await post("2026-03-05T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 500), cr("ar", b1._id, 500)], "over-paid customer");
        await post("2026-03-05T08:00:00Z", [dr("ap", null, 700), cr({ drawerOf: b1._id }, b1._id, 700)], "over-paid supplier");
        const s = await sheetOf(ctx, "2026-03-31", "all");
        assert.equal(s.difference, 0);
        assert.equal(line(s.liabilities, "customerAdvances").amount, 500);
        assert.equal(line(s.liabilities, "customerAdvances").reclassified, true);
        assert.equal(line(s.liabilities, "customerAdvances").group, "advances");
        assert.equal(line(s.assets, "supplierAdvances").amount, 700);
        assert.equal(line(s.assets, "supplierAdvances").reclassified, true);
        assert.ok(!s.assets.lines.some((l) => l.account?.systemKey === "ar"));
        assert.ok(!s.liabilities.lines.some((l) => l.account?.systemKey === "ap"));
        assert.equal(s.warnings.filter((w) => w.code === "RECLASSIFIED").length, 2);
        // Normal dues stay where they are.
        await post("2026-03-06T07:00:00Z", [dr("ar", b1._id, 2000), cr("sales", b1._id, 2000)], "credit sale");
        const s2 = await sheetOf(ctx, "2026-03-31", "all");
        assert.equal(s2.assets.lines.find((l) => l.group === "receivable").amount, 1500);
        assert.equal(s2.difference, 0);
    });

    test("a negative money line stays in Assets, flagged, with a warning; zero lines are hidden", async () => {
        const { ctx, b1, post } = await books({
            openingLines: ({ b1 }) => [{ account: { drawerOf: b1._id }, branchId: b1._id, debit: 100, credit: 0 }, cr("opening_balance_equity", b1._id, 100)],
        });
        await post("2026-03-05T07:00:00Z", [dr("expense:supplies", b1._id, 300), cr({ drawerOf: b1._id }, b1._id, 300)], "overspent");
        const s = await sheetOf(ctx, "2026-03-31", id(b1));
        const drawer = s.assets.lines.find((l) => l.group === "cash");
        assert.equal(drawer.amount, -200);
        assert.equal(drawer.negative, true);
        assert.ok(s.warnings.some((w) => w.code === "NEGATIVE_LINE" && w.accountId === drawer.account.id && w.branchId === id(b1)));
        assert.equal(s.difference, 0);
        // Nothing else is shown: no stock, no dues, no supplier lines.
        assert.deepEqual(s.assets.lines.map((l) => l.group), ["cash"]);
        assert.equal(s.liabilities.lines.length, 0);
    });
});

describe("July financial year", () => {
    const profitBooks = () => books({
        startAt: "2026-03-01T07:00:00Z",
        openingLines: ({ b1 }) => [{ account: { drawerOf: b1._id }, branchId: b1._id, debit: 1000, credit: 0 }, cr("opening_balance_equity", b1._id, 1000)],
    });

    test("30 Jun / 1 Jul: the profit moves from this year to earlier years at Karachi midnight, total equity moves by the day's profit", async () => {
        const { ctx, b1, post } = await profitBooks();
        await post("2026-06-30T18:30:00Z", [dr({ drawerOf: b1._id }, b1._id, 600000), cr("sales", b1._id, 600000)], "23:30 on 30 Jun");
        await post("2026-06-30T19:10:00Z", [dr({ drawerOf: b1._id }, b1._id, 3000), cr("sales", b1._id, 3000)], "00:10 on 1 Jul");
        const a = await sheetOf(ctx, "2026-06-30");
        assert.equal(a.fy.key, "FY2025-26");
        assert.equal(a.fy.startDate, "2025-07-01");
        // Go-live (1 March) is inside FY 2025-26, so nothing is "earlier years".
        assert.equal(line(a.equity, "profitEarlier").amount, 0);
        assert.equal(line(a.equity, "profitThisFy").amount, 600000);
        const b = await sheetOf(ctx, "2026-07-01");
        assert.equal(b.fy.key, "FY2026-27");
        assert.equal(b.fy.label, "FY 2026-27");
        assert.equal(b.fy.startDate, "2026-07-01");
        assert.equal(line(b.equity, "profitEarlier").amount, 600000);
        assert.equal(line(b.equity, "profitThisFy").amount, 3000);
        assert.equal(b.equity.total - a.equity.total, 3000);
        assert.equal(a.difference, 0);
        assert.equal(b.difference, 0);
        // The first day of the new year before the evening entry: nothing yet in this year.
        const c = await sheetOf(ctx, "2026-06-29");
        assert.equal(line(c.equity, "profitThisFy").amount, 0);
    });

    test("31 Dec / 1 Jan: an entry at 23:30 counts on 31 Dec, 00:10 on 1 Jan does not", async () => {
        const { ctx, b1, post } = await profitBooks();
        await post("2026-12-31T18:30:00Z", [dr({ drawerOf: b1._id }, b1._id, 800), cr("sales", b1._id, 800)], "23:30 on 31 Dec");
        await post("2026-12-31T19:10:00Z", [dr({ drawerOf: b1._id }, b1._id, 50), cr("sales", b1._id, 50)], "00:10 on 1 Jan");
        const a = await sheetOf(ctx, "2026-12-31");
        const b = await sheetOf(ctx, "2027-01-01");
        assert.equal(a.assets.total, 1800);
        assert.equal(b.assets.total, 1850);
        assert.equal(b.equity.total - a.equity.total, 50);
        // A calendar year change is NOT a financial year change.
        assert.equal(a.fy.key, "FY2026-27");
        assert.equal(b.fy.key, "FY2026-27");
        assert.equal(line(b.equity, "profitEarlier").amount, 0);
        assert.equal(line(b.equity, "profitThisFy").amount, 850);
    });

    test("a later financial year splits earlier years by the July start", async () => {
        const { ctx, b1, post } = await profitBooks();
        await post("2026-09-10T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 100), cr("sales", b1._id, 100)]);
        await post("2027-02-10T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 40), cr("sales", b1._id, 40)]);
        await post("2027-08-10T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 7), cr("sales", b1._id, 7)]);
        const s = await sheetOf(ctx, "2027-08-31");
        assert.equal(line(s.equity, "profitEarlier").amount, 140);
        assert.equal(line(s.equity, "profitThisFy").amount, 7);
        assert.equal(s.difference, 0);
    });
});

describe("states", () => {
    test("not started, openingPending, beforeStart", async () => {
        const fresh = await seedOrg();
        assert.deepEqual(await get(fresh, "/ledger/balance-sheet"), { started: false });
        // The trial balance and the account ledger share the guard.
        assert.deepEqual(await get(fresh, "/ledger/trial-balance"), { started: false });

        const { ctx } = await books();
        const before = await sheetOf(ctx, "2026-02-28");
        assert.deepEqual(before, { started: true, beforeStart: true, startDate: "2026-03-01", asOf: "2026-02-28" });
        assert.equal((await sheetOf(ctx, "2026-03-01")).beforeStart, false);
    });

    test("openingPending: balance sheet, trial balance and account ledger all answer started:false, openingPending:true", async () => {
        const { ctx } = await books();
        const accounts = await get(ctx, "/ledger/accounts");
        const ar = accounts.find((a) => a.systemKey === "ar");
        await Organization.updateOne({ _id: ctx.org._id }, { $set: { "ledger.openingPending": true } });
        const expected = { started: false, openingPending: true };
        assert.deepEqual(await get(ctx, "/ledger/balance-sheet"), expected);
        assert.deepEqual(await get(ctx, "/ledger/trial-balance"), expected);
        assert.deepEqual(await get(ctx, `/ledger/accounts/${ar.id}/lines`), expected);
        // Bad input is still refused before the state is looked at.
        await get(ctx, "/ledger/balance-sheet?asOf=nope", 400);
        await Organization.updateOne({ _id: ctx.org._id }, { $unset: { "ledger.openingPending": "" } });
        assert.equal((await sheetOf(ctx, "2026-03-31")).started, true);
    });

    test("a branch opened after go-live: branchOpenedOn, beforeBranchOpened and an all-zero sheet before it", async () => {
        const { ctx, b1 } = await books();
        const late = await addBranch(ctx, "Late Branch");
        await Branch.collection.updateOne({ _id: late._id }, { $set: { createdAt: new Date("2026-05-10T07:00:00Z") } });
        const before = await sheetOf(ctx, "2026-04-30", id(late));
        assert.equal(before.branchOpenedOn, "2026-05-10");
        assert.equal(before.beforeBranchOpened, true);
        assert.equal(before.branchName, "Late Branch");
        assert.equal(before.assets.lines.length, 0);
        assert.equal(before.assets.total, 0);
        assert.equal(before.liabilities.total, 0);
        assert.equal(before.difference, 0);
        const after = await sheetOf(ctx, "2026-05-10", id(late));
        assert.equal(after.beforeBranchOpened, false);
        // A branch that existed at go-live has no opening date; All and Head office never have one.
        const old = await sheetOf(ctx, "2026-03-31", id(b1));
        assert.equal(old.branchOpenedOn === null || old.branchOpenedOn > "2026-03-01", true);
        const head = await sheetOf(ctx, "2026-03-31", "head");
        assert.equal(head.branchOpenedOn, null);
        assert.equal(head.beforeBranchOpened, false);
        assert.equal(head.branchName, null);
    });

    test("an inactive branch with a balance stays in the All partitions with a warning; an empty one is dropped", async () => {
        const { ctx, b2, post } = await books({
            openingLines: ({ b2 }) => [{ account: { drawerOf: b2._id }, branchId: b2._id, debit: 900, credit: 0 }, cr("opening_balance_equity", b2._id, 900)],
        });
        const empty = await addBranch(ctx, "Closed and empty");
        await post("2026-03-04T07:00:00Z", [dr("ar", b2._id, 100), cr("sales", b2._id, 100)]);
        await Branch.updateOne({ _id: b2._id }, { $set: { isActive: false } });
        await Branch.updateOne({ _id: empty._id }, { $set: { isActive: false } });
        const s = await sheetOf(ctx, "2026-03-31", "all");
        const p = s.partitions.find((x) => x.branch === id(b2));
        assert.equal(p.isActive, false);
        assert.equal(p.totalAssets, 1000);
        assert.ok(s.warnings.some((w) => w.code === "INACTIVE_BRANCH_BALANCE" && w.branchId === id(b2)));
        assert.ok(!s.partitions.some((x) => x.branch === id(empty)));
        assert.equal(s.difference, 0);
        // Its own sheet is still readable by id.
        assert.equal((await sheetOf(ctx, "2026-03-31", id(b2))).assets.total, 1000);
    });
});

describe("input, access and isolation", () => {
    test("bad asOf and bad branch are 400 with their field; an unknown or another organization's branch is 404", async () => {
        const a = await books();
        const b = await books();
        for (const q of ["asOf=2026-13-40", "asOf=yesterday", "asOf=2026-02-30"]) {
            const body = await get(a.ctx, `/ledger/balance-sheet?${q}`, 400);
            assert.equal(body.code, "VALIDATION_ERROR");
            assert.ok(body.errors.asOf, q);
        }
        const bad = await get(a.ctx, "/ledger/balance-sheet?branch=nope", 400);
        assert.equal(bad.code, "VALIDATION_ERROR");
        assert.ok(bad.errors.branch);
        await get(a.ctx, `/ledger/balance-sheet?branch=${new mongoose.Types.ObjectId()}`, 404);
        await get(b.ctx, `/ledger/balance-sheet?branch=${a.b1._id}`, 404);
    });

    test("owner only: a manager and a cashier get 403, no token gets 401", async () => {
        const { ctx, b1 } = await books();
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(ctx, role, b1._id);
            assert.equal((await staff.api.get("/ledger/balance-sheet")).status, 403, role);
        }
        assert.equal((await request(app).get("/api/v1/ledger/balance-sheet")).status, 401);
    });

    test("another organization's entries are never visible", async () => {
        const a = await books({ openingLines: ({ b1 }) => [{ account: { drawerOf: b1._id }, branchId: b1._id, debit: 111, credit: 0 }, cr("opening_balance_equity", b1._id, 111)] });
        const b = await books({ openingLines: ({ b1 }) => [{ account: { drawerOf: b1._id }, branchId: b1._id, debit: 7, credit: 0 }, cr("opening_balance_equity", b1._id, 7)] });
        await a.post("2026-03-10T07:00:00Z", [dr({ drawerOf: a.b1._id }, a.b1._id, 5000), cr("sales", a.b1._id, 5000)]);
        const sa = await sheetOf(a.ctx, "2026-03-31");
        const sb = await sheetOf(b.ctx, "2026-03-31");
        assert.equal(sa.assets.total, 5111);
        assert.equal(sb.assets.total, 7);
        assert.equal(sb.equity.total, 7);
    });

    test("the report is read only", async () => {
        const { ctx, B1 } = await busyBusiness();
        const count = () => JournalEntry.countDocuments({ organizationId: ctx.org._id });
        const before = await count();
        await sheetOf(ctx, todayLocal());
        await sheetOf(ctx, todayLocal(), "head");
        await sheetOf(ctx, todayLocal(), id(B1));
        assert.equal(await count(), before);
    });
});
