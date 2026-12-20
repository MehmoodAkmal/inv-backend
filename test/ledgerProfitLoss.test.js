// General ledger 3b: the profit and loss report from the journal (read only, owner only).
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";
import { busyBusiness, id, must, key } from "./ledgerScenario.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { insertEntry } from "../src/services/ledger/postingService.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Organization from "../src/Schemas/organization.js";
import { daysInMonth, localDateString, todayLocal } from "../src/utils/period.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const get = async (ctx, path, status = 200) => {
    const res = await ctx.api.get(path);
    assert.equal(res.status, status, res.body?.message);
    return status === 200 ? res.body.data : res.body;
};
const pl = (ctx, qs = "") => get(ctx, `/ledger/profit-loss${qs ? `?${qs}` : ""}`);
const sum = (xs) => Math.round(xs.reduce((s, x) => s + Math.round(x * 100), 0)) / 100;
const dr = (account, branchId, amount) => ({ account, branchId, debit: amount, credit: 0 });
const cr = (account, branchId, amount) => ({ account, branchId, debit: 0, credit: amount });
const money = (v) => Math.round(v * 100);

/** A started ledger (go-live at `startAt`) where entries are placed by hand, so dates and amounts are exact. */
async function books({ startAt = "2026-03-01T07:00:00Z" } = {}) {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Gulshan");
    const startedAt = new Date(startAt);
    await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: startedAt });
    let n = 0;
    const post = (iso, lines, memo = "t") => insertEntry(null, ctx.org._id, {
        date: new Date(iso), sourceType: "money_move", sourceId: new mongoose.Types.ObjectId(), postingKey: `pl:${++n}`, memo, lines,
    }, { startedAt });
    /** A cash sale of `amount` at B1 (or `b`). */
    const sale = (iso, amount, b = b1) => post(iso, [dr({ drawerOf: b._id }, b._id, amount), cr("sales", b._id, amount)], "sale");
    return { ctx, b1, b2, post, sale, startedAt };
}

/** The worked example of plan section 3.3 (January 2027, branch B1). */
async function workedJanuary() {
    const w = await books({ startAt: "2026-07-15T07:00:00Z" });
    const { b1, post } = w;
    const d = (b) => ({ drawerOf: b._id });
    await post("2027-01-10T07:00:00Z", [
        dr(d(b1), b1._id, 680000), dr("discounts_given", b1._id, 20000), cr("sales", b1._id, 700000),
        dr("cogs", b1._id, 470000), cr("inventory", b1._id, 470000),
    ], "sales");
    await post("2027-01-12T07:00:00Z", [
        dr("sales_returns", b1._id, 15000), cr("discounts_given", b1._id, 500), cr(d(b1), b1._id, 14500),
    ], "return");
    await post("2027-01-15T07:00:00Z", [
        dr("expense:rent", b1._id, 40000), dr("expense:utilities", b1._id, 12000), dr("expense:transport", b1._id, 5000),
        dr("expense:salary", b1._id, 60000), cr(d(b1), b1._id, 117000),
    ], "expenses");
    await post("2027-01-20T07:00:00Z", [dr("stock_differences", b1._id, 3200), cr("inventory", b1._id, 3200)], "stock diff");
    await post("2027-01-25T07:00:00Z", [dr("cash_short_over", b1._id, 450), cr(d(b1), b1._id, 450)], "short");
    return w;
}

const amountOf = (list, systemKey) => list.find((r) => r.account.systemKey === systemKey)?.amount ?? 0;

function assertIdentity(f) {
    const other = sum(f.otherIncome.map((r) => r.amount));
    assert.equal(sum([f.sales, -f.discounts, -f.salesReturns]), f.netSales, "net sales");
    assert.equal(sum([f.netSales, -f.cogs]), f.grossProfit, "gross profit");
    assert.equal(sum(f.expenses.map((r) => r.amount)), f.expensesTotal, "expenses total");
    assert.equal(sum(f.adjustments.map((r) => r.amount)), f.adjustmentsTotal, "adjustments total");
    assert.equal(sum([f.netSales, other, -f.cogs, -f.expensesTotal, -f.adjustmentsTotal]), f.netProfit, "net profit identity");
}

