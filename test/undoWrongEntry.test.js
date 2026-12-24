// Phase 12: undo a wrong customer payment or a wrong stock in
// (plans/phase-12-contract.md). Totals are compared before the wrong entry and
// after its undo, so a report that forgets the undo shows up here.
process.env.LEDGER_STRICT = "1";
process.env.LEDGER_START_DRAIN_MS = "0";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem } from "./helpers.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { busyBusiness } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection, SECTIONS } from "../src/services/ledger/checks.js";
import { checkLedger } from "../src/services/ledger/consistency.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { addDays, addMonthsToFirst, localMidnight, todayLocal } from "../src/utils/period.js";
import { loadReversalShared, reverseStockInLot } from "../src/services/stockReversalService.js";
import { runInTransaction } from "../src/utils/transaction.js";
import Customer from "../src/Schemas/customer.js";
import DayCloseChange from "../src/Schemas/dayCloseChange.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import StockMovement from "../src/Schemas/stockMovement.js";
import Supplier from "../src/Schemas/supplier.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `undo-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code);
};

/** The books of a fresh shop(): what the customer owes and what is owed to the supplier. */
async function start(s, now = new Date(Date.now() - 3600 * 1000)) {
    // Both were there before the books started.
    for (const m of [Customer, Supplier]) {
        await m.collection.updateMany({ organizationId: s.ctx.org._id }, { $set: { createdAt: new Date(now.getTime() - 1000) } });
    }
    return startLedger({ organizationId: s.ctx.org._id, userId: s.ctx.admin._id, now, openingLines: [
        { account: "ar", branchId: s.ctx.branch._id, debit: s.cust.openingBalance, credit: 0 },
        { account: "ap", branchId: null, debit: 0, credit: 500 },
        { account: "opening_balance_equity", branchId: null, debit: 0, credit: s.cust.openingBalance - 500 },
    ] });
}

async function shop({ balance = 1000 } = {}) {
    const ctx = await seedOrg();
    const cust = ok(await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Bilal", openingBalance: balance }), 201);
    const supplier = ok(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 500 }), 201);
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    return { ctx, cust, supplier, item };
}
const pay = async (s, amount, extra = {}) => ok(await s.ctx.api.post("/payments", {
    customerId: id(s.cust), branchId: id(s.ctx.branch), amount, ...extra,
}, key()), 201).entry;
const undoPay = (s, entry, reason = "Typed wrong", headers = {}) => s.ctx.api.post(`/payments/${id(entry)}/reverse`, { reason }, headers);
const buy = async (s, quantity, extra = {}) => ok(await s.ctx.api.post("/stock/add", {
    itemId: id(s.item), branchId: id(s.ctx.branch), quantity, costPrice: 100, ...extra,
}, key()), 201).batch;
const undoBuy = (s, batch, body = {}, headers = {}) => s.ctx.api.post(`/stock/batches/${id(batch)}/reverse`, { reason: "Typed wrong", ...body }, headers);
const check = async (s, batch) => ok(await s.ctx.api.get(`/stock/batches/${id(batch)}/reverse-check`));
const sell = (s, quantity) => s.ctx.api.post("/sales", {
    branchId: id(s.ctx.branch), paymentType: "cash", amountPaid: quantity * 150,
    items: [{ itemId: id(s.item), quantity, sellingPrice: 150 }],
});
const balance = async (s) => (await Customer.findById(id(s.cust)).lean()).currentBalance;
const owed = async (s) => (await Supplier.findById(id(s.supplier)).lean()).currentBalance;
const onHand = async (s) => (await Stock.findOne({ itemId: id(s.item), branchId: id(s.ctx.branch) }).lean())?.quantity ?? 0;

/** Every figure a payment or a stock in moves, from the API. */
async function figures(ctx) {
    const b = id(ctx.branch);
    const today = todayLocal();
    const [close, dash, summary, dues, supplierDues, stock, all, customers, stockList] = await Promise.all([
        `/day-close/expected?branchId=${b}`, "/reports/dashboard-summary", "/reports/period/business-summary?period=month",
        "/reports/period/customer-dues", "/reports/period/supplier-dues", "/reports/period/stock?period=month",
        `/reports/comprehensive?startDate=${today}&endDate=${today}`, "/payments/outstanding", "/stock?paginate=true",
    ].map((p) => ctx.api.get(p)));
    for (const r of [close, dash, summary, dues, supplierDues, stock, all, customers, stockList]) assert.equal(r.status, 200, JSON.stringify(r.body));
    const { onHand: hand, movements: { total: m } } = stock.body.data;
    const { current = summary.body.data } = summary.body.data;
    const net = (f) => m[f].units;
    return {
        cashExpected: close.body.data.expectedCash,
        otherAccountsNet: close.body.data.breakdown.notInDrawer.customerPayments - close.body.data.breakdown.notInDrawer.paymentsUndone,
        till: dash.body.data.today.till.cashInDrawerNow,
        collectedMonth: customers.body.summary.totalCollectedThisMonth,
        outstanding: customers.body.summary.totalOutstanding,
        cashCollected: JSON.stringify(current).match(/"cashCollected":(-?[\d.]+)/)[1],
        netProfit: JSON.stringify(current).match(/"netProfit":(-?[\d.]+)/)[1],
        debtCollected: all.body.data.receivables.debtCollectedInPeriod,
        customerDues: dues.body.data.totalOwed ?? dues.body.data.totals,
        supplierOwed: supplierDues.body.data.totalOwed,
        stockValue: hand.stockValue, stockUnits: hand.units,
        listValue: stockList.body.summary.totalStockValue,
        boughtNet: net("purchased") + net("openingStock") - net("purchaseUndone"),
        boughtValue: m.purchased.value + m.openingStock.value - m.purchaseUndone.value,
    };
}

