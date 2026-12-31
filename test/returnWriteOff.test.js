// QA Phase 1, step A3 (item 3): a damaged or expired return is NOT put back on
// the shelf. restock (boolean) and reasonCode on the return body; default false
// for damaged / expired, true otherwise. Stock, movements, the books
// (Dr Stock differences / Cr COGS) and repost stay exact.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, cashSale } from "./helpers.js";
import { busyBusiness, id, must } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { isLossReason } from "../src/services/returnService.js";
import { returnDraft } from "../src/services/ledger/rules.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
let n = 0;
const key = () => ({ "Idempotency-Key": `writeoff-${Date.now()}-${++n}` });
const qtyOf = async (ctx, itemId, branchId = ctx.branch._id) =>
    (await M("Stock").findOne({ organizationId: ctx.org._id, branchId, itemId }).lean())?.quantity ?? 0;

/** An org with item (cost 100, price 150), 5 in stock, a cash sale of 3. */
async function setup() {
    const ctx = await seedOrg();
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, item._id, 5, 100);
    const sale = must(await ctx.api.post("/sales", cashSale(ctx, item._id, 3)));
    return { ctx, item, sale };
}
const ret = (ctx, sale, item, body, qty = 1) =>
    ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: item._id, quantity: qty }], ...body });

describe("isLossReason", () => {
    test("damaged and expired as a code or the old label, any case", () => {
        for (const v of ["damaged", "Damaged", "EXPIRED", " expired ", "Expired"]) assert.equal(isLossReason(v), true, v);
        for (const v of ["wrongItem", "Wrong item", "Not needed", "Other", "", null, undefined]) assert.equal(isLossReason(v), false, String(v));
    });
});

describe("default by reason", () => {
    test("old English label Damaged: nothing goes back, the cost is written off", async () => {
        const { ctx, item, sale } = await setup();
        assert.equal(await qtyOf(ctx, item._id), 2);
        const batchesBefore = await M("StockBatch").countDocuments({ organizationId: ctx.org._id });
        const movesBefore = await M("StockMovement").countDocuments({ organizationId: ctx.org._id, type: "sale_return" });

        const r = must(await ret(ctx, sale, item, { reason: "Damaged" }));
        assert.equal(r.restocked, false);
        assert.equal(r.writtenOffCost, 100);
        assert.equal(r.totalCost, 100, "totalCost stays right");
        assert.equal(r.items[0].costValue, 100);
        assert.deepEqual(r.items[0].batchAllocations, []);
        assert.equal(r.totalRefund, 150, "the money side is unchanged");
        assert.equal(r.cashRefund, 150);

        assert.equal(await qtyOf(ctx, item._id), 2, "stock did not move");
        assert.equal(await M("StockBatch").countDocuments({ organizationId: ctx.org._id }), batchesBefore, "no stock lot");
        assert.equal(await M("StockMovement").countDocuments({ organizationId: ctx.org._id, type: "sale_return" }), movesBefore, "no movement");
        const doc = await M("Sale").findById(sale._id).lean();
        assert.equal(doc.returnedAmount, 150);
        assert.equal(doc.items[0].returnedQuantity, 1);
    });

    test("reasonCode damaged and expired are written off, case-insensitive on the label", async () => {
        const { ctx, item, sale } = await setup();
        const a = must(await ret(ctx, sale, item, { reasonCode: "damaged", reason: "Damaged" }));
        const b = must(await ret(ctx, sale, item, { reasonCode: "expired" }));
        const c = must(await ret(ctx, sale, item, { reason: "EXPIRED" }));
        for (const r of [a, b, c]) { assert.equal(r.restocked, false); assert.equal(r.writtenOffCost, 100); }
        assert.equal(a.reasonCode, "damaged");
        assert.equal(b.reasonCode, "expired");
        assert.equal(c.reasonCode, undefined);
        assert.equal(await qtyOf(ctx, item._id), 2);
    });

    test("wrong item, not needed, other and no reason go back on the shelf as before", async () => {
        const { ctx, item, sale } = await setup();
        const a = must(await ret(ctx, sale, item, { reasonCode: "wrongItem", reason: "Wrong item" }));
        assert.equal(a.restocked, undefined, "no field on a restocked return");
        assert.equal(a.writtenOffCost, undefined);
        assert.equal(a.items[0].batchAllocations.length, 1);
        assert.equal(await qtyOf(ctx, item._id), 3);
        must(await ret(ctx, sale, item, {}));
        assert.equal(await qtyOf(ctx, item._id), 4);
        assert.equal(await M("StockMovement").countDocuments({ organizationId: ctx.org._id, type: "sale_return" }), 2);
    });

    test("an unknown reasonCode is a validation error", async () => {
        const { ctx, item, sale } = await setup();
        const res = await ret(ctx, sale, item, { reasonCode: "broken" });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.ok(res.body.errors.reasonCode);
    });
});