describe("the worked example (plan 3.3)", () => {
    test("January 2027 for B1 gives net sales 665,500, gross profit 195,500 and net profit 74,850", async () => {
        const { ctx, b1, b2, post } = await workedJanuary();
        await post("2027-01-18T07:00:00Z", [dr({ drawerOf: b2._id }, b2._id, 30000), cr("sales", b2._id, 30000)], "b2 sale");
        const r = await pl(ctx, `period=month&date=2027-01-15&branch=${id(b1)}&compare=none`);
        const f = r.current;
        assert.equal(f.sales, 700000);
        assert.equal(f.discounts, 19500, "20,000 given less 500 given back");
        assert.equal(f.salesReturns, 15000, "returns are gross");
        assert.equal(f.netSales, 665500);
        assert.equal(f.cogs, 470000);
        assert.equal(f.grossProfit, 195500);
        assert.equal(f.grossMarginPct, 29.38);
        assert.equal(amountOf(f.expenses, "expense:rent"), 40000);
        assert.equal(amountOf(f.expenses, "expense:utilities"), 12000);
        assert.equal(amountOf(f.expenses, "expense:transport"), 5000);
        assert.equal(amountOf(f.expenses, "expense:salary"), 60000);
        assert.equal(f.expensesTotal, 117000);
        assert.equal(amountOf(f.adjustments, "stock_differences"), 3200);
        assert.equal(amountOf(f.adjustments, "cash_short_over"), 450);
        assert.equal(f.adjustmentsTotal, 3650);
        assert.equal(f.netProfit, 74850);
        assert.equal(f.netMarginPct, 11.25);
        assert.deepEqual(f.otherIncome, []);
        assertIdentity(f);
        assert.equal(r.compare, null);
        assert.equal(r.compareTo, null);
        assert.equal(r.compareNote, null);
        assert.equal(r.byBranch, null, "byBranch is for the All view only");
        assert.equal(r.branch, id(b1));
        assert.equal(r.branchName, b1.name);
        assert.ok(r.generatedAt);
        // All = B1 + B2 (B2 sold 30,000 only).
        const all = await pl(ctx, "period=month&date=2027-01-15&compare=none");
        assert.equal(all.current.netProfit, 104850);
        assert.equal(all.current.netSales, 695500);
        assertIdentity(all.current);
    });

    test("a gain in stock differences is negative and raises net profit; owner-created income lands under otherIncome", async () => {
        const { ctx, b1, post } = await books();
        const commission = await Account.create({ organizationId: ctx.org._id, code: "4900", name: "Commission earned", type: "income", group: "other" });
        await post("2026-03-10T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 1000), cr("sales", b1._id, 1000), dr("cogs", b1._id, 600), cr("inventory", b1._id, 600)]);
        await post("2026-03-11T07:00:00Z", [dr("inventory", b1._id, 50), cr("stock_differences", b1._id, 50)], "found stock");
        await post("2026-03-12T07:00:00Z", [dr({ drawerOf: b1._id }, b1._id, 200), cr({ moneyAccountId: commission._id }, b1._id, 200)], "commission");
        const f = (await pl(ctx, "period=month&date=2026-03-15&compare=none")).current;
        assert.equal(f.adjustmentsTotal, -50);
        assert.equal(f.otherIncome.length, 1);
        assert.equal(f.otherIncome[0].account.name, "Commission earned");
        assert.equal(f.otherIncome[0].amount, 200);
        assert.equal(f.netSales, 1000);
        assert.equal(f.grossProfit, 400);
        assert.equal(f.netProfit, 400 + 200 + 50, "net profit includes other income and the stock gain");
        assertIdentity(f);
    });

    test("margins are 0 when net sales is 0, and Urdu names come with preset accounts", async () => {
        const { ctx, b1, post } = await books();
        await post("2026-03-10T07:00:00Z", [dr("expense:rent", b1._id, 500), cr({ drawerOf: b1._id }, b1._id, 500)]);
        const f = (await pl(ctx, "period=month&date=2026-03-15&compare=none")).current;
        assert.equal(f.netSales, 0);
        assert.equal(f.grossMarginPct, 0);
        assert.equal(f.netMarginPct, 0);
        assert.equal(f.netProfit, -500);
        assert.ok(f.expenses[0].account.nameUr);
    });
});

describe("on a busy business", () => {
    test("the identity holds; net profit is minus the income and expense accounts of the trial balance and equals the sheet profit", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });
        const asOf = todayLocal();
        for (const branch of ["all", "head", id(B1), id(B2)]) {
            const r = await pl(ctx, `period=year&date=${asOf}&branch=${branch}&compare=none`);
            assert.equal(r.started, true);
            assertIdentity(r.current);
            const tb = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=${branch}`);
            const fromTb = sum(tb.rows.filter((x) => ["income", "expense"].includes(x.account.type)).map((x) => x.credit - x.debit));
            assert.equal(r.current.netProfit, fromTb, `trial balance, ${branch}`);
            const sheet = await get(ctx, `/ledger/balance-sheet?asOf=${asOf}&branch=${branch}`);
            const profit = sum(sheet.equity.lines.filter((l) => l.key.startsWith("profit")).map((l) => l.amount));
            assert.equal(r.current.netProfit, profit, `balance sheet, ${branch}`);
        }
        const all = (await pl(ctx, `period=year&date=${asOf}&compare=none`)).current;
        assert.ok(all.sales > 0 && all.cogs > 0 && all.expensesTotal > 0);
        assert.ok(all.discounts > 0 && all.salesReturns > 0);
        assert.ok(all.adjustments.length > 0, "the busy business has stock differences");
    });

    test("byBranch (with Head office) adds up to All", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        const r = await pl(ctx, `period=year&date=${todayLocal()}&compare=none`);
        assert.equal(r.byBranch.length, 3);
        assert.equal(r.byBranch[0].branchId, null, "Head office comes first");
        assert.equal(r.byBranch[0].name, null);
        assert.deepEqual(r.byBranch.slice(1).map((b) => b.branchId).sort(), [id(B1), id(B2)].sort());
        for (const k of ["netSales", "grossProfit", "netProfit"]) {
            assert.equal(sum(r.byBranch.map((b) => b[k])), r.current[k], k);
        }
        const one = await pl(ctx, `period=year&date=${todayLocal()}&branch=${id(B1)}&compare=none`);
        const row = r.byBranch.find((b) => b.branchId === id(B1));
        assert.equal(row.netProfit, one.current.netProfit);
        assert.equal(row.name, B1.name);
    });

    test("the report is read only", async () => {
        const { ctx, B1 } = await busyBusiness();
        const count = () => JournalEntry.countDocuments({ organizationId: ctx.org._id });
        const before = await count();
        await pl(ctx);
        await pl(ctx, "period=year&compare=lastYear");
        await pl(ctx, `branch=${id(B1)}`);
        assert.equal(await count(), before);
    });
});

describe("period boundaries are Karachi days", () => {
    test("day: 23:59 and 00:00 Karachi fall in different days", async () => {
        const { ctx, sale } = await books();
        await sale("2026-03-09T18:59:00Z", 100); // 9 Mar 23:59 Karachi
        await sale("2026-03-09T19:00:00Z", 10); // 10 Mar 00:00 Karachi
        await sale("2026-03-10T18:59:00Z", 1); // 10 Mar 23:59 Karachi
        assert.equal((await pl(ctx, "period=day&date=2026-03-09&compare=none")).current.sales, 100);
        assert.equal((await pl(ctx, "period=day&date=2026-03-10&compare=none")).current.sales, 11);
        const day = await pl(ctx, "period=day&date=2026-03-10&compare=none");
        assert.equal(day.period.startDate, "2026-03-10");
        assert.equal(day.period.endDate, "2026-03-10");
    });

    test("week is Monday to Sunday (ISO)", async () => {
        const { ctx, sale } = await books();
        await sale("2026-03-08T18:59:00Z", 1000); // Sunday 8 Mar 23:59
        await sale("2026-03-08T19:00:00Z", 20); // Monday 9 Mar 00:00
        await sale("2026-03-15T18:59:00Z", 3); // Sunday 15 Mar 23:59
        await sale("2026-03-15T19:00:00Z", 4000); // Monday 16 Mar
        const r = await pl(ctx, "period=week&date=2026-03-12&compare=none");
        assert.equal(r.period.startDate, "2026-03-09");
        assert.equal(r.period.endDate, "2026-03-15");
        assert.equal(r.current.sales, 23);
    });

    test("quarter follows the July financial year: Jul-Sep starts on 1 July", async () => {
        const { ctx, sale } = await books();
        await sale("2026-06-30T18:59:00Z", 5); // 30 Jun 23:59 Karachi, Q4 of FY25-26
        await sale("2026-06-30T19:00:00Z", 70); // 1 Jul 00:00 Karachi
        await sale("2026-09-30T18:59:00Z", 800);
        await sale("2026-09-30T19:00:00Z", 9000); // 1 Oct, Q2
        const q1 = await pl(ctx, "period=quarter&date=2026-08-15&compare=none");
        assert.equal(q1.period.startDate, "2026-07-01");
        assert.equal(q1.period.endDate, "2026-09-30");
        assert.equal(q1.current.sales, 870);
        const q4 = await pl(ctx, "period=quarter&date=2026-05-15&compare=none");
        assert.equal(q4.period.startDate, "2026-04-01");
        assert.equal(q4.current.sales, 5);
    });

    test("year is the July financial year", async () => {
        const { ctx, sale } = await books();
        await sale("2026-06-30T18:59:00Z", 5);
        await sale("2026-06-30T19:00:00Z", 70);
        await sale("2027-06-30T18:59:00Z", 800);
        await sale("2027-06-30T19:00:00Z", 9000);
        const r = await pl(ctx, "period=year&date=2026-12-01&compare=none");
        assert.equal(r.period.startDate, "2026-07-01");
        assert.equal(r.period.endDate, "2027-06-30");
        assert.equal(r.current.sales, 870);
        assert.equal(r.period.key, "FY2026-27");
    });

    test("custom range: inclusive days; 366 days is the most; the default period is the current month", async () => {
        const { ctx, sale } = await books();
        await sale("2026-03-10T07:00:00Z", 10);
        await sale("2026-03-12T07:00:00Z", 20);
        const r = await pl(ctx, "period=custom&startDate=2026-03-10&endDate=2026-03-11&compare=none");
        assert.equal(r.current.sales, 10);
        const ok = await pl(ctx, "period=custom&startDate=2026-03-01&endDate=2027-03-01&compare=none");
        assert.equal(ok.period.type, "custom"); // 366 days exactly is allowed
        const def = await pl(ctx, "compare=none");
        assert.equal(def.period.type, "month");
        assert.equal(def.period.startDate, `${todayLocal().slice(0, 7)}-01`);
    });
});

describe("partial periods and go-live", () => {
    test("a period that starts before go-live is partial with effectiveFrom; the go-live day itself is partial", async () => {
        const { ctx, sale } = await books({ startAt: "2026-03-10T07:00:00Z" });
        await sale("2026-03-12T07:00:00Z", 10);
        const month = await pl(ctx, "period=month&date=2026-03-20&compare=none");
        assert.equal(month.partial, true);
        assert.equal(month.effectiveFrom, "2026-03-10");
        assert.equal(month.startDate, "2026-03-10");
        assert.equal(month.current.sales, 10);
        const goLiveDay = await pl(ctx, "period=day&date=2026-03-10&compare=none");
        assert.equal(goLiveDay.partial, true);
        assert.equal(goLiveDay.effectiveFrom, "2026-03-10");
        const year = await pl(ctx, "period=year&date=2026-03-20&compare=none");
        assert.equal(year.partial, true);
        const next = await pl(ctx, "period=month&date=2026-04-02&compare=none");
        assert.equal(next.partial, false);
        assert.equal(next.effectiveFrom, "2026-04-01");
        const nextDay = await pl(ctx, "period=day&date=2026-03-11&compare=none");
        assert.equal(nextDay.partial, false);
    });

    test("a period wholly before go-live answers beforeStart; not started and openingPending are their own states", async () => {
        const { ctx } = await books({ startAt: "2026-03-10T07:00:00Z" });
        const r = await pl(ctx, "period=month&date=2026-02-10");
        assert.equal(r.started, true);
        assert.equal(r.beforeStart, true);
        assert.equal(r.startDate, "2026-03-10");
        assert.equal(r.period.startDate, "2026-02-01");
        assert.equal(r.current, undefined);
        assert.equal((await pl(ctx, "period=day&date=2026-03-09")).beforeStart, true);

        const fresh = await seedOrg();
        assert.deepEqual(await pl(fresh), { started: false });
        await Organization.updateOne({ _id: ctx.org._id }, { $set: { "ledger.openingPending": true } });
        assert.deepEqual(await pl(ctx), { started: false, openingPending: true });
        // Bad input is still refused before the state is looked at.
        await get(ctx, "/ledger/profit-loss?period=nope", 400);
        await Organization.updateOne({ _id: ctx.org._id }, { $unset: { "ledger.openingPending": "" } });
    });
});

describe("comparison", () => {
    test("previous equals two separate calls (one scan with two buckets)", async () => {
        const { ctx, b1, b2, post, sale } = await books({ startAt: "2026-01-05T07:00:00Z" });
        await sale("2026-01-10T07:00:00Z", 100);
        await sale("2026-02-10T07:00:00Z", 250, b2);
        await post("2026-02-11T07:00:00Z", [dr("expense:rent", b1._id, 40), cr({ drawerOf: b1._id }, b1._id, 40)]);
        await sale("2026-03-10T07:00:00Z", 900);
        await post("2026-03-11T07:00:00Z", [dr("expense:rent", b1._id, 90), dr("expense:misc", b1._id, 5), cr({ drawerOf: b1._id }, b1._id, 95)]);
        for (const branch of ["all", id(b1), id(b2), "head"]) {
            const both = await pl(ctx, `period=month&date=2026-03-15&branch=${branch}&compare=previous`);
            const cur = await pl(ctx, `period=month&date=2026-03-15&branch=${branch}&compare=none`);
            const prev = await pl(ctx, `period=month&date=2026-02-15&branch=${branch}&compare=none`);
            assert.deepEqual(both.compare.netSales, prev.current.netSales);
            assert.equal(both.compareTo.startDate, "2026-02-01");
            assert.equal(both.compareNote, null);
            for (const k of ["sales", "netSales", "cogs", "grossProfit", "expensesTotal", "netProfit", "adjustmentsTotal"]) {
                assert.equal(both.current[k], cur.current[k], `current ${k} ${branch}`);
                assert.equal(both.compare[k], prev.current[k], `compare ${k} ${branch}`);
            }
        }
        // Both sides list the same accounts so a table can line them up.
        const r = await pl(ctx, "period=month&date=2026-03-15&compare=previous");
        const ids = (f) => [...f.expenses.map((e) => e.account.id)].sort();
        assert.deepEqual(ids(r.current), ids(r.compare));
        assert.equal(amountOf(r.compare.expenses, "expense:misc"), 0);
        assert.equal(amountOf(r.current.expenses, "expense:misc"), 5);
        assert.equal(r.compare.netProfit, 250 - 40);
    });

    test("previous is the default; day, week, quarter, year and custom compare with the period right before", async () => {
        const { ctx, sale } = await books({ startAt: "2026-01-05T07:00:00Z" });
        await sale("2026-03-09T07:00:00Z", 7);
        await sale("2026-03-10T07:00:00Z", 50);
        const day = await pl(ctx, "period=day&date=2026-03-10");
        assert.equal(day.compareTo.startDate, "2026-03-09");
        assert.equal(day.compare.sales, 7);
        assert.equal(day.current.sales, 50);
        const custom = await pl(ctx, "period=custom&startDate=2026-03-10&endDate=2026-03-11");
        assert.equal(custom.compareTo.startDate, "2026-03-08");
        assert.equal(custom.compareTo.endDate, "2026-03-09");
        assert.equal(custom.compare.sales, 7);
        for (const p of ["week", "quarter", "year"]) {
            const r = await pl(ctx, `period=${p}&date=2026-03-10`);
            assert.ok(r.compareTo, p);
            assert.ok(r.compareTo.endDate < r.period.startDate, p);
        }
    });

    test("lastYear works (two scans) and equals the same period a year earlier", async () => {
        const { ctx, sale } = await books({ startAt: "2025-01-05T07:00:00Z" });
        await sale("2025-03-10T07:00:00Z", 300);
        await sale("2026-03-10T07:00:00Z", 450);
        await sale("2026-02-10T07:00:00Z", 11);
        const r = await pl(ctx, "period=month&date=2026-03-15&compare=lastYear");
        assert.equal(r.compareTo.startDate, "2025-03-01");
        assert.equal(r.compare.sales, 300);
        assert.equal(r.current.sales, 450);
        const direct = await pl(ctx, "period=month&date=2025-03-15&compare=none");
        assert.equal(direct.current.sales, r.compare.sales);
        assertIdentity(r.compare);
    });

    test("a comparison wholly before go-live gives compare:null and compareNote; a partial comparison is flagged", async () => {
        const { ctx, sale } = await books({ startAt: "2026-03-20T07:00:00Z" });
        await sale("2026-03-25T07:00:00Z", 40);
        await sale("2026-04-10T07:00:00Z", 90);
        const lastYear = await pl(ctx, "period=month&date=2026-04-10&compare=lastYear");
        assert.equal(lastYear.compare, null);
        assert.equal(lastYear.compareNote, "beforeStart");
        assert.equal(lastYear.compareTo.startDate, "2025-04-01");
        assert.equal(lastYear.current.sales, 90);
        const before = await pl(ctx, "period=month&date=2026-03-28&compare=previous");
        assert.equal(before.compare, null);
        assert.equal(before.compareNote, "beforeStart");
        const partial = await pl(ctx, "period=month&date=2026-04-10&compare=previous");
        assert.equal(partial.compareNote, null);
        assert.equal(partial.comparePartial, true);
        assert.equal(partial.compare.sales, 40);
        assert.equal(partial.partial, false);
        assert.equal((await pl(ctx, "period=month&date=2026-04-10&compare=none")).comparePartial, false);
    });
});

describe("dates land on their own day", () => {
    test("a late offline sale and a backdated expense are counted on their own dates, not the day they were entered", async () => {
        const ctx = await seedOrg();
        const now = Date.now();
        const day = (n) => localDateString(new Date(now - n * 24 * 3600 * 1000));
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(now - 4 * 24 * 3600 * 1000) });
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 10, 100);
        const branch = id(ctx.branch);
        must(await ctx.api.post("/sales", {
            branchId: branch, paymentType: "cash", offline: true, soldAt: new Date(now - 2 * 24 * 3600 * 1000).toISOString(),
            amountPaid: 300, items: [{ itemId: item._id, quantity: 2, sellingPrice: 150 }],
        }, key()));
        must(await ctx.api.post("/expenses", { branchId: branch, category: "rent", amount: 123, date: day(1) }));

        const twoDaysAgo = await pl(ctx, `period=day&date=${day(2)}&compare=none`);
        assert.equal(twoDaysAgo.current.sales, 300);
        assert.equal(twoDaysAgo.current.cogs, 200);
        assert.equal(twoDaysAgo.current.expensesTotal, 0);
        const yesterday = await pl(ctx, `period=day&date=${day(1)}&compare=none`);
        assert.equal(yesterday.current.sales, 0);
        assert.equal(yesterday.current.expensesTotal, 123);
        assert.equal(amountOf(yesterday.current.expenses, "expense:rent"), 123);
        const today = await pl(ctx, `period=day&date=${day(0)}&compare=none`);
        assert.equal(today.current.sales, 0);
        assert.equal(today.current.expensesTotal, 0);
    });
});

describe("against the old report (plan section 4)", () => {
    async function shop() {
        const ctx = await seedOrg();
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3 * 3600 * 1000) });
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const other = await createItem(ctx, { costPrice: 30, sellingPrice: 45 });
        await stockIn(ctx, item._id, 50, 100);
        await stockIn(ctx, other._id, 50, 30);
        const branch = id(ctx.branch);
        must(await ctx.api.post("/sales", { branchId: branch, paymentType: "cash", amountPaid: 450, items: [{ itemId: item._id, quantity: 3, sellingPrice: 150 }] }));
        const disc = must(await ctx.api.post("/sales", {
            branchId: branch, paymentType: "cash", discount: 40, amountPaid: 575,
            items: [{ itemId: item._id, quantity: 2, sellingPrice: 150 }, { itemId: other._id, quantity: 7, sellingPrice: 45 }],
        }));
        must(await ctx.api.post(`/sales/${disc._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }] }));
        must(await ctx.api.post("/expenses", { branchId: branch, category: "rent", amount: 500, date: todayLocal() }));
        must(await ctx.api.post("/expenses", { branchId: branch, category: "utilities", amount: 120.5, date: todayLocal() }));
        return { ctx, branch, item };
    }
    const oldPl = async (ctx, qs) => await get(ctx, `/reports/period/profit-loss?${qs}`);

    test("with no salary, stock differences or cash short/over, net sales, COGS and expenses match within Rs 1", async () => {
        const { ctx, branch } = await shop();
        const old = (await oldPl(ctx, `period=day&date=${todayLocal()}&branchId=${branch}`)).total;
        const books = (await pl(ctx, `period=day&date=${todayLocal()}&branch=${branch}&compare=none`)).current;
        assert.equal(books.adjustmentsTotal, 0);
        assert.ok(Math.abs(books.netSales - old.netSales) <= 1, `net sales ${books.netSales} vs ${old.netSales}`);
        assert.ok(Math.abs(books.cogs - old.costOfGoods) <= 1, `cogs ${books.cogs} vs ${old.costOfGoods}`);
        assert.ok(Math.abs(books.grossProfit - old.grossProfit) <= 1);
        assert.equal(books.expensesTotal, old.expenses + old.salaries);
        assert.ok(Math.abs(books.netProfit - old.netProfit) <= 1);
        assert.ok(books.discounts > 0 && books.salesReturns > 0, "the example has a discount and a return");
        // Presentation difference: the books show sales before discount and returns before the discount share.
        assert.ok(books.sales > old.revenue - 0.01);
    });

    test("salary: the books count the payout day; the report counts the month it is for, prorated for a day", async () => {
        const { ctx, branch } = await shop();
        const emp = must(await ctx.api.post("/employees", { branchId: branch, name: "Ali Raza", monthlySalary: 30000 }));
        must(await ctx.api.post("/salary", { employeeId: emp._id, month: todayLocal().slice(0, 7), amount: 700, status: "partial" }));
        const today = todayLocal();
        const dayBooks = (await pl(ctx, `period=day&date=${today}&branch=${branch}&compare=none`)).current;
        const dayOld = (await oldPl(ctx, `period=day&date=${today}&branchId=${branch}`)).total;
        assert.equal(amountOf(dayBooks.expenses, "expense:salary"), 700, "the whole payout is today's expense in the books");
        const [y, m] = today.split("-").map(Number);
        const prorated = Math.round((700 / daysInMonth(y, m)) * 100) / 100;
        assert.ok(Math.abs(dayOld.salaries - prorated) <= 0.02, `the report prorates: ${dayOld.salaries}`);
        assert.notEqual(dayBooks.expensesTotal, dayOld.expenses + dayOld.salaries);
        assert.ok(Math.abs((dayBooks.expensesTotal - dayOld.expenses) - 700) < 0.01);
        // Over the whole month (the month the salary is for) they agree again.
        const monthBooks = (await pl(ctx, `period=month&date=${today}&branch=${branch}&compare=none`)).current;
        const monthOld = (await oldPl(ctx, `period=month&date=${today}&branchId=${branch}`)).total;
        assert.equal(amountOf(monthBooks.expenses, "expense:salary"), 700);
        assert.equal(monthOld.salaries, 700);
    });
});

