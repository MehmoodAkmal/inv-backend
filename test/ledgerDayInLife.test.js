// General ledger step 2b: a day in the life. Two branches plus Head office,
// an HBL bank account and a JazzCash wallet. Every kind of event runs through
// the real HTTP API with the ledger started, then the books must agree with
// the business documents (test/ledgerInvariant.js). LEDGER_STRICT=1.
process.env.LEDGER_STRICT = "1";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn } from "./helpers.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `dayinlife-${Date.now()}-${++n}` });
const id = (x) => String(x._id ?? x);
const today = () => new Date().toISOString().slice(0, 10);
const must = (res, status = 201) => { assert.equal(res.status, status, res.body?.message); return res.body.data; };

test("a day in the life: every event posts, and the books agree with the business", async () => {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    // Start with an empty business: Dr Cash with owner 1 / Cr Opening balance equity 1.
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id,
        openingLines: [
            { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });

    const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
    const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B1), last4: "2222" }));
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    const Bi = await createItem(ctx, { costPrice: 50, sellingPrice: 80 });
    const C = await createItem(ctx, { costPrice: 30, sellingPrice: 60 });
    const supplier = must(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 1000 }));
    const cust = must(await ctx.api.post("/customers", { branchId: id(B2), name: "Bilal (Gulshan)", openingBalance: 500 }));

    // Stock in: supplier, part-paid from HBL; no supplier (Owner capital); no supplier from JazzCash.
    must(await ctx.api.post("/stock/add", {
        itemId: A._id, branchId: id(B1), quantity: 20, costPrice: 100, supplierId: supplier._id, paidAmount: 600, paidFromAccountId: id(hbl),
    }));
    must(await ctx.api.post("/stock/add", { itemId: Bi._id, branchId: id(B1), quantity: 30, costPrice: 50 }));
    must(await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(B2), quantity: 10, costPrice: 100 }));
    must(await ctx.api.post("/stock/add", { itemId: C._id, branchId: id(B1), quantity: 10, costPrice: 30, paidFromAccountId: id(jazz) }));

    // Product created with opening stock.
    const D = must(await ctx.api.post("/items", {
        categoryId: id(ctx.category), name: "Opening item", costPrice: 20, sellingPrice: 40,
        openingStock: [{ branchId: id(B2), quantity: 6 }],
    }));

    // Cash sale at B1.
    must(await ctx.api.post("/sales", {
        branchId: id(B1), paymentType: "cash", amountPaid: 2 * 150 + 80,
        items: [{ itemId: A._id, quantity: 2, sellingPrice: 150 }, { itemId: Bi._id, quantity: 1, sellingPrice: 80 }],
    }));

    // Credit sale at B1 for a customer of B2: discount 50, 200 paid to JazzCash (B1).
    const credit = must(await ctx.api.post("/sales", {
        branchId: id(B1), paymentType: "credit", customerId: cust._id, discount: 50, amountPaid: 200, moneyAccountId: id(jazz),
        items: [{ itemId: A._id, quantity: 3, sellingPrice: 150 }, { itemId: Bi._id, quantity: 2, sellingPrice: 80 }],
    }));
    assert.equal(credit.balanceDue, 360);

    // Return on the credit sale (1 x A).
    must(await ctx.api.post(`/sales/${credit._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }] }));

    // Customer payment at B1 into the drawer.
    must(await ctx.api.post("/payments", { customerId: cust._id, branchId: id(B1), amount: 100 }));

    // Supplier payment from HBL.
    must(await ctx.api.post(`/suppliers/${supplier._id}/payments`, { amount: 300, branchId: id(B1), moneyAccountId: id(hbl) }));

    // Adjustments, both directions.
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: A._id, quantityChange: -2, reason: "damaged" }));
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: Bi._id, quantityChange: 3, reason: "found" }));

    // A count correction at B1: A counted one less than expected, Bi one more.
    const count = must(await ctx.api.post("/stock-counts", { branchId: id(B1) }));
    const stockOf = async (item, branch) => (await Stock.findOne({ organizationId: ctx.org._id, branchId: branch._id, itemId: item._id }).lean()).quantity;
    must(await ctx.api.put(`/stock-counts/${count._id}/lines`, [
        { itemId: A._id, countedQuantity: (await stockOf(A, B1)) - 1 },
        { itemId: Bi._id, countedQuantity: (await stockOf(Bi, B1)) + 1 },
    ]), 200);
    must(await ctx.api.post(`/stock-counts/${count._id}/submit`, {}), 200);
    must(await ctx.api.post(`/stock-counts/${count._id}/approve`, {}), 200);

    // Transfer B1 -> B2: 5 of A, 4 arrive.
    const sent = must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: A._id, quantity: 5 }] }));
    await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] }); // 5 in transit right now
    must(await ctx.api.post(`/transfers/${sent._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 4 }] }), 200);
    // A second transfer, cancelled.
    const sent2 = must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: Bi._id, quantity: 4 }] }));
    must(await ctx.api.post(`/transfers/${sent2._id}/cancel`, { reason: "wrong item" }), 200);
    // A third one stays in transit.
    must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: C._id, quantity: 2 }] }));

    // Offline sale at B2 with a short: sold 30 of A, B2 has 14; soldAt an hour ago.
    const off = must(await ctx.api.post("/sales", {
        branchId: id(B2), paymentType: "cash", offline: true, soldAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        amountPaid: 30 * 150, items: [{ itemId: A._id, quantity: 30, sellingPrice: 150 }],
    }, key()));
    assert.ok(off.items[0].shortQuantity > 0, "the offline sale was short");

    // Legacy stock that has no batches (gap guard): 5 of C at B2, sell 2.
    await Stock.create({ organizationId: ctx.org._id, branchId: B2._id, itemId: C._id, quantity: 5 });
    must(await ctx.api.post("/sales", { branchId: id(B2), paymentType: "cash", amountPaid: 120, items: [{ itemId: C._id, quantity: 2, sellingPrice: 60 }] }));
    assert.ok(await StockBatch.exists({ organizationId: ctx.org._id, branchId: B2._id, itemId: C._id, batchNumber: /^OPENING-/ }));

    // Expense: create, edit (amount and account), delete.
    const exp = must(await ctx.api.post("/expenses", { branchId: id(B1), category: "rent", amount: 1000, date: today() }));
    must(await ctx.api.put(`/expenses/${exp._id}`, { amount: 1200, moneyAccountId: id(hbl) }), 200);
    const exp2 = must(await ctx.api.post("/expenses", { branchId: id(B2), category: "utilities", amount: 300, date: today() }));
    must(await ctx.api.delete(`/expenses/${exp2._id}`, {}), 200);

    // Salary payout.
    const emp = must(await ctx.api.post("/employees", { branchId: id(B1), name: "Ali Raza", monthlySalary: 30000 }));
    must(await ctx.api.post("/salary", { employeeId: emp._id, month: today().slice(0, 7), amount: 700, status: "partial" }));

    // ── The books agree with the business ───────────────────────────────
    const state = await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });
    const kinds = new Set((await JournalEntry.find({ organizationId: ctx.org._id }).select("sourceType").lean()).map((e) => e.sourceType));
    for (const k of ["sale", "return", "customer_payment", "supplier_payment", "stock_in", "adjustment",
        "transfer_send", "transfer_receive", "transfer_cancel", "expense", "salary"]) {
        assert.ok(kinds.has(k), `an entry of kind ${k} exists`);
    }
    // Spot checks on figures that are easy to get wrong.
    assert.equal(state.total("sales"), -(150 * 2 + 80 + 3 * 150 + 2 * 80 + 30 * 150 + 120) * 100, "Sales credit = subtotals");
    assert.equal(state.net("stock_in_transit", B1._id), 2 * 30 * 100, "2 units of C @30 in transit at the sender");
    assert.equal(state.total("owner_capital"), -(30 * 50 + 10 * 100 + 6 * 20) * 100, "no-supplier stock-ins credit Owner capital");
    assert.ok(D._id);
});