describe("explicit restock wins", () => {
    test("damaged with restock:true goes back; wrong item with restock:false is written off", async () => {
        const { ctx, item, sale } = await setup();
        const back = must(await ret(ctx, sale, item, { reasonCode: "damaged", restock: true }));
        assert.equal(back.restocked, undefined);
        assert.equal(await qtyOf(ctx, item._id), 3);
        const off = must(await ret(ctx, sale, item, { reasonCode: "wrongItem", restock: false }));
        assert.equal(off.restocked, false);
        assert.equal(off.writtenOffCost, 100);
        assert.equal(await qtyOf(ctx, item._id), 3);
    });

    test("a later return of the same line mixes restocked and written-off returns", async () => {
        const { ctx, item, sale } = await setup();
        const first = must(await ret(ctx, sale, item, { reason: "Damaged" }, 2));
        const second = must(await ret(ctx, sale, item, { reason: "Other" }, 1));
        assert.equal(first.writtenOffCost, 200);
        assert.equal(second.restocked, undefined);
        assert.equal(await qtyOf(ctx, item._id), 3);
        const doc = await M("Sale").findById(sale._id).lean();
        assert.equal(doc.returnStatus, "full");
        const tooMany = await ret(ctx, sale, item, {});
        assert.equal(tooMany.status, 400);
    });

    test("the cost of a written-off return follows the FIFO lot the sale used", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 2, 100);
        await stockIn(ctx, item._id, 2, 120);
        const sale = must(await ctx.api.post("/sales", cashSale(ctx, item._id, 3)));
        // Sale used 2 x 100 and 1 x 120. Newest allocation comes back first.
        const r = must(await ret(ctx, sale, item, { reasonCode: "damaged" }, 2));
        assert.equal(r.writtenOffCost, 220);
        assert.equal(r.totalCost, 220);
    });

    test("an old client (no new fields, plain reason text) behaves as before", async () => {
        const { ctx, item, sale } = await setup();
        const r = must(await ret(ctx, sale, item, { reason: "Customer changed mind", note: "x" }));
        assert.equal(r.restocked, undefined);
        assert.equal(await qtyOf(ctx, item._id), 3);
    });

    test("an old return document without the field counts as restocked in the books rule", () => {
        const base = {
            branchId: "b1", subtotal: 150, totalRefund: 150, creditApplied: 0, cashRefund: 150, totalCost: 100,
            createdAt: new Date(), _id: "r1", createdBy: "u1",
        };
        const accounts = (d) => d.lines.map((l) => `${l.account}:${l.debit}/${l.credit}`);
        const money = { moneyAccountId: null, branchId: "b1" };
        const old = returnDraft({ saleReturn: base, customer: null, money });
        const off = returnDraft({ saleReturn: { ...base, restocked: false }, customer: null, money });
        assert.ok(JSON.stringify(old.lines).includes("inventory"));
        assert.ok(!JSON.stringify(old.lines).includes("stock_differences"));
        assert.ok(JSON.stringify(off.lines).includes("stock_differences"));
        assert.ok(!JSON.stringify(off.lines).includes("inventory"));
        assert.equal(old.postingKey, off.postingKey);
        assert.equal(accounts(old).length, accounts(off).length);
    });
});

