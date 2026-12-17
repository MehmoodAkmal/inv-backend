// Test helper (not a test file): a busy two-branch business run through the
// real HTTP API with the ledger started. Used by the repost and check tests.
import assert from "node:assert/strict";
import { seedOrg, addBranch, createItem } from "./helpers.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { todayLocal } from "../src/utils/period.js";

export const id = (x) => String(x._id ?? x);
export const must = (res, status = 201) => { assert.equal(res.status, status, res.body?.message); return res.body.data; };
const today = () => new Date().toISOString().slice(0, 10);
let n = 0;
export const key = () => ({ "Idempotency-Key": `scenario-${Date.now()}-${++n}` });

/**
 * Starts the ledger (opening: 5,000 in each drawer against Owner capital),
 * then runs: sales (cash, credit with discount + part payment, offline with a
 * short), a return, a customer payment, stock in (supplier part-paid, none),
 * a supplier payment, adjustments, a count, transfers (received with a
 * shortfall, cancelled, left in transit), expenses (edit, delete), a salary
 * payout. Returns the context and what was created.
 */
export async function busyBusiness({ startedAgoMs = 3 * 3600 * 1000, withClose = true } = {}) {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - startedAgoMs),
        openingLines: [
            { account: { drawerOf: B1._id }, branchId: B1._id, debit: 5000, credit: 0 },
            { account: { drawerOf: B2._id }, branchId: B2._id, debit: 5000, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 10000 },
        ],
    });
    const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
    const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B1), last4: "2222" }));
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    const Bi = await createItem(ctx, { costPrice: 50, sellingPrice: 80 });
    const C = await createItem(ctx, { costPrice: 30, sellingPrice: 60 });
    const supplier = must(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 1000 }));
    const cust = must(await ctx.api.post("/customers", { branchId: id(B2), name: "Bilal", openingBalance: 500 }));

    must(await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(B1), quantity: 20, costPrice: 100, supplierId: supplier._id, paidAmount: 600, paidFromAccountId: id(hbl) }));
    must(await ctx.api.post("/stock/add", { itemId: Bi._id, branchId: id(B1), quantity: 30, costPrice: 50 }));
    must(await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(B2), quantity: 10, costPrice: 100 }));
    must(await ctx.api.post("/stock/add", { itemId: C._id, branchId: id(B1), quantity: 10, costPrice: 30, paidFromAccountId: id(jazz) }));

    must(await ctx.api.post("/sales", { branchId: id(B1), paymentType: "cash", amountPaid: 380, items: [{ itemId: A._id, quantity: 2, sellingPrice: 150 }, { itemId: Bi._id, quantity: 1, sellingPrice: 80 }] }));
    const credit = must(await ctx.api.post("/sales", {
        branchId: id(B1), paymentType: "credit", customerId: cust._id, discount: 50, amountPaid: 200, moneyAccountId: id(jazz),
        items: [{ itemId: A._id, quantity: 3, sellingPrice: 150 }, { itemId: Bi._id, quantity: 2, sellingPrice: 80 }],
    }));
    must(await ctx.api.post(`/sales/${credit._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }] }));
    must(await ctx.api.post("/payments", { customerId: cust._id, branchId: id(B1), amount: 100 }));
    must(await ctx.api.post(`/suppliers/${supplier._id}/payments`, { amount: 300, branchId: id(B1), moneyAccountId: id(hbl) }));
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: A._id, quantityChange: -2, reason: "damaged" }));
    must(await ctx.api.post("/stock/adjustments", { branchId: id(B1), itemId: Bi._id, quantityChange: 3, reason: "found" }));

    const sent = must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: A._id, quantity: 5 }] }));
    must(await ctx.api.post(`/transfers/${sent._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 4 }] }), 200);
    const sent2 = must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: Bi._id, quantity: 4 }] }));
    must(await ctx.api.post(`/transfers/${sent2._id}/cancel`, { reason: "wrong item" }), 200);
    must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: C._id, quantity: 2 }] }));

    // Offline sale made BEFORE go-live (soldAt) and synced after: it posts at go-live.
    const offline = must(await ctx.api.post("/sales", {
        branchId: id(B2), paymentType: "cash", offline: true, soldAt: new Date(Date.now() - startedAgoMs - 1800 * 1000).toISOString(),
        amountPaid: 30 * 150, items: [{ itemId: A._id, quantity: 30, sellingPrice: 150 }],
    }, key()));

    const exp = must(await ctx.api.post("/expenses", { branchId: id(B1), category: "rent", amount: 1000, date: today() }));
    must(await ctx.api.put(`/expenses/${exp._id}`, { amount: 1200, moneyAccountId: id(hbl) }), 200);
    const exp2 = must(await ctx.api.post("/expenses", { branchId: id(B2), category: "utilities", amount: 300, date: today() }));
    must(await ctx.api.delete(`/expenses/${exp2._id}`, {}), 200);
    const emp = must(await ctx.api.post("/employees", { branchId: id(B1), name: "Ali Raza", monthlySalary: 30000 }));
    must(await ctx.api.post("/salary", { employeeId: emp._id, month: today().slice(0, 7), amount: 700, status: "partial" }));

    let close = null;
    if (withClose) {
        close = must(await ctx.api.post("/day-close", { branchId: id(B1), date: todayLocal(), countedCash: 4000, leftInDrawer: 1500, openingCash: 5000, note: "test count" }));
    }
    return { ctx, B1, B2, A, Bi, C, hbl, jazz, supplier, cust, credit, offline, exp, emp, close };
}