describe("input, access and isolation", () => {
    test("bad period, date, custom range, compare and branch are 400 VALIDATION_ERROR with their field; an unknown or another organization's branch is 404", async () => {
        const a = await books();
        const b = await books();
        const cases = [
            ["period=decade", "period"],
            ["period=month&date=2026-13-40", "date"],
            ["period=month&date=yesterday", "date"],
            ["period=custom&startDate=2026-03-01", "startDate"],
            ["period=custom&startDate=2026-03-01&endDate=2026-02-01", "endDate"],
            ["period=custom&startDate=2026-03-01&endDate=2027-03-02", "endDate"],
            ["period=custom&startDate=bad&endDate=2026-03-02", "startDate"],
            ["period=month&compare=lastMonth", "compare"],
            ["branch=nope", "branch"],
            ["period=month&period=year", "period"],
        ];
        for (const [q, field] of cases) {
            const body = await get(a.ctx, `/ledger/profit-loss?${q}`, 400);
            assert.equal(body.code, "VALIDATION_ERROR", q);
            assert.ok(body.errors[field], `${q} -> ${field}`);
        }
        await get(a.ctx, `/ledger/profit-loss?branch=${new mongoose.Types.ObjectId()}`, 404);
        await get(b.ctx, `/ledger/profit-loss?branch=${a.b1._id}`, 404);
    });

    test("owner only: a manager and a cashier get 403, no token gets 401", async () => {
        const { ctx, b1 } = await books();
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(ctx, role, b1._id);
            assert.equal((await staff.api.get("/ledger/profit-loss")).status, 403, role);
        }
        assert.equal((await request(app).get("/api/v1/ledger/profit-loss")).status, 401);
    });

    test("another organization's entries are never visible", async () => {
        const a = await books();
        const b = await books();
        await a.sale("2026-03-10T07:00:00Z", 5000);
        await b.sale("2026-03-10T07:00:00Z", 7);
        assert.equal((await pl(a.ctx, "period=month&date=2026-03-15&compare=none")).current.sales, 5000);
        const rb = await pl(b.ctx, "period=month&date=2026-03-15&compare=none");
        assert.equal(rb.current.sales, 7);
        assert.equal(rb.byBranch.reduce((s, x) => s + x.netSales, 0), 7);
    });
});