describe("money and replay", () => {
    test("a credit sale settles the customer balance exactly as a restocked return would", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 5, 100);
        const cust = must(await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Kamran", openingBalance: 0 }));
        const sale = must(await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id, amountPaid: 0,
            items: [{ itemId: item._id, quantity: 2, sellingPrice: 150 }],
        }));
        const r = must(await ret(ctx, sale, item, { reasonCode: "damaged" }));
        assert.equal(r.creditApplied, 150);
        assert.equal(r.cashRefund, 0);
        const c = await M("Customer").findById(cust._id).lean();
        assert.equal(c.currentBalance, 150);
        assert.equal(await qtyOf(ctx, item._id), 3, "5 - 2 sold, nothing came back");
    });

    test("the same Idempotency-Key returns the same return and writes off once", async () => {
        const { ctx, item, sale } = await setup();
        const k = key();
        const body = { items: [{ itemId: item._id, quantity: 1 }], reasonCode: "damaged" };
        const one = await ctx.api.post(`/sales/${sale._id}/returns`, body, k);
        const two = await ctx.api.post(`/sales/${sale._id}/returns`, body, k);
        assert.equal(one.status, 201);
        assert.equal(two.status, 200);
        assert.equal(two.body.data._id, one.body.data._id);
        assert.equal(await M("SaleReturn").countDocuments({ organizationId: ctx.org._id, restocked: false }), 1);
        assert.equal(await qtyOf(ctx, item._id), 2);
    });

    test("GET returns of the sale shows restocked and writtenOffCost", async () => {
        const { ctx, item, sale } = await setup();
        must(await ret(ctx, sale, item, { reasonCode: "expired" }));
        const list = must(await ctx.api.get(`/sales/${sale._id}/returns`), 200);
        assert.equal(list[0].restocked, false);
        assert.equal(list[0].writtenOffCost, 100);
        assert.equal(list[0].reasonCode, "expired");
    });
});

/** The books checks (balanced, inventory = batches, AR, AP, transit...) all pass. */
async function booksGreen(ctx) {
    const out = await runChecksSection({ organizationId: ctx.org._id, section: "books" });
    assert.equal(out.ok, true, JSON.stringify(out.checks.filter((c) => !c.ok).map((c) => [c.key, c.problems])));
}

