// General ledger 3d: GET /ledger/checks, section `period` (salesDocs, plRecon,
// plOld with the bridge), the window, the size guard and the safety rules.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { busyBusiness, id, must } from "./ledgerScenario.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { timeoutError } from "../src/services/ledger/consistency.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { addDays, addMonthsToFirst, localDateString, localMidnight, monthFractions, todayLocal } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import Expense from "../src/Schemas/expense.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import MonthClose from "../src/Schemas/monthClose.js";
import Organization from "../src/Schemas/organization.js";
import Sale from "../src/Schemas/sale.js";
import StockBatch from "../src/Schemas/stockBatch.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const DAY = 86400 * 1000;
/** A busy business that went live 2.2 days ago: today and yesterday are inside the window. */
const live = (opts = {}) => busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false, ...opts });
const PERIOD = ["salesDocs", "plRecon", "plOld"];
/** The scenario cannot sync an offline sale older than 7 days, so an older go-live is set afterwards (the entries and documents are all "now"). */
const goLiveEarlier = async (ctx, days) => {
    const at = new Date(Date.now() - days * DAY);
    await Organization.collection.updateOne({ _id: ctx.org._id }, { $set: { "ledger.startedAt": at, "ledger.startDate": localDateString(at) } });
};

const get = async (ctx, query = "", status = 200) => {
    const res = await ctx.api.get(`/ledger/checks?section=period${query ? `&${query}` : ""}`);
    assert.equal(res.status, status, res.body?.message);
    return status === 200 ? res.body.data : res.body;
};
const byKey = (out) => Object.fromEntries(out.checks.map((c) => [c.key, c]));
const failing = (out) => out.checks.filter((c) => c.status === "fail").map((c) => c.key).sort();
const paisa = (v) => Math.round(v * 100);
const sumBridge = (c) => c.bridge.reduce((s, b) => s + paisa(b.amount), 0);
const acct = (orgId, systemKey) => Account.findOne({ organizationId: orgId, systemKey }).lean();
const bump = async (orgId, postingKey, systemKey, side, amount) => {
    const a = await acct(orgId, systemKey);
    const res = await JournalEntry.collection.updateOne(
        { organizationId: orgId, postingKey, "lines.accountId": a._id },
        { $inc: { [`lines.$.${side}`]: amount } },
    );
    assert.equal(res.matchedCount, 1, `${postingKey} has a ${systemKey} line`);
};

