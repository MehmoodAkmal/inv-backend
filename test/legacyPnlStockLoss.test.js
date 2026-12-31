// QA Phase 1, step A3 (item 6): the legacy (Reports page) profit & loss gets
// "stock lost" and "stock found" lines, by the same rule as the books:
//   lost  = applied adjustments that remove stock (FIFO cost, by appliedAt, count
//           corrections too) + transfer shortfall at the SENDING branch (by
//           receivedAt) + cost of returns that did not go back on the shelf
//   found = applied adjustments that add stock.
// Net profit = gross - expenses - salaries - lost + found. Closed months read 0
// (their snapshot predates the lines): the Checks bridge part frozenMonths
// absorbs it and `unexplained` stays 0.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, cashSale, staffUser } from "./helpers.js";
import { saleAt, line, cash, M as model } from "./reportFixtures.js";
import { busyBusiness, id, must } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { stockLossByBranch, addTotals, emptyTotals, summaryFrom, profitLossFrom } from "../src/services/reportCore.js";
import { addDays, addMonthsToFirst, localDateString, localMidnight, todayLocal } from "../src/utils/period.js";
import Organization from "../src/Schemas/organization.js";
import MonthClose from "../src/Schemas/monthClose.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const today = () => todayLocal();
const plOf = async (ctx, qs) => {
    const res = await ctx.api.get(`/reports/period/profit-loss?${qs}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body;
};

/**
 * Two branches. Item cost 100 / price 150, 30 in B1, 10 in B2, one sale of 4 in B1.
 *   B1: adjustment -2 damaged (lost 200), +3 found (found 300), a count corrects -1 (lost 100),
 *       transfer of 5 to B2 received 4 (lost 100), a damaged return of 1 (lost 100)
 *   B2: adjustment -1 theft (lost 100)
 * B1 lost 500, found 300; B2 lost 100.
 */
async function shop() {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Second Branch");
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    const other = await createItem(ctx, { costPrice: 20, sellingPrice: 30 });
    await stockIn(ctx, item._id, 30, 100);
    await stockIn(ctx, item._id, 10, 100, B2._id);
    await stockIn(ctx, other._id, 10, 20);
    const sale = must(await ctx.api.post("/sales", cashSale(ctx, item._id, 4)));

    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: item._id, quantityChange: -2, reason: "damaged" }));
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: item._id, quantityChange: 3, reason: "found" }));
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B2), itemId: item._id, quantityChange: -1, reason: "theft" }));

    // A stock count that corrects `other` from 10 to 9 (cost 20, so lost 20 more at B1).
    const count = must(await ctx.api.post("/stock-counts", { branchId: id(B1) }));
    must(await ctx.api.put(`/stock-counts/${count._id}/lines`, [{ itemId: other._id, countedQuantity: 9 }]), 200);
    must(await ctx.api.post(`/stock-counts/${count._id}/submit`, {}), 200);
    must(await ctx.api.post(`/stock-counts/${count._id}/approve`, {}), 200);

    const sent = must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: item._id, quantity: 5 }] }));
    must(await ctx.api.post(`/transfers/${sent._id}/receive`, { items: [{ itemId: item._id, receivedQuantity: 4 }] }), 200);
    must(await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }], reasonCode: "damaged" }));
    return { ctx, B1, B2, item, other, sale };
}
const B1_LOST = 200 + 20 + 100 + 100; // adjustment + count correction + transfer shortage + written-off return = 420
const B1_FOUND = 300;
const B2_LOST = 100;

describe("stockLossByBranch (the shared rule)", () => {
    test("adjustments (counts too), the transfer shortage at the sender and the written-off return, per branch", async () => {
        const { ctx, B1, B2 } = await shop();
        const range = { start: new Date(Date.now() - 86400000), end: new Date(Date.now() + 86400000) };
        const map = await stockLossByBranch(ctx.org._id, null, range);
        assert.deepEqual(map.get(id(B1)), { stockLost: B1_LOST, stockFound: B1_FOUND });
        assert.deepEqual(map.get(id(B2)), { stockLost: B2_LOST, stockFound: 0 });
        const one = await stockLossByBranch(ctx.org._id, B2._id, range);
        assert.deepEqual([...one.keys()], [id(B2)]);
        assert.equal(one.get(id(B2)).stockLost, 100, "the transfer shortage is not the receiver's loss");
    });

    test("a pending or rejected adjustment, a cancelled transfer and a restocked return count for nothing", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx, "Second Branch");
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 10, 100);
        const sale = must(await ctx.api.post("/sales", cashSale(ctx, item._id, 2)));
        must(await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: item._id, quantity: 1 }], reasonCode: "wrongItem" }));
        const t = must(await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(B2), items: [{ itemId: item._id, quantity: 2 }] }));
        must(await ctx.api.post(`/transfers/${t._id}/cancel`, { reason: "no" }), 200);
        const sentOnly = must(await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(B2), items: [{ itemId: item._id, quantity: 1 }] }));
        assert.equal(sentOnly.status, "sent");
        // A pending adjustment: a manager asks for a big removal.
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        await mgr.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: item._id, quantityChange: -1, reason: "damaged" });
        await M("StockAdjustment").updateMany({ organizationId: ctx.org._id }, { $set: { status: "pending", appliedAt: null } });
        const range = { start: new Date(Date.now() - 86400000), end: new Date(Date.now() + 86400000) };
        const map = await stockLossByBranch(ctx.org._id, null, range);
        assert.equal(map.size, 0);
    });

    test("the range is by appliedAt, receivedAt and the return's createdAt (end exclusive)", async () => {
        const { ctx } = await shop();
        const inPast = { start: new Date("2020-01-01"), end: new Date("2020-02-01") };
        assert.equal((await stockLossByBranch(ctx.org._id, null, inPast)).size, 0);
        // Move the adjustment of B2 to an old date: it drops out of today's range.
        await M("StockAdjustment").collection.updateOne(
            { organizationId: ctx.org._id, reason: "theft" }, { $set: { appliedAt: new Date("2020-01-10") } });
        assert.equal((await stockLossByBranch(ctx.org._id, null, inPast)).size, 1);
    });
});

describe("pure figures", () => {
    test("totals add, old snapshots without the fields read 0, net profit includes the stock net", () => {
        const a = { ...emptyTotals(), salesBeforeReturns: 1000, cogsBeforeReturns: 600, stockLost: 50, stockFound: 10 };
        const old = { salesBeforeReturns: 500, cogsBeforeReturns: 300 }; // a snapshot from before A3
        const sum = addTotals(a, old);
        assert.equal(sum.stockLost, 50);
        assert.equal(sum.stockFound, 10);
        const s = summaryFrom(sum);
        assert.equal(s.grossProfit, 600);
        assert.equal(s.stockLost, 50);
        assert.equal(s.stockFound, 10);
        assert.equal(s.netProfit, 560);
        assert.equal(profitLossFrom(sum).stockLost, 50);
        const frozen = summaryFrom(addTotals(emptyTotals(), old));
        assert.equal(frozen.stockLost, 0);
        assert.equal(frozen.netProfit, 200);
    });
});

describe("the legacy reports", () => {
    test("period profit & loss: total and per branch, and the net profit effect", async () => {
        const { ctx, B1, B2 } = await shop();
        const out = await plOf(ctx, `period=month&date=${today()}&compare=none`);
        const t = out.data.total;
        assert.equal(t.stockLost, B1_LOST + B2_LOST);
        assert.equal(t.stockFound, B1_FOUND);
        // Sale of 4 x 150 less the return of 1 x 150; cost 400 less 100 returned.
        assert.equal(t.netSales, 450);
        assert.equal(t.costOfGoods, 300);
        assert.equal(t.grossProfit, 150);
        assert.equal(t.netProfit, 150 - (B1_LOST + B2_LOST) + B1_FOUND);
        const b1 = out.data.branches.find((b) => b.branchId === id(B1));
        const b2 = out.data.branches.find((b) => b.branchId === id(B2));
        assert.equal(b1.stockLost, B1_LOST);
        assert.equal(b1.stockFound, B1_FOUND);
        assert.equal(b1.netProfit, 150 - B1_LOST + B1_FOUND);
        assert.equal(b2.stockLost, B2_LOST);
        assert.equal(b2.netProfit, -B2_LOST);
        const one = await plOf(ctx, `period=month&date=${today()}&branchId=${id(B2)}&compare=none`);
        assert.equal(one.data.total.stockLost, B2_LOST);
    });

    test("business summary has the lines and the same net profit", async () => {
        const { ctx } = await shop();
        const res = await ctx.api.get(`/reports/period/business-summary?period=month&date=${today()}&compare=none`);
        assert.equal(res.status, 200, res.body.message);
        const d = res.body.data;
        assert.equal(d.stockLost, B1_LOST + B2_LOST);
        assert.equal(d.stockFound, B1_FOUND);
        assert.equal(d.netProfit, 150 - (B1_LOST + B2_LOST) + B1_FOUND);
        assert.equal(d.returns.cost, 100, "the return's cost stays a returns figure");
    });

    test("a staff member without profit rights does not see the new lines", async () => {
        const { ctx } = await shop();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.get(`/reports/period/business-summary?period=month&date=${today()}&compare=none`);
        assert.equal(res.status, 200, res.body.message);
        for (const k of ["stockLost", "stockFound", "netProfit"]) assert.equal(k in res.body.data, false, k);
        const pl = await cashier.api.get(`/reports/period/profit-loss?period=month&date=${today()}&compare=none`);
        if (pl.status === 200) for (const k of ["stockLost", "stockFound"]) assert.equal(k in (pl.body.data?.total ?? {}), false, k);
    });

    test("old /reports/profit-loss, branch comparison and comprehensive report have the lines", async () => {
        const { ctx, B1, B2 } = await shop();
        const day = addDays(today(), 1);
        const old = await ctx.api.get(`/reports/profit-loss?startDate=${addDays(today(), -1)}&endDate=${day}`);
        assert.equal(old.status, 200, old.body.message);
        assert.equal(old.body.data.stockLost, B1_LOST + B2_LOST);
        assert.equal(old.body.data.stockFound, B1_FOUND);
        assert.equal(old.body.data.netProfit, 150 - (B1_LOST + B2_LOST) + B1_FOUND);

        const cmp = await ctx.api.get(`/reports/branch-comparison?startDate=${addDays(today(), -1)}&endDate=${day}`);
        assert.equal(cmp.status, 200, cmp.body.message);
        const r1 = cmp.body.data.branches?.find?.((r) => String(r.branchId) === id(B1))
            ?? cmp.body.data.find?.((r) => String(r.branchId) === id(B1));
        assert.ok(r1, "branch row");
        assert.equal(r1.stockLost, B1_LOST);
        assert.equal(r1.netProfit, 150 - B1_LOST + B1_FOUND);

        const full = await ctx.api.get(`/reports/comprehensive?interval=custom&startDate=${addDays(today(), -1)}&endDate=${day}`);
        assert.equal(full.status, 200, full.body.message);
        assert.equal(full.body.data.financials.stockLost, B1_LOST + B2_LOST);
        assert.equal(full.body.data.financials.netProfit, 150 - (B1_LOST + B2_LOST) + B1_FOUND);
        const bb2 = full.body.data.branchBreakdown?.find((b) => b.branchId === id(B2));
        assert.equal(bb2.stockLost, B2_LOST);
        const single = await ctx.api.get(`/reports/comprehensive?interval=custom&startDate=${addDays(today(), -1)}&endDate=${day}&branchId=${id(B2)}`);
        assert.equal(single.body.data.financials.stockLost, B2_LOST);
    });

    test("a day with no stock events reports zero lines and an unchanged net profit", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100);
        must(await ctx.api.post("/sales", cashSale(ctx, item._id, 2)));
        const out = await plOf(ctx, `period=month&date=${today()}&compare=none`);
        assert.equal(out.data.total.stockLost, 0);
        assert.equal(out.data.total.stockFound, 0);
        assert.equal(out.data.total.netProfit, 100);
    });
});

describe("closed months", () => {
    const J = "2026-07";
    async function julyShop() {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 20, 100);
        await saleAt(ctx, cash(ctx.branch, [line(item._id, 2, 150)]), "2026-07-10T07:00:00Z");
        return { ctx, item };
    }
    const adjustAt = async (ctx, item, change, when) => {
        const adj = must(await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: item._id, quantityChange: change, reason: change < 0 ? "damaged" : "found" }));
        await M("StockAdjustment").collection.updateOne({ _id: new mongoose.Types.ObjectId(adj._id) }, { $set: { appliedAt: new Date(when) } });
        return adj;
    };

    test("a loss before the close is stored in the snapshot; a loss backdated after it reads 0", async () => {
        const { ctx, item } = await julyShop();
        await adjustAt(ctx, item, -2, "2026-07-12T07:00:00Z");
        assert.equal((await ctx.api.post("/reports/month-close", { year: 2026, month: 7 })).status, 201);
        const closed = await plOf(ctx, "period=month&date=2026-07-01&compare=none");
        assert.equal(closed.source, "closed");
        assert.equal(closed.data.total.stockLost, 200, "stored from the live figures at close time");
        assert.equal(closed.data.total.netProfit, 300 - 200 - 200);

        // Another loss arrives for July AFTER the close: the frozen month does not see it, a live range does.
        await adjustAt(ctx, item, -1, "2026-07-15T07:00:00Z");
        const again = await plOf(ctx, "period=month&date=2026-07-01&compare=none");
        assert.equal(again.data.total.stockLost, 200);
        const live = await plOf(ctx, "period=custom&startDate=2026-07-02&endDate=2026-07-31&compare=none");
        assert.equal(live.source, "live");
        assert.equal(live.data.total.stockLost, 300);
    });

    test("a snapshot saved before A3 (no fields) reads 0 and the net profit is the old one", async () => {
        const { ctx } = await julyShop();
        const totals = { expensesByCategory: {}, salesBeforeReturns: 300, cashSalesBeforeReturns: 300, creditSalesBeforeReturns: 0, discount: 0, cogsBeforeReturns: 200, returnsAmount: 0, returnsCash: 0, returnsCredit: 0, returnsCost: 0, cashRefunds: 0, expenses: 0, salaries: 0, customerPayments: 0, saleCount: 1, unitsSold: 2, returnCount: 0, returnsUnits: 0 };
        await MonthClose.create({ organizationId: ctx.org._id, year: 2026, month: 7, monthKey: J, branchId: null, figures: { totals }, closedBy: ctx.admin._id });
        const out = await plOf(ctx, "period=month&date=2026-07-01&compare=none");
        assert.equal(out.source, "closed");
        assert.equal(out.data.total.stockLost, 0);
        assert.equal(out.data.total.stockFound, 0);
        assert.equal(out.data.total.netProfit, 100);
    });
});

describe("Checks bridge", () => {
    const DAY = 86400 * 1000;
    const bridge = async (ctx, query = "") => {
        const res = await ctx.api.get(`/ledger/checks?section=period${query ? `&${query}` : ""}`);
        assert.equal(res.status, 200, res.body.message);
        const old = res.body.data.checks.find((c) => c.key === "plOld");
        const part = (code) => old.bridge.find((b) => b.code === code).amount;
        const sum = old.bridge.reduce((s, b) => s + Math.round(b.amount * 100), 0);
        assert.equal(sum, Math.round(old.books * 100) - Math.round(old.documents * 100), "the parts add up exactly");
        return { old, part, data: res.body.data };
    };

    test("busy business: adjustments, a transfer shortage and a written-off return, unexplained 0", async () => {
        const biz = await busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false });
        const { ctx, credit, A } = biz;
        must(await ctx.api.post(`/sales/${credit._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }], reasonCode: "expired" }));
        const { part, old } = await bridge(ctx);
        assert.equal(part("unexplained"), 0);
        assert.equal(part("frozenMonths"), 0);
        assert.equal(part("stockDifferences"), 0, "Reports now show what the books show");
        assert.equal(old.status, "ok");
    });

    test("a loss in a month the Reports page already froze lands in frozenMonths, unexplained stays 0", async () => {
        const biz = await busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false });
        const { ctx, B1, A } = biz;
        // Go-live 65 days ago so last month is inside the window.
        const at = new Date(Date.now() - 65 * DAY);
        await Organization.collection.updateOne({ _id: ctx.org._id }, { $set: { "ledger.startedAt": at, "ledger.startDate": localDateString(at) } });
        const thisMonth = `${todayLocal().slice(0, 7)}-01`;
        const closed = addMonthsToFirst(thisMonth, -1);
        const key = closed.slice(0, 7);
        const q = `period=custom&startDate=${closed}&endDate=${todayLocal()}`;
        const first = await bridge(ctx, q);
        assert.equal(first.part("frozenMonths"), 0);

        // The owner closes last month (empty figures), THEN a backdated loss of 2 x 100 is booked there.
        const empty = { totals: { expensesByCategory: {}, salesBeforeReturns: 0, cashSalesBeforeReturns: 0, creditSalesBeforeReturns: 0, discount: 0, cogsBeforeReturns: 0, returnsAmount: 0, returnsCash: 0, returnsCredit: 0, returnsCost: 0, cashRefunds: 0, expenses: 0, salaries: 0, customerPayments: 0, saleCount: 0, unitsSold: 0, returnCount: 0, returnsUnits: 0 } };
        await MonthClose.create({ organizationId: ctx.org._id, year: Number(key.slice(0, 4)), month: Number(key.slice(5, 7)), monthKey: key, branchId: null, figures: empty, closedBy: ctx.admin._id });
        // Early in a month the scenario's own offline sale is in the closed month too.
        const frozen = (await bridge(ctx, q)).part("frozenMonths");
        const adj = must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: A._id, quantityChange: -2, reason: "lost" }));
        const when = new Date(`${key}-10T07:00:00Z`);
        await M("StockAdjustment").collection.updateOne({ _id: new mongoose.Types.ObjectId(adj._id) }, { $set: { appliedAt: when } });
        await M("JournalEntry").collection.updateOne({ organizationId: ctx.org._id, postingKey: `adj:${adj._id}` }, { $set: { date: when, monthKey: key } });

        const { part, old } = await bridge(ctx, q);
        assert.equal(part("frozenMonths") - frozen, -200, "in the books and in live Reports, not in the frozen month");
        // What the books show on top of Reports (here the offline sale that was short of stock, which is
        // before the narrow default window) is the same as before the loss: the loss is not counted twice.
        assert.equal(part("stockDifferences"), first.part("stockDifferences"));
        assert.equal(part("unexplained"), 0);
        assert.equal(old.status, "ok", "an explained difference is information, not a warning");
        assert.deepEqual(old.reports.closedMonths, [key]);
    });

    test("books checks stay green with a damaged return in the busy business", async () => {
        const biz = await busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false });
        const { ctx, credit, A } = biz;
        must(await ctx.api.post(`/sales/${credit._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }], reasonCode: "damaged" }));
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books" });
        assert.equal(out.ok, true, JSON.stringify(out.checks.filter((c) => !c.ok).map((c) => [c.key, c.problems])));
    });
});