describe("the books", () => {
    /** Ledger started `agoMs` ago, 10 in stock, a cash sale of 3. */
    async function started({ agoMs = 3 * 3600 * 1000 } = {}) {
        const ctx = await seedOrg();
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - agoMs),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 5000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 5000 },
            ],
        });
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 10, 100);
        const sale = must(await ctx.api.post("/sales", cashSale(ctx, item._id, 3)));
        return { ctx, item, sale };
    }
    const entryOf = async (ctx, returnId) => {
        const e = await M("JournalEntry").findOne({ organizationId: ctx.org._id, postingKey: `return:${returnId}` }).lean();
        assert.ok(e, "a return entry was posted");
        const accounts = new Map((await M("Account").find({ organizationId: ctx.org._id }).lean()).map((a) => [String(a._id), a.systemKey]));
        const out = {};
        for (const l of e.lines) {
            const k = accounts.get(String(l.accountId));
            out[k] = (out[k] ?? 0) + Math.round(l.debit * 100) - Math.round(l.credit * 100);
        }
        return { entry: e, net: out };
    };

    test("Dr Stock differences / Cr COGS for the cost; the same postingKey; balanced", async () => {
        const { ctx, item, sale } = await started();
        const r = must(await ret(ctx, sale, item, { reasonCode: "damaged" }));
        const { entry, net } = await entryOf(ctx, r._id);
        assert.equal(entry.postingKey, `return:${r._id}`);
        assert.equal(net.stock_differences, 10000);
        assert.equal(net.cogs, -10000);
        assert.equal(net.inventory, undefined, "Inventory is not touched");
        assert.equal(net.sales_returns, 15000);
        await booksGreen(ctx);
    });

    test("a restocked return still posts Dr Inventory / Cr COGS", async () => {
        const { ctx, item, sale } = await started();
        const r = must(await ret(ctx, sale, item, { reasonCode: "wrongItem" }));
        const { net } = await entryOf(ctx, r._id);
        assert.equal(net.inventory, 10000);
        assert.equal(net.cogs, -10000);
        assert.equal(net.stock_differences, undefined);
        await booksGreen(ctx);
    });

    test("repost rebuilds the same entry from the saved return", async () => {
        const { ctx, item, sale } = await started();
        const r = must(await ret(ctx, sale, item, { reasonCode: "expired" }));
        const before = await entryOf(ctx, r._id);
        await M("JournalEntry").collection.deleteOne({ _id: before.entry._id });
        const res = await repostMissing({ organizationId: ctx.org._id });
        assert.ok(res, "repost ran");
        const after = await entryOf(ctx, r._id);
        assert.deepEqual(after.net, before.net);
        assert.equal(after.net.stock_differences, 10000);
        await booksGreen(ctx);
    });

    test("the Checks (books, period) stay green and the bridge has no unexplained part", async () => {
        // The period checks begin the day after go-live, so a ledger started today
        // has nothing to compare (and no bridge at all on the last day of a month).
        const { ctx, item, sale } = await started({ agoMs: 2.2 * 86400 * 1000 });
        must(await ret(ctx, sale, item, { reasonCode: "damaged" }));
        must(await ret(ctx, sale, item, { reasonCode: "wrongItem" }));
        const books = (await ctx.api.get("/ledger/checks?section=books")).body.data;
        assert.equal(books.ok, true, JSON.stringify(books.checks.filter((c) => !c.ok).map((c) => [c.key, c.problems])));
        const inv = books.checks.find((c) => c.key === "inventory");
        assert.equal(inv.status, "ok");
        const period = (await ctx.api.get("/ledger/checks?section=period")).body.data;
        assert.equal(period.ok, true, JSON.stringify(period.checks.filter((c) => c.status !== "ok").map((c) => [c.key, c.status, c.problems])));
        assert.deepEqual(period.checks.find((c) => c.key === "salesDocs").counts, { saleEntries: 1, sales: 1, returnEntries: 2, returns: 2 }, "today is inside the window");
        const old = period.checks.find((c) => c.key === "plOld");
        // Sold 1 x 150 net at cost 100, and 100 of damaged goods lost
        assert.deepEqual([old.books, old.documents], [-50, -50]);
        const part = (code) => old.bridge.find((b) => b.code === code).amount;
        assert.equal(part("unexplained"), 0);
        assert.equal(part("stockDifferences"), 0, "Reports now show the same stock loss");
        assert.equal(part("frozenMonths"), 0);
        const sum = old.bridge.reduce((s, b) => s + Math.round(b.amount * 100), 0);
        assert.equal(sum, Math.round(old.books * 100) - Math.round(old.documents * 100));
    });

    test("in the busy business the damaged return keeps every check green", async () => {
        const biz = await busyBusiness();
        const { ctx, credit, A } = biz;
        must(await ctx.api.post(`/sales/${credit._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }], reasonCode: "damaged" }));
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books" });
        assert.equal(out.ok, true, JSON.stringify(out.checks.filter((c) => !c.ok).map((c) => [c.key, c.problems])));
        await assertLedgerInvariants(ctx.org._id, { branchIds: [biz.B1._id, biz.B2._id] });
    });
});

describe("branch and role scope", () => {
    test("a write-off return in a second branch is booked in that branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, item._id, 4, 100, b2._id);
        const sale = must(await ctx.api.post("/sales", {
            branchId: id(b2), paymentType: "cash", amountPaid: 150, items: [{ itemId: item._id, quantity: 1, sellingPrice: 150 }],
        }));
        const r = must(await ret(ctx, sale, item, { reasonCode: "damaged" }));
        assert.equal(String(r.branchId), id(b2));
        assert.equal(await qtyOf(ctx, item._id, b2._id), 3);
        assert.equal(await qtyOf(ctx, item._id, ctx.branch._id), 0);
    });
});