describe("period section on a clean business", () => {
    test("a busy business passes with the exact contract, and the bridge adds up", async () => {
        const biz = await live({ withClose: true });
        const { ctx } = biz;
        const out = await get(ctx);
        assert.equal(out.started, true);
        assert.equal(out.section, "period");
        assert.equal(out.status, "ok");
        assert.equal(out.ok, true);
        assert.ok(Number.isFinite(out.durationMs) && !Number.isNaN(Date.parse(out.ranAt)));
        assert.deepEqual(out.checks.map((c) => c.key), PERIOD);
        // The window: the month clamped to the day after go-live (on the first
        // days of a month that day is in the month before, so nothing is clamped).
        const org = await Organization.findById(ctx.org._id).lean();
        const [monthStart, dayAfter] = [`${todayLocal().slice(0, 7)}-01`, addDays(org.ledger.startDate, 1)];
        assert.deepEqual(out.window, {
            from: dayAfter > monthStart ? dayAfter : monthStart, to: addDays(addMonthsToFirst(monthStart, 1), -1), ...(dayAfter > monthStart ? { clamped: true } : {}),
        });
        assert.equal(out.startDate, org.ledger.startDate);

        const k = byKey(out);
        for (const c of out.checks) {
            assert.equal(c.status, "ok", `${c.key}: ${c.problems.join("; ")}`);
            assert.equal(c.ok, true);
            assert.deepEqual(c.problems, []);
            assert.equal(c.hint, "none");
            for (const f of ["tolerance", "books", "documents", "difference", "rows", "label", "severity"]) assert.ok(f in c, `${c.key}.${f}`);
        }
        assert.equal(k.salesDocs.severity, "error");
        assert.equal(k.plRecon.severity, "error");
        assert.equal(k.plOld.severity, "info");
        assert.equal(k.salesDocs.difference, 0);
        assert.ok(k.salesDocs.books > 0, "there are sales in the window");
        assert.deepEqual(k.salesDocs.counts, { saleEntries: 2, sales: 2, returnEntries: 1, returns: 1 });
        assert.equal(k.salesDocs.rows[0].branchId, id(biz.B1));
        assert.equal(k.salesDocs.rows[0].branchName, biz.B1.name);
        // plRecon: one row per component, labelled by account code.
        assert.deepEqual(k.plRecon.rows.map((r) => r.branchName), ["cogs", "expense:rent", "expense:salary"]);
        assert.ok(k.plRecon.rows.every((r) => r.branchId === null && r.difference === 0));
        assert.deepEqual(k.plRecon.tolerance, { amount: 1, unit: "rupees" });
        // plOld: eight bridge parts, in a fixed order, summing exactly to books - Reports.
        assert.deepEqual(k.plOld.bridge.map((b) => b.code), ["salaryBasis", "stockDifferences", "cashShortOver", "cogsRounding", "frozenMonths", "manualJournal", "badDebts", "unexplained"]);
        assert.equal(sumBridge(k.plOld), paisa(k.plOld.books) - paisa(k.plOld.documents), "the parts add up exactly");
        assert.equal(paisa(k.plOld.difference), paisa(k.plOld.books) - paisa(k.plOld.documents));
        const part = (code) => k.plOld.bridge.find((b) => b.code === code).amount;
        assert.equal(part("unexplained"), 0);
        assert.equal(part("frozenMonths"), 0);
        assert.equal(part("cogsRounding"), 0);
        assert.deepEqual(k.plOld.reports, { source: "live", closedMonths: [] });
    });

    test("salary basis, stock differences and cash short/over each show as their own part", async () => {
        const { ctx } = await live({ withClose: true });
        const out = await get(ctx);
        const plOld = byKey(out).plOld;
        const part = (code) => plOld.bridge.find((b) => b.code === code).amount;

        // The ledger's own figures for the same window.
        const net = async (systemKey) => {
            const a = await acct(ctx.org._id, systemKey);
            const [row] = await JournalEntry.aggregate([
                { $match: { organizationId: ctx.org._id, date: { $gte: localMidnight(out.window.from) } } }, { $unwind: "$lines" }, { $match: { "lines.accountId": a._id } },
                { $group: { _id: null, dr: { $sum: "$lines.debit" }, cr: { $sum: "$lines.credit" } } },
            ]);
            return Math.round(((row?.dr ?? 0) - (row?.cr ?? 0)) * 100) / 100;
        };
        const stock = await net("stock_differences");
        const cash = await net("cash_short_over");
        assert.notEqual(stock, 0, "the scenario has stock differences");
        assert.notEqual(cash, 0, "the day close left a cash difference");
        // A3: the Reports page now has its own Stock lost / Stock found lines, so the part shows only
        // what books and Reports still differ on. Here (adjustments and a transfer shortage) that is 0.
        assert.equal(part("stockDifferences"), 0);
        assert.equal(part("cashShortOver"), -cash);

        // Salary: the books count the 700 paid today; Reports count the share of the month the window covers.
        const w = out.window;
        const monthKey = todayLocal().slice(0, 7);
        const fraction = monthFractions(w.from, addDays(w.to, 1)).find((m) => m.key === monthKey).fraction;
        const reports = Math.round(700 * fraction * 100) / 100;
        assert.equal(part("salaryBasis"), Math.round((reports - 700) * 100) / 100);
        // The first days of a month cover all of it: then both count the full 700.
        assert.equal(part("salaryBasis") < 0, fraction < 1);
        assert.equal(part("unexplained"), 0, "nothing else differs on a clean ledger");
        assert.equal(plOld.status, "ok");
        assert.equal(plOld.severity, "info");
    });

    test("a closed month with a backdated expense shows as frozen closed months", async () => {
        const { ctx, B1 } = await live();
        await goLiveEarlier(ctx, 65);
        const thisMonth = `${todayLocal().slice(0, 7)}-01`;
        const closed = addMonthsToFirst(thisMonth, -1); // the whole previous month, inside the window
        const [year, month] = [Number(closed.slice(0, 4)), Number(closed.slice(5, 7))];
        const q = `period=custom&startDate=${closed}&endDate=${todayLocal()}`;

        const before = byKey(await get(ctx, q)).plOld;
        assert.equal(before.bridge.find((b) => b.code === "frozenMonths").amount, 0);
        assert.deepEqual(before.reports.closedMonths, []);

        // The owner closes the previous month (empty figures), THEN a backdated expense arrives.
        const empty = { totals: { expensesByCategory: {}, salesBeforeReturns: 0, cashSalesBeforeReturns: 0, creditSalesBeforeReturns: 0, discount: 0, cogsBeforeReturns: 0, returnsAmount: 0, returnsCash: 0, returnsCredit: 0, returnsCost: 0, cashRefunds: 0, expenses: 0, salaries: 0, customerPayments: 0, saleCount: 0, unitsSold: 0, returnCount: 0, returnsUnits: 0 } };
        await MonthClose.create({ organizationId: ctx.org._id, year, month, monthKey: closed.slice(0, 7), branchId: null, figures: empty, closedBy: ctx.admin._id });
        // Early in a month the scenario's own offline sale is in the closed month too.
        const frozen = byKey(await get(ctx, q)).plOld.bridge.find((b) => b.code === "frozenMonths").amount;
        must(await ctx.api.post("/expenses", { branchId: id(B1), category: "transport", amount: 777, date: `${closed.slice(0, 7)}-10` }));

        const out = await get(ctx, q);
        const k = byKey(out);
        assert.equal(k.plOld.reports.source, "mixed");
        assert.deepEqual(k.plOld.reports.closedMonths, [closed.slice(0, 7)]);
        const part = (code) => k.plOld.bridge.find((b) => b.code === code).amount;
        assert.equal(part("frozenMonths") - frozen, -777, "in the books, not in the frozen report");
        assert.equal(part("unexplained"), 0);
        assert.equal(sumBridge(k.plOld), paisa(k.plOld.books) - paisa(k.plOld.documents));
        assert.equal(k.plOld.status, "ok", "an explained difference is information, not a warning");
        // The books themselves are right: the same expense is in the ledger and the documents.
        assert.equal(k.plRecon.status, "ok", k.plRecon.problems.join("; "));
        assert.ok(k.plRecon.rows.some((r) => r.branchName === "expense:transport" && r.books === 777));
    });

    test("an unexplained difference turns plOld into a warning with the hint support", async () => {
        const { ctx } = await live();
        // A sales line edited in the books only: the Reports page does not have it.
        const sale = await Sale.findOne({ organizationId: ctx.org._id, paymentType: "cash" }).lean();
        await bump(ctx.org._id, `sale:${sale._id}`, "sales", "credit", 12);
        const out = await get(ctx);
        const k = byKey(out).plOld;
        assert.equal(k.severity, "warn");
        assert.equal(k.status, "fail");
        assert.equal(k.hint, "support");
        assert.equal(k.bridge.find((b) => b.code === "unexplained").amount, 12);
        assert.equal(sumBridge(k), paisa(k.books) - paisa(k.documents));
        assert.equal(out.status, "error", "salesDocs fails too");
        // Within Rs 1 it stays information.
        const { ctx: ctx2 } = await live();
        const sale2 = await Sale.findOne({ organizationId: ctx2.org._id, paymentType: "cash" }).lean();
        await bump(ctx2.org._id, `sale:${sale2._id}`, "sales", "credit", 1);
        const small = byKey(await get(ctx2)).plOld;
        assert.equal(small.severity, "info");
        assert.equal(small.bridge.find((b) => b.code === "unexplained").amount, 1);
    });
});