async function booksAgree(ctx) {
    await assertLedgerInvariants(ctx.org._id);
    const r = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
    assert.deepEqual([r.missing, r.drift, r.ruleErrors], [[], [], []]);
    assert.equal((await checkLedger({ organizationId: ctx.org._id })).ok, true);
}

describe("undo a customer payment", () => {
    test("the answer, both rows, the statement, and every total as if it never happened", async () => {
        const s = await shop();
        await start(s);
        await pay(s, 100);
        const was = await figures(s.ctx);
        const wrong = await pay(s, 500);
        assert.notDeepEqual(await figures(s.ctx), was);

        const d = ok(await undoPay(s, wrong));
        assert.equal(d.currentBalance, 900);
        assert.deepEqual([d.reversal.type, d.reversal.amount, d.reversal.balanceAfter, d.reversal.note], ["payment_reversal", 500, 900, "Typed wrong"]);
        assert.equal(d.reversal.reversesEntryId, id(wrong));
        assert.deepEqual([d.payment._id, d.payment.amount, d.payment.reversalReason, d.payment.reversalEntryId, d.payment.reversedBy],
            [id(wrong), 500, "Typed wrong", d.reversal._id, id(s.ctx.admin)]);
        assert.equal(d.payment.reversedAt, d.reversal.createdAt);
        assert.equal("clientRequestHash" in d.reversal, false);
        assert.deepEqual(await figures(s.ctx), was);

        const day = ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`));
        assert.deepEqual([day.breakdown.customerPaymentsCash, day.breakdown.paymentsUndone, day.detail.paymentsUndoneCount], [600, 500, 1]);
        const dash = ok(await s.ctx.api.get("/reports/dashboard-summary"));
        assert.equal(dash.today.till.paymentsUndone, 500);

        const today = todayLocal();
        const st = ok(await s.ctx.api.get(`/payments/customer/${id(s.cust)}?startDate=${today}&endDate=${today}`));
        assert.equal(st.period.totals.payments, 600);
        assert.equal(st.period.totals.paymentReversals, 500);
        assert.equal(st.period.closingBalance, 900);
        assert.equal(st.entries.find((e) => e._id === id(wrong)).reversedBy.firstName, "Owner");

        await booksAgree(s.ctx);
        const [orig, rev] = await Promise.all([wrong, d.reversal].map((e) => JournalEntry.findOne({ postingKey: `cpay:${id(e)}` }).lean()));
        assert.equal(String(rev.reversalOf), String(orig._id));
        const shown = ok(await s.ctx.api.get(`/ledger/entries/${id(orig)}`));
        assert.match(JSON.stringify(shown), new RegExp(id(rev)), "the original names its reversal");
    });

    test("once only: again, two at once; same key repeats, other details or another record's key are refused", async () => {
        const s = await shop();
        const p1 = await pay(s, 100);
        ok(await undoPay(s, p1));
        refused(await undoPay(s, p1), 409, "ALREADY_REVERSED");

        const p2 = await pay(s, 100);
        const both = await Promise.all([1, 2, 3, 4].map(() => undoPay(s, p2)));
        assert.deepEqual(both.map((r) => r.status).sort(), [200, 409, 409, 409]);

        const p3 = await pay(s, 100);
        const k = key();
        const same = await Promise.all([1, 2, 3].map(() => undoPay(s, p3, "Typed wrong", k)));
        assert.deepEqual(same.map((r) => r.status), [200, 200, 200]);
        assert.equal(new Set(same.map((r) => r.body.data.reversal._id)).size, 1);
        assert.equal(same.filter((r) => r.body.replayed).length, 2);
        assert.equal(same.every((r) => !("clientRequestHash" in r.body.data.reversal)), true);
        refused(await undoPay(s, p3, "Another reason", k), 409, "IDEMPOTENCY_KEY_REUSED");

        // A payment's own key, also one saved before fingerprints existed.
        const pk = key();
        const p4 = ok(await s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.ctx.branch), amount: 10 }, pk), 201).entry;
        refused(await undoPay(s, p4, "Typed wrong", pk), 409, "IDEMPOTENCY_KEY_REUSED");
        await LedgerEntry.collection.updateOne({ _id: new mongoose.Types.ObjectId(id(p4)) }, { $unset: { clientRequestHash: 1 } });
        refused(await undoPay(s, p4, "Typed wrong", pk), 409, "IDEMPOTENCY_KEY_REUSED");
        assert.equal(await balance(s), 990);
        assert.equal(await LedgerEntry.countDocuments({ customerId: id(s.cust), type: "payment_reversal" }), 3);
    });

    test("who and what is refused", async () => {
        const s = await shop();
        const p = await pay(s, 100);
        const other = await shop();
        assert.equal((await undoPay(other, p)).status, 404);
        assert.equal((await undoPay(s, "nonsense")).status, 404);
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(s.ctx, role, s.ctx.branch._id);
            assert.equal((await staff.api.post(`/payments/${id(p)}/reverse`, { reason: "Typed wrong" })).status, 403);
        }
        for (const reason of ["ab", "", "x".repeat(201)]) refused(await undoPay(s, p, reason), 400, "VALIDATION_ERROR");
        const undone = ok(await undoPay(s, p)).reversal;
        refused(await undoPay(s, undone), 400, "NOT_A_PAYMENT");
        assert.equal(await balance(s), 1000);
    });

    test("money paid at the sale is refused, also on old rows; a later payment for that sale is undone", async () => {
        const s = await shop();
        await start(s);
        await buy(s, 10);
        const sale = ok(await s.ctx.api.post("/sales", {
            branchId: id(s.ctx.branch), paymentType: "credit", customerId: id(s.cust), amountPaid: 50,
            items: [{ itemId: id(s.item), quantity: 1, sellingPrice: 150 }],
        }), 201);
        const atSale = await LedgerEntry.findOne({ referenceSaleId: id(sale), type: "payment" }).lean();
        refused(await undoPay(s, atSale), 400, "PAID_AT_SALE");
        await LedgerEntry.collection.updateOne({ _id: atSale._id }, { $unset: { atSale: 1 } });
        refused(await undoPay(s, atSale), 400, "PAID_AT_SALE");
        refused(await undoPay(s, await LedgerEntry.findOne({ referenceSaleId: id(sale), type: "sale" }).lean()), 400, "NOT_A_PAYMENT");
        await LedgerEntry.collection.updateOne({ _id: atSale._id }, { $set: { atSale: true } });

        const later = await pay(s, 60, { referenceSaleId: id(sale) });
        // The reason is the very note that marks money paid at a sale: it must still leave the drawer.
        const d = ok(await undoPay(s, later, "Partial payment at time of sale"));
        assert.equal(d.reversal.referenceSaleId, id(sale));
        assert.equal(ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`)).breakdown.paymentsUndone, 60);
        assert.equal(await balance(s), 1100);
        await booksAgree(s.ctx);
    });

    test("another money account: it leaves that account, not the drawer, even when it is turned off", async () => {
        const s = await shop();
        await start(s);
        const bank = ok(await s.ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }), 201);
        const was = await figures(s.ctx);
        const p = await pay(s, 300, { moneyAccountId: id(bank) });
        ok(await s.ctx.api.delete(`/money-accounts/${id(bank)}`));
        ok(await undoPay(s, p));
        assert.deepEqual(await figures(s.ctx), was);
        assert.equal((await ledgerState(s.ctx.org._id)).total(id(bank)), 0);
        const day = ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`));
        assert.deepEqual([day.breakdown.paymentsUndone, day.breakdown.notInDrawer.paymentsUndone], [0, 300]);
        await booksAgree(s.ctx);
    });

    test("a closed branch keeps its drawer: open it first", async () => {
        const s = await shop();
        const p = await pay(s, 100);
        await mongoose.model("Branch").updateOne({ _id: s.ctx.branch._id }, { $set: { isActive: false } });
        refused(await undoPay(s, p), 400, "BRANCH_CLOSED");
        assert.equal(await balance(s), 900);
    });

    test("an approved day and a closed month never change; it counts today, after today's close as a late change", async () => {
        const s = await shop();
        await start(s, new Date(Date.now() - 70 * 86400000));
        const b = id(s.ctx.branch);
        const lastMonth = addMonthsToFirst(`${todayLocal().slice(0, 7)}-01`, -1);
        const then = new Date(localMidnight(addDays(lastMonth, 9)).getTime() + 12 * 3600 * 1000);
        await buy(s, 5);
        const sale = ok(await sell(s, 1), 201);
        const p = await pay(s, 400);
        // Move the sale and the payment into last month, with their books.
        const at = { $set: { createdAt: then } };
        await mongoose.model("Sale").collection.updateOne({ _id: new mongoose.Types.ObjectId(id(sale)) }, at);
        await LedgerEntry.collection.updateOne({ _id: new mongoose.Types.ObjectId(id(p)) }, at);
        await JournalEntry.collection.updateMany({ sourceId: { $in: [sale, p].map((x) => new mongoose.Types.ObjectId(id(x))) } },
            { $set: { date: then, monthKey: lastMonth.slice(0, 7) } });

        const oldDay = addDays(lastMonth, 9);
        ok(await s.ctx.api.post("/day-close", { branchId: b, date: oldDay, countedCash: 550, openingCash: 0, leftInDrawer: 550 }), 201);
        const [year, month] = lastMonth.split("-").map(Number);
        ok(await s.ctx.api.post("/reports/month-close", { year, month }), 201);
        const frozen = async () => JSON.stringify([
            ok(await s.ctx.api.get(`/day-close?branchId=${b}&month=${lastMonth.slice(0, 7)}`)).closes,
            ok(await s.ctx.api.get(`/reports/period/business-summary?period=month&date=${lastMonth}`)),
            await mongoose.model("MonthClose").find({ organizationId: s.ctx.org._id }).lean(),
            await JournalEntry.find({ organizationId: s.ctx.org._id, monthKey: lastMonth.slice(0, 7) }).sort({ _id: 1 }).lean(),
        ]).replace(/"moneyOwedNow":[\d.]+/g, ""); // what customers owe now is not a figure of that month
        const was = await frozen();

        const today = todayLocal();
        ok(await s.ctx.api.post("/day-close", { branchId: b, date: today, countedCash: 550, openingCash: 550, leftInDrawer: 550 }), 201);
        const d = ok(await undoPay(s, p));
        assert.equal(await frozen(), was);
        assert.equal(d.reversal.afterDayClose, true);
        const [close] = ok(await s.ctx.api.get(`/day-close?branchId=${b}&month=${today.slice(0, 7)}`)).closes;
        assert.equal(close.expectedCash, 550, "today's saved close is not changed");
        assert.equal(close.lateChanges.cashEffect, -400);
        assert.deepEqual([close.lateChanges.items[0].kind, close.lateChanges.items[0].amount], ["payment_reversal", 400]);
        assert.equal(ok(await s.ctx.api.get(`/day-close/expected?branchId=${b}&date=${oldDay}`)).breakdown.customerPaymentsCash, 400);
        const month1 = ok(await s.ctx.api.get("/reports/period/business-summary?period=month"));
        assert.match(JSON.stringify(month1), /"cashCollected":-400/);
        await booksAgree(s.ctx);
    });

    test("at the same moment as a payment, a write-off or a sale on credit: the balance and the rows agree", async () => {
        const s = await shop({ balance: 5000 });
        await start(s);
        await buy(s, 50);
        const ps = [];
        for (let i = 0; i < 3; i += 1) ps.push(await pay(s, 100));
        const results = await Promise.all([
            ...ps.map((p) => undoPay(s, p)),
            s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.ctx.branch), amount: 70 }),
            s.ctx.api.post(`/customers/${id(s.cust)}/write-off`, { amount: 30, reason: "Gave up" }, key()),
            s.ctx.api.post("/sales", { branchId: id(s.ctx.branch), paymentType: "credit", customerId: id(s.cust), amountPaid: 0, items: [{ itemId: id(s.item), quantity: 1, sellingPrice: 150 }] }),
        ]);
        for (const r of results) assert.ok(r.status < 300, JSON.stringify(r.body));
        assert.equal(await balance(s), 5000 - 70 - 30 + 150);
        await booksAgree(s.ctx);
    });

    test("at the same moment as the day close: in its figures or in its late changes, never in neither", async () => {
        // A little later each time, so the undo meets every step of the close.
        for (let i = 0; i < 12; i += 1) {
            const s = await shop();
            const p = await pay(s, 100);
            const b = id(s.ctx.branch);
            const closing = s.ctx.api.post("/day-close", { branchId: b, countedCash: 100, openingCash: 0 });
            const [c, u] = await Promise.all([closing, new Promise((r) => { setTimeout(r, i * 4); }).then(() => undoPay(s, p))]);
            ok(u);
            const close = ok(c, 201);
            const late = await DayCloseChange.countDocuments({ organizationId: s.ctx.org._id, kind: "payment_reversal" });
            const inside = close.breakdown.paymentsUndone === 100;
            assert.equal(Number(inside) + late, 1, `run ${i}: inside ${inside}, late ${late}`);
        }
    });

    test("the rows stay unchangeable apart from the mark", async () => {
        const s = await shop();
        const p = await pay(s, 100);
        const filter = { _id: p._id, type: "payment", reversedAt: { $exists: false } };
        const mark = { reversedAt: new Date(), reversedBy: s.ctx.admin._id, reversalReason: "x", reversalEntryId: new mongoose.Types.ObjectId() };
        const opt = { markReversed: true, timestamps: false };
        for (const [f, u, o] of [
            [filter, { $set: mark }, {}],
            [filter, { $set: { ...mark, amount: 1 } }, opt],
            [filter, { $set: mark, $inc: { amount: 1 } }, opt],
            [filter, { $set: { reversedAt: new Date() } }, opt],
            [filter, { $unset: { reversedAt: 1 } }, opt],
            [{ _id: p._id, type: "payment" }, { $set: mark }, opt],
            [{ ...filter, type: "sale" }, { $set: mark }, opt],
            [{ type: "payment", reversedAt: { $exists: false } }, { $set: mark }, opt],
        ]) await assert.rejects(LedgerEntry.updateOne(f, u, o).exec(), /immutable/);
        await assert.rejects(LedgerEntry.updateMany(filter, { $set: mark }, opt).exec(), /immutable/);
        await assert.rejects(LedgerEntry.findOneAndUpdate(filter, { $set: mark }, opt).exec(), /immutable/);
        assert.equal((await LedgerEntry.findById(p._id).lean()).reversedAt, undefined);
    });
});

describe("undo a stock in", () => {
    test("nothing sold: every total as if it never happened, supplier and books too", async () => {
        const s = await shop();
        await start(s);
        await buy(s, 3);
        const was = await figures(s.ctx);
        const batch = await buy(s, 50, { supplierId: id(s.supplier) });
        assert.notDeepEqual(await figures(s.ctx), was);
        const c = await check(s, batch);
        assert.deepEqual(c, {
            batchId: id(batch), itemName: s.item.name, unit: s.item.unit, received: 50, left: 50, sold: 0, takenBack: 0, costPrice: 100, value: 5000,
            supplier: { _id: id(s.supplier), name: "Wholesaler" }, supplierBalance: 5500, paidAtStockIn: 0, canReverse: true, why: null,
        });
        const d = ok(await undoBuy(s, batch));
        assert.deepEqual([d.reversal.quantity, d.reversal.value, d.supplierBalance, d.stockQuantity], [50, 5000, 500, 3]);
        assert.deepEqual([d.batch.remainingQuantity, d.batch.reversedQuantity, d.batch.status, d.batch.initialQuantity], [0, 50, "depleted", 50]);
        assert.deepEqual(await figures(s.ctx), was);

        const move = await StockMovement.findById(d.reversal._id).lean();
        assert.deepEqual([move.type, move.quantity, move.previousQuantity, move.newQuantity, move.value, move.note], ["purchase_reversal", 50, 53, 3, 5000, "Typed wrong"]);
        const [row] = ok(await s.ctx.api.get(`/suppliers/${id(s.supplier)}/ledger`)).entries;
        assert.deepEqual([row.type, row.amount, row.balanceAfter, row.refId], ["purchase_reversal", 5000, 500, id(batch)]);
        assert.equal(new Date(row.createdAt).getTime(), move.createdAt.getTime(), "rows of one undo share their time");
        await booksAgree(s.ctx);
        refused(await undoBuy(s, batch), 409, "ALREADY_REVERSED");
        assert.equal((await check(s, batch)).why, "ALREADY_REVERSED");
    });

    test("partly sold, moved to another branch and counted down: only what is left; the cost of the sale stays", async () => {
        const s = await shop();
        const B2 = await addBranch(s.ctx);
        await start(s);
        const batch = await buy(s, 50, { supplierId: id(s.supplier) });
        const sale = ok(await sell(s, 10), 201);
        ok(await s.ctx.api.post("/transfers", { fromBranchId: id(s.ctx.branch), toBranchId: id(B2), items: [{ itemId: id(s.item), quantity: 5 }] }), 201);
        const count = ok(await s.ctx.api.post("/stock-counts", { branchId: id(s.ctx.branch) }), 201);
        ok(await s.ctx.api.put(`/stock-counts/${id(count)}/lines`, { lines: [{ itemId: id(s.item), countedQuantity: 32 }] }));
        ok(await s.ctx.api.post(`/stock-counts/${id(count)}/submit`, {}));
        ok(await s.ctx.api.post(`/stock-counts/${id(count)}/approve`, {}));

        const c = await check(s, batch);
        assert.deepEqual([c.received, c.left, c.sold, c.value], [50, 32, 18, 3200]);
        const profit = (await figures(s.ctx)).netProfit;
        const saleWas = JSON.stringify(await mongoose.model("Sale").findById(id(sale)).lean());
        const d = ok(await undoBuy(s, batch, { quantity: 40 }));
        assert.deepEqual([d.reversal.quantity, d.stockQuantity, d.supplierBalance], [32, 0, 500 + 5000 - 3200]);
        assert.equal(JSON.stringify(await mongoose.model("Sale").findById(id(sale)).lean()), saleWas);
        assert.equal((await figures(s.ctx)).netProfit, profit);
        await booksAgree(s.ctx);
    });

    test("already paid: an advance, and no cash moves anywhere", async () => {
        const s = await shop();
        await start(s);
        ok(await s.ctx.api.post(`/suppliers/${id(s.supplier)}/payments`, { amount: 500, branchId: id(s.ctx.branch) }), 201);
        const batch = await buy(s, 10, { supplierId: id(s.supplier), paidAmount: 1000 });
        const cash = (await figures(s.ctx)).cashExpected;
        assert.equal((await check(s, batch)).paidAtStockIn, 1000);
        const d = ok(await undoBuy(s, batch));
        assert.equal(d.supplierBalance, -1000);
        assert.equal((await figures(s.ctx)).cashExpected, cash);
        assert.equal(ok(await s.ctx.api.get("/reports/period/supplier-dues")).totalAdvance, 1000);
        await booksAgree(s.ctx);
    });

    test("no supplier, paid from an account: the account keeps its figure, the owner's capital takes it", async () => {
        const s = await shop();
        await start(s);
        const bank = ok(await s.ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }), 201);
        const batch = await buy(s, 2, { paidFromAccountId: id(bank) });
        assert.equal((await check(s, batch)).paidAtStockIn, 200);
        assert.equal(ok(await undoBuy(s, batch)).supplierBalance, null);
        const st = await ledgerState(s.ctx.org._id);
        assert.deepEqual([st.total(id(bank)), st.total("owner_capital"), st.total("inventory")], [-20000, 20000, 0]);
        await booksAgree(s.ctx);
    });

    test("decimals in parts add up to exactly what came in; whole units need whole numbers", async () => {
        const s = await shop();
        s.item = await createItem(s.ctx, { unit: "kg", costPrice: 33.33, sellingPrice: 50 });
        await start(s);
        const batch = await buy(s, 1.005, { costPrice: 33.33, supplierId: id(s.supplier) });
        const came = await owed(s) - 500;
        let back = 0;
        for (const quantity of [0.1, 0.335, 0.335]) back += ok(await undoBuy(s, batch, { quantity })).reversal.value;
        assert.equal((await check(s, batch)).left, 0.235);
        back += ok(await undoBuy(s, batch)).reversal.value;
        assert.equal(Math.round(back * 100), Math.round(came * 100));
        assert.equal(await owed(s), 500);
        assert.equal(await onHand(s), 0);
        await booksAgree(s.ctx);

        const piece = await shop();
        const b2 = await buy(piece, 5);
        const res = await undoBuy(piece, b2, { quantity: 1.5 });
        refused(res, 400, "VALIDATION_ERROR");
        assert.ok(res.body.errors.quantity);
    });

    test("which lots: opening stock yes; transfer, return and correction lots no; nothing left; another shop", async () => {
        const s = await shop();
        const B2 = await addBranch(s.ctx);
        const opening = await buy(s, 4, { opening: true, batchNumber: "TRF-MINE" });
        const sale = ok(await sell(s, 1), 201);
        ok(await s.ctx.api.post(`/sales/${id(sale)}/returns`, { items: [{ itemId: id(s.item), quantity: 1 }] }), 201);
        const t = ok(await s.ctx.api.post("/transfers", { fromBranchId: id(s.ctx.branch), toBranchId: id(B2), items: [{ itemId: id(s.item), quantity: 1 }] }), 201);
        ok(await s.ctx.api.post(`/transfers/${id(t)}/receive`, {}));
        ok(await s.ctx.api.post("/stock/adjustments", { branchId: id(s.ctx.branch), itemId: id(s.item), quantityChange: 2, reason: "found" }), 201);
        const lots = await StockBatch.find({ itemId: id(s.item), _id: { $ne: opening._id } }).lean();
        assert.equal(lots.length, 3);
        for (const lot of lots) {
            assert.equal((await check(s, lot)).why, "NOT_A_STOCK_IN");
            refused(await undoBuy(s, lot), 400, "NOT_A_STOCK_IN");
        }
        assert.equal((await undoBuy(await shop(), opening)).status, 404);
        assert.equal((await s.ctx.api.get("/stock/batches/nonsense/reverse-check")).status, 404);
        const m = await staffUser(s.ctx, "manager", s.ctx.branch._id);
        assert.equal((await m.api.post(`/stock/batches/${id(opening)}/reverse`, { reason: "Typed wrong" })).status, 403);
        assert.equal((await m.api.get(`/stock/batches/${id(opening)}/reverse-check`)).status, 403);
        ok(await undoBuy(s, opening));

        const gone = await shop();
        const sold = await buy(gone, 1);
        ok(await sell(gone, 1), 201);
        refused(await undoBuy(gone, sold), 409, "NOTHING_LEFT");
    });

    test("a cashier does not see the value taken back", async () => {
        const s = await shop();
        ok(await undoBuy(s, await buy(s, 5), { quantity: 2 }));
        const c = await staffUser(s.ctx, "cashier", s.ctx.branch._id);
        const seen = JSON.stringify([ok(await c.api.get("/stock/batches")), ok(await c.api.get("/stock/movements"))]);
        assert.match(seen, /purchase_reversal/);
        assert.doesNotMatch(seen, /"value"|"costPrice"/);
    });

    test("two at once, one key, and sales from the same lot at the same moment", async () => {
        const s = await shop();
        await start(s);
        const b1 = await buy(s, 10, { supplierId: id(s.supplier) });
        const both = await Promise.all([undoBuy(s, b1), undoBuy(s, b1), undoBuy(s, b1)]);
        assert.deepEqual(both.map((r) => r.status).sort(), [200, 409, 409]);

        const b2 = await buy(s, 10, { supplierId: id(s.supplier) });
        const k = key();
        const same = await Promise.all([1, 2, 3].map(() => undoBuy(s, b2, { quantity: 4 }, k)));
        assert.deepEqual(same.map((r) => r.status), [200, 200, 200]);
        assert.equal(same.filter((r) => r.body.replayed).length, 2);
        assert.equal(await onHand(s), 6);
        refused(await undoBuy(s, b2, { quantity: 5 }, k), 409, "IDEMPOTENCY_KEY_REUSED");

        const mixed = await Promise.all([sell(s, 1), undoBuy(s, b2), sell(s, 1), sell(s, 1)]);
        const sold = mixed.filter((r) => r.status === 201).length;
        assert.equal(mixed[1].status, 200);
        assert.equal(mixed[1].body.data.reversal.quantity + sold, 6);
        assert.equal(await onHand(s), 0);
        const lot = await StockBatch.findById(id(b2)).lean();
        assert.equal(lot.remainingQuantity, 0);
        assert.equal(lot.reversedQuantity + sold, 10);
        await booksAgree(s.ctx);
    });

    describe("stock counts: an undo corrects the entry, no goods moved", () => {
        const T = "/stock-counts";
        const openCount = async (s) => id(ok(await s.ctx.api.post(T, { branchId: id(s.ctx.branch) }), 201));
        const enter = async (s, c, countedQuantity, first = 0) => ok(await s.ctx.api.put(`${T}/${c}/lines`, {
            lines: [{ itemId: id(s.item), countedQuantity, secondsSinceFirstEdit: first, secondsSinceLastEdit: 0 }],
        }));
        const submit = async (s, c) => ok(await s.ctx.api.post(`${T}/${c}/submit`, {}));
        const approve = async (s, c) => ok(await s.ctx.api.post(`${T}/${c}/approve`, {}));
        const saved = async (c) => (await mongoose.model("StockCount").findById(c).lean()).lines[0];
        const pause = () => new Promise((r) => { setTimeout(r, 15); });

        // 20 on the shelf. "50 typed, really 5" leaves 25 there once 45 are taken back.
        for (const opening of [false, true]) {
            for (const when of ["before Submit", "before Approve"]) {
                test(`wrong ${opening ? "opening stock" : "stock in"} before the count, undone in part ${when}`, async () => {
                    const s = await shop();
                    await buy(s, 20);
                    const wrong = await buy(s, 50, { opening });
                    const c = await openCount(s);
                    await pause();
                    await enter(s, c, 25);
                    await pause();
                    if (when === "before Submit") ok(await undoBuy(s, wrong, { quantity: 45 }));
                    await submit(s, c);
                    if (when === "before Approve") ok(await undoBuy(s, wrong, { quantity: 45 }));
                    await approve(s, c);
                    assert.equal(await onHand(s), 25);
                    const line = await saved(c);
                    assert.deepEqual([line.difference, line.movedAfterCount, line.countAgain], [0, 0, false]);
                });
            }
        }

        test("wrong stock in before the count, undone after Approve: the count stays, only what is left goes", async () => {
            const s = await shop();
            const wrong = await buy(s, 50);
            const c = await openCount(s);
            await enter(s, c, 5);
            await submit(s, c);
            await approve(s, c);
            assert.equal(await onHand(s), 5);
            const was = JSON.stringify(await saved(c));
            assert.deepEqual([(await check(s, wrong)).left, (await check(s, wrong)).sold], [5, 45]);
            assert.equal(ok(await undoBuy(s, wrong)).reversal.quantity, 5);
            assert.equal(await onHand(s), 0);
            assert.equal(JSON.stringify(await saved(c)), was);
        });

        for (const [quantity, shelf] of [[undefined, 20], [45, 25]]) {
            test(`stock in after counting, undone ${quantity ? "in part" : "completely"} before Approve`, async () => {
                const s = await shop();
                await buy(s, 20);
                const c = await openCount(s);
                await enter(s, c, 20);
                await pause();
                const wrong = await buy(s, 50);
                await submit(s, c);
                ok(await undoBuy(s, wrong, quantity ? { quantity } : {}));
                await approve(s, c);
                assert.equal(await onHand(s), shelf);
                assert.deepEqual([(await saved(c)).movedAfterCount, (await saved(c)).difference], [shelf - 20, 0]);
            });
        }

        test("undone between the first and the last edit: no \"count again\" because of it; a real sale still asks", async () => {
            const s = await shop();
            await buy(s, 20);
            const wrong = await buy(s, 50);
            const c = await openCount(s);
            // The count was started a while ago, so its first edit is before the undo.
            await mongoose.model("StockCount").collection.updateOne({ _id: new mongoose.Types.ObjectId(c) }, { $set: { createdAt: new Date(Date.now() - 60000) } });
            for (const m of [StockBatch, StockMovement]) {
                await m.collection.updateMany({ itemId: new mongoose.Types.ObjectId(id(s.item)) }, { $set: { createdAt: new Date(Date.now() - 120000) } });
            }
            const during = await buy(s, 7);
            ok(await undoBuy(s, wrong));
            ok(await undoBuy(s, during));
            await pause();
            await enter(s, c, 20, 30);
            await submit(s, c);
            assert.deepEqual([(await saved(c)).countAgain, (await saved(c)).difference], [false, 0]);

            const c2 = await openCount(s);
            await mongoose.model("StockCount").collection.updateOne({ _id: new mongoose.Types.ObjectId(c2) }, { $set: { createdAt: new Date(Date.now() - 60000) } });
            ok(await sell(s, 1), 201);
            await pause();
            await enter(s, c2, 19, 30);
            await submit(s, c2);
            assert.equal((await saved(c2)).countAgain, true);
        });

        test("the stock in is older than the window the count reads", async () => {
            const s = await shop();
            const wrong = await buy(s, 50);
            const old = { $set: { createdAt: new Date(Date.now() - 10 * 86400000) } };
            const lotId = new mongoose.Types.ObjectId(id(wrong));
            await StockBatch.collection.updateOne({ _id: lotId }, old);
            await StockMovement.collection.updateOne({ refId: lotId }, old);
            const c = await openCount(s);
            await enter(s, c, 5);
            await pause();
            await submit(s, c);
            ok(await undoBuy(s, wrong, { quantity: 45 }));
            await approve(s, c);
            assert.equal(await onHand(s), 5);
        });
    });

    test("the core undoes several lots in one transaction, with shared reads and one time", async () => {
        const s = await shop();
        await start(s);
        const lots = [await buy(s, 5, { supplierId: id(s.supplier) }), await buy(s, 7, { supplierId: id(s.supplier) })];
        const organizationId = s.ctx.org._id;
        const at = new Date();
        await runInTransaction(async (session) => {
            const shared = await loadReversalShared(session, { organizationId, branchId: s.ctx.branch._id, supplierId: s.supplier._id, at });
            for (const l of lots) {
                const batch = await StockBatch.findById(id(l)).session(session).lean();
                await reverseStockInLot(session, { batch, reason: "Wrong bill", userId: s.ctx.admin._id, at, shared });
            }
        });
        assert.equal(await SupplierLedger.countDocuments({ organizationId, type: "purchase_reversal", createdAt: at }), 2);
        assert.equal(await owed(s), 500);
        await booksAgree(s.ctx);
    });
});

describe("the books", () => {
    test("a busy shop: both undos, invariants and Checks agree", async () => {
        const b = await busyBusiness();
        const s = { ctx: b.ctx, cust: b.cust, item: b.C };
        const organizationId = b.ctx.org._id;
        const p = await LedgerEntry.findOne({ organizationId, type: "payment", atSale: { $ne: true } }).lean();
        ok(await undoPay(s, p));
        for (const lot of await StockBatch.find({ organizationId, supplierId: b.supplier._id }).lean()) ok(await undoBuy(s, lot));
        await booksAgree(b.ctx);
        for (const section of SECTIONS) {
            const out = await runChecksSection({ organizationId, section, query: { period: "month" } });
            for (const c of out.checks) if (c.severity === "error") assert.notEqual(c.ok, false, `${section}.${c.key}: ${c.problems}`);
        }
    });

    test("not started: balances and stock only. Started after the original: only the undo is posted", async () => {
        const s = await shop();
        const p1 = await pay(s, 100);
        const b1 = await buy(s, 5, { supplierId: id(s.supplier) });
        ok(await undoPay(s, p1));
        ok(await undoBuy(s, b1));
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id }), 0);

        const p2 = await pay(s, 200);
        const b2 = await buy(s, 8, { supplierId: id(s.supplier) });
        const proposal = ok(await s.ctx.api.get("/ledger/opening-proposal"));
        ok(await s.ctx.api.post("/ledger/start", {
            proposalHash: proposal.proposalHash, confirm: true,
            amounts: proposal.typedAccounts.map((a) => ({ accountId: a.accountId, amount: 0 })),
        }, key()), 201);
        const rev = ok(await undoPay(s, p2)).reversal;
        ok(await undoBuy(s, b2));
        const entry = await JournalEntry.findOne({ postingKey: `cpay:${rev._id}` }).lean();
        assert.equal(entry.reversalOf, undefined);
        await booksAgree(s.ctx);
    });

    test("posting was off: ledger:repost-missing posts the undo and links it to its payment", async () => {
        for (const offForPaymentToo of [true, false]) {
            const s = await shop();
            await start(s);
            const off = () => { process.env.LEDGER_POSTING = "off"; };
            let p; let rev; let batch;
            try {
                if (offForPaymentToo) off();
                p = await pay(s, 250);
                batch = await buy(s, 6, { supplierId: id(s.supplier), paidAmount: 100 });
                off();
                rev = ok(await undoPay(s, p)).reversal;
                ok(await undoBuy(s, batch, { quantity: 2 }));
                ok(await undoBuy(s, batch));
            } finally { delete process.env.LEDGER_POSTING; }
            const r = await repostMissing({ organizationId: s.ctx.org._id });
            assert.deepEqual(r.missingByType, offForPaymentToo
                ? { customer_payment: 2, stock_in: 1, stock_in_undone: 2 } : { customer_payment: 1, stock_in_undone: 2 });
            const [a, z] = await Promise.all([p, rev].map((e) => JournalEntry.findOne({ postingKey: `cpay:${id(e)}` }).lean()));
            assert.equal(String(z.reversalOf), String(a._id));
            await booksAgree(s.ctx);
        }
    });
});