describe("period section catches a deliberately broken ledger", () => {
    test("an edited line amount: salesDocs fails with the branch row", async () => {
        const { ctx, B1 } = await live();
        const sale = await Sale.findOne({ organizationId: ctx.org._id, paymentType: "cash" }).lean();
        await bump(ctx.org._id, `sale:${sale._id}`, "sales", "credit", 7);
        const out = await get(ctx);
        const k = byKey(out);
        assert.equal(k.salesDocs.status, "fail");
        assert.equal(k.salesDocs.hint, "support", "the counts agree, so a repost would not help");
        assert.equal(k.salesDocs.difference, 7);
        const row = k.salesDocs.rows.find((r) => r.branchId === id(B1));
        assert.equal(row.difference, 7);
        assert.match(k.salesDocs.problems.join(" "), /Net sales of Main Branch/);
        assert.deepEqual(k.salesDocs.counts, { saleEntries: 2, sales: 2, returnEntries: 1, returns: 1 });
        assert.equal(k.plRecon.status, "ok", "the sales line is not a profit line of plRecon");
        assert.equal(out.status, "error");
        assert.equal(out.ok, false);
    });

    test("an edited expense line: plRecon fails and names the component", async () => {
        const { ctx, exp } = await live();
        await bump(ctx.org._id, `exp:${exp._id}:2`, "expense:rent", "debit", 5);
        const k = byKey(await get(ctx));
        assert.equal(k.plRecon.status, "fail");
        assert.equal(k.plRecon.hint, "support");
        const row = k.plRecon.rows.find((r) => r.branchName === "expense:rent");
        assert.equal(row.books, 1205);
        assert.equal(row.documents, 1200);
        assert.match(k.plRecon.problems.join(" "), /expense:rent of Main Branch: books Rs 1205, documents Rs 1200/);
        assert.equal(k.salesDocs.status, "ok");
    });

    test("an edited salary line: plRecon fails on expense:salary", async () => {
        const { ctx } = await live();
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceType: "salary" }).lean();
        await bump(ctx.org._id, entry.postingKey, "expense:salary", "debit", 2);
        const k = byKey(await get(ctx));
        assert.equal(k.plRecon.status, "fail");
        assert.match(k.plRecon.problems.join(" "), /expense:salary/);
    });

    test("the cost of goods tolerance edge: Rs 1.00 passes, Rs 1.01 fails", async () => {
        const run = async (amount) => {
            const { ctx } = await live();
            const sale = await Sale.findOne({ organizationId: ctx.org._id, paymentType: "cash" }).lean();
            await bump(ctx.org._id, `sale:${sale._id}`, "cogs", "debit", amount);
            return byKey(await get(ctx)).plRecon;
        };
        const edge = await run(1);
        assert.equal(edge.status, "ok", edge.problems.join("; "));
        assert.equal(edge.rows.find((r) => r.branchName === "cogs").difference, 1, "the Rs 1 still shows");
        const over = await run(1.01);
        assert.equal(over.status, "fail");
        assert.match(over.problems.join(" "), /cogs of Main Branch/);
        // Everything else has no tolerance: Rs 0.01 on an expense fails.
        const { ctx } = await live();
        const exp = await Expense.findOne({ organizationId: ctx.org._id, category: "rent" }).lean();
        await bump(ctx.org._id, `exp:${exp._id}:2`, "expense:rent", "debit", 0.01);
        assert.equal(byKey(await get(ctx)).plRecon.status, "fail");
    });

    test("a deleted sale entry: salesDocs fails with differing counts and the hint repost; repostMissing fixes it", async () => {
        const biz = await live();
        const { ctx, credit } = biz;
        const del = await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `sale:${credit._id}` });
        assert.equal(del.deletedCount, 1);
        const out = await get(ctx);
        const sd = byKey(out).salesDocs;
        assert.equal(sd.status, "fail");
        assert.equal(sd.hint, "repost");
        assert.deepEqual(sd.counts, { saleEntries: 1, sales: 2, returnEntries: 1, returns: 1 });
        assert.match(sd.problems.join(" "), /1 sale entries for 2 sales/);
        assert.ok(sd.difference < 0, "the books are short");

        const books = await ctx.api.get("/ledger/checks?section=books");
        const failed = books.body.data.checks.filter((c) => c.status === "fail").map((c) => c.key);
        assert.ok(failed.includes("ar") || failed.includes("inventory"), `books fails on ${failed}`);

        const fixed = await repostMissing({ organizationId: ctx.org._id });
        assert.equal(fixed.posted, 1);
        const again = await get(ctx);
        assert.equal(again.status, "ok", failing(again).join(","));
        assert.equal(byKey(again).salesDocs.hint, "none");
        const booksAgain = await ctx.api.get("/ledger/checks?section=books");
        assert.equal(booksAgain.body.data.status, "ok");
    });

    test("a deleted return entry is found by the return count too", async () => {
        const { ctx } = await live();
        const ret = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceType: "return" }).lean();
        await JournalEntry.collection.deleteOne({ _id: ret._id });
        const sd = byKey(await get(ctx)).salesDocs;
        assert.equal(sd.status, "fail");
        assert.equal(sd.hint, "repost");
        assert.equal(sd.counts.returnEntries, 0);
    });
});

describe("the window, the size guard and empty windows", () => {
    test("custom, day and week windows are clamped to the day after go-live", async () => {
        const { ctx } = await live();
        const org = await Organization.findById(ctx.org._id).lean();
        const nextDay = addDays(org.ledger.startDate, 1);
        const today = todayLocal();

        const custom = await get(ctx, `period=custom&startDate=${addDays(today, -30)}&endDate=${today}`);
        assert.deepEqual(custom.window, { from: nextDay, to: today, clamped: true });

        const inside = await get(ctx, `period=custom&startDate=${nextDay}&endDate=${today}`);
        assert.deepEqual(inside.window, { from: nextDay, to: today }, "not clamped when it already starts after go-live");

        const day = await get(ctx, `period=day&date=${today}`);
        assert.deepEqual(day.window, { from: today, to: today });
        assert.equal(day.status, "ok");
        assert.ok(byKey(day).salesDocs.books > 0);

        // A day with no documents: nothing to compare, nothing fails.
        const quiet = await get(ctx, `period=day&date=${nextDay}`);
        assert.equal(quiet.status, "ok");
        assert.equal(byKey(quiet).salesDocs.books, 0);
        assert.deepEqual(byKey(quiet).salesDocs.rows, []);
    });

    test("the go-live day itself and a period wholly before it are skipped with too_early", async () => {
        const { ctx } = await busyBusiness({ withClose: false }); // went live 3 hours ago: today is the go-live day
        const org = await Organization.findById(ctx.org._id).lean();
        const goLive = org.ledger.startDate;
        const cases = [
            [`period=day&date=${goLive}`, "the go-live day"],
            [`period=custom&startDate=${addDays(goLive, -9)}&endDate=${addDays(goLive, -2)}`, "wholly before"],
            [`period=day&date=${addDays(goLive, -400)}`, "long before"],
        ];
        for (const [q, label] of cases) {
            const out = await get(ctx, q);
            assert.equal(out.status, "skipped", label);
            assert.equal(out.reason, "too_early", label);
            assert.equal(out.ok, true);
            assert.equal(out.window.clamped, true);
            assert.equal(out.startDate, goLive);
            assert.deepEqual(out.checks.map((c) => c.key), PERIOD);
            for (const c of out.checks) {
                assert.equal(c.status, "skipped", `${label} ${c.key}`);
                assert.equal(c.reason, "too_early");
                assert.equal(c.ok, true);
                assert.deepEqual(c.problems, []);
                assert.equal(c.books, null);
                assert.deepEqual(c.rows, []);
            }
        }
        // The period after the go-live day runs (and has nothing to compare yet).
        const next = await get(ctx, `period=day&date=${addDays(goLive, 1)}`);
        assert.equal(next.status, "ok");
    });

    test("the size guard narrows the window to the last 7 days, then the last day (injected threshold)", async () => {
        const { ctx, credit } = await live();
        await goLiveEarlier(ctx, 12);
        const org = await Organization.findById(ctx.org._id).lean();
        const today = todayLocal();
        // One sale 10 days ago, the offline sale 2 days ago and one today.
        const old = new Date(Date.now() - 10 * DAY);
        await Sale.collection.updateOne({ _id: new mongoose.Types.ObjectId(credit._id) }, { $set: { createdAt: old } });
        const q = { period: "custom", startDate: addDays(org.ledger.startDate, 1), endDate: today };
        const run = (salesLimit) => runChecksSection({ organizationId: ctx.org._id, section: "period", query: q, salesLimit });

        const whole = await run(15000);
        assert.deepEqual(whole.window, { from: addDays(org.ledger.startDate, 1), to: today });
        assert.equal(whole.window.narrowed, undefined);

        const week = await run(2); // 3 sales in the window, 2 in the last 7 days
        assert.equal(week.window.narrowed, true);
        assert.deepEqual([week.window.from, week.window.to], [addDays(today, -6), today]);

        const one = await run(1); // still 2 in the last 7 days, 1 today
        assert.equal(one.window.narrowed, true);
        assert.deepEqual([one.window.from, one.window.to], [today, today]);
        assert.equal(one.checks.length, 3);

        // The default threshold is 15,000 and the response says what was really used.
        const { SALES_LIMIT } = await import("../src/services/ledger/periodChecks.js");
        assert.equal(SALES_LIMIT, 15000);
    });

    test("a size guard that times out makes every check too_slow, never a 503", async () => {
        const { ctx } = await live();
        const out = await runChecksSection({
            organizationId: ctx.org._id, section: "period", query: {},
            beforeQuery: (name) => { if (name === "salesCount") throw timeoutError(); },
        });
        assert.equal(out.status, "warn");
        assert.equal(out.ok, false);
        assert.ok(out.window.from, "the nominal window is still shown");
        assert.deepEqual(out.checks.map((c) => c.status), ["too_slow", "too_slow", "too_slow"]);
    });
});

describe("too slow, bad input and safety", () => {
    test("a query that times out makes only that check too_slow; the others still return", async () => {
        const { ctx } = await live();
        const out = await runChecksSection({
            organizationId: ctx.org._id, section: "period", query: {},
            beforeQuery: (name) => { if (name === "plRecon.sales") throw timeoutError(); },
        });
        const k = byKey(out);
        assert.equal(k.plRecon.status, "too_slow");
        assert.equal(k.plRecon.ok, false);
        assert.equal(k.plRecon.books, null);
        assert.equal(k.plRecon.hint, "support");
        assert.equal(k.salesDocs.status, "ok");
        assert.equal(k.plOld.status, "ok");
        assert.equal(out.status, "warn");
        assert.equal(out.ok, false);

        const slowOld = await runChecksSection({
            organizationId: ctx.org._id, section: "period", query: {},
            beforeQuery: (name) => { if (name === "plOld.live") throw timeoutError(); },
        });
        assert.equal(byKey(slowOld).plOld.status, "too_slow");
        assert.equal(byKey(slowOld).plOld.severity, "info");
        assert.equal(byKey(slowOld).salesDocs.status, "ok");
    });

    test("the section deadline and a tiny query budget make the checks too_slow", async () => {
        const { ctx } = await live();
        const late = await runChecksSection({ organizationId: ctx.org._id, section: "period", query: {}, deadlineMs: 1 });
        assert.ok(late.checks.every((c) => c.status === "too_slow"));
        const tiny = await runChecksSection({ organizationId: ctx.org._id, section: "period", query: {}, queryMs: 1 });
        assert.ok(tiny.checks.every((c) => c.status === "too_slow"));
    });

    test("bad period, date, startDate and endDate give 400 with errors.<field>, like the P&L", async () => {
        const { ctx } = await live();
        const cases = [
            ["period=decade", "period"],
            ["period=day&date=2026-13-45", "date"],
            ["period=day&date=yesterday", "date"],
            ["period=custom", "startDate"],
            ["period=custom&startDate=nope&endDate=2026-12-01", "startDate"],
            ["period=custom&startDate=2026-12-01&endDate=nope", "endDate"],
            ["period=custom&startDate=2026-12-05&endDate=2026-12-01", "endDate"],
            ["period=custom&startDate=2025-01-01&endDate=2026-12-01", "endDate"],
        ];
        for (const [q, field] of cases) {
            const res = await ctx.api.get(`/ledger/checks?section=period&${q}`);
            assert.equal(res.status, 400, q);
            assert.equal(res.body.code, "VALIDATION_ERROR", q);
            assert.ok(res.body.errors[field], `${q} -> errors.${field}: ${JSON.stringify(res.body.errors)}`);
        }
        // The same for sources, and also before the ledger has started.
        assert.equal((await ctx.api.get("/ledger/checks?section=sources&period=decade")).status, 400);
        const fresh = await seedOrg();
        assert.equal((await fresh.api.get("/ledger/checks?section=period&period=decade")).status, 400);
        // A repeated key is refused too.
        assert.equal((await ctx.api.get("/ledger/checks?section=period&period=day&period=week")).status, 400);
    });

    test("started:false and openingPending, like the other sections", async () => {
        const fresh = await seedOrg();
        assert.deepEqual(await get(fresh), { started: false });
        const { ctx } = await live();
        await Organization.collection.updateOne({ _id: ctx.org._id }, { $set: { "ledger.openingPending": true } });
        assert.deepEqual(await get(ctx), { started: false, openingPending: true });
    });

    test("owner only: a manager and a cashier get 403, no token gets 401", async () => {
        const { ctx, B1 } = await live();
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(ctx, role, B1._id);
            assert.equal((await staff.api.get("/ledger/checks?section=period")).status, 403, role);
        }
        assert.equal((await request(app).get("/api/v1/ledger/checks?section=period")).status, 401);
    });

    test("read only, and another organization's data is never seen", async () => {
        const a = await live();
        const b = await live();
        const sale = await Sale.findOne({ organizationId: a.ctx.org._id, paymentType: "cash" }).lean();
        await bump(a.ctx.org._id, `sale:${sale._id}`, "sales", "credit", 9);

        const count = async () => ({
            entries: await JournalEntry.countDocuments({}), lots: await StockBatch.countDocuments({}),
            accounts: await Account.countDocuments({}), expenses: await Expense.countDocuments({}), sales: await Sale.countDocuments({}),
        });
        const before = await count();
        const outA = await get(a.ctx);
        const outB = await get(b.ctx);
        assert.equal(outA.status, "error");
        assert.equal(outB.status, "ok", "the other business is clean");
        assert.deepEqual(failing(outB), []);
        assert.deepEqual(await count(), before, "nothing was written");
        assert.ok(!JSON.stringify(outA).includes(id(b.ctx.org)));
        assert.ok(!JSON.stringify(outB).includes(id(a.ctx.org)));
    });
});
