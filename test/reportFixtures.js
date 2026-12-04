// Helpers for the Phase 4A report tests: create records through the API,
// then move them to a chosen time (straight on the collection, so the
// immutability hooks of StockMovement/LedgerEntry are not involved).
import assert from "node:assert/strict";
import mongoose from "mongoose";

export const M = (name) => mongoose.model(name);
export const id = (x) => (x?._id ?? x).toString();
const oid = (x) => new mongoose.Types.ObjectId(id(x));

async function moveTo(model, filter, when) {
    await M(model).collection.updateMany(filter, { $set: { createdAt: new Date(when) } });
}

/** Create a sale through the API and date it (with its movements and ledger entries). */
export async function saleAt(ctx, body, when) {
    const res = await ctx.api.post("/sales", body);
    assert.equal(res.status, 201, res.body.message);
    const sale = res.body.data;
    if (when) {
        await moveTo("Sale", { _id: oid(sale) }, when);
        await moveTo("StockMovement", { refId: oid(sale) }, when);
        await moveTo("LedgerEntry", { referenceSaleId: oid(sale), referenceReturnId: null }, when);
    }
    return sale;
}

export async function returnAt(ctx, saleId, items, when) {
    const res = await ctx.api.post(`/sales/${saleId}/returns`, { items });
    assert.equal(res.status, 201, res.body.message);
    const ret = res.body.data;
    if (when) {
        await moveTo("SaleReturn", { _id: oid(ret) }, when);
        await moveTo("StockMovement", { refId: oid(ret) }, when);
        await moveTo("LedgerEntry", { referenceReturnId: oid(ret) }, when);
    }
    return ret;
}

export async function paymentAt(ctx, customerId, branchId, amount, when) {
    const res = await ctx.api.post("/payments", { customerId: id(customerId), branchId: id(branchId), amount });
    assert.equal(res.status, 201, res.body.message);
    if (when) await moveTo("LedgerEntry", { _id: oid(res.body.data.entry) }, when);
    return res.body.data.entry;
}

export async function expense(ctx, branchId, category, amount, date) {
    const res = await ctx.api.post("/expenses", { branchId: id(branchId), category, amount, date });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

export async function customer(ctx, branchId, name, openingBalance = 0, createdAt = null) {
    const res = await ctx.api.post("/customers", { branchId: id(branchId), name, openingBalance });
    assert.equal(res.status, 201, res.body.message);
    if (createdAt) await moveTo("Customer", { _id: oid(res.body.data) }, createdAt);
    return res.body.data;
}

/** A salary record for a month (one per employee per month). */
export async function salary(ctx, branchId, month, amount) {
    return M("SalaryPayment").create({
        organizationId: ctx.org._id,
        branchId: oid(branchId),
        employeeId: new mongoose.Types.ObjectId(),
        month, amount,
        paidOn: new Date(),
        createdBy: ctx.admin._id,
    });
}

export function line(itemId, quantity, sellingPrice) {
    return { itemId: id(itemId), quantity, sellingPrice };
}

export function cash(branchId, lines) {
    return {
        branchId: id(branchId), paymentType: "cash", items: lines,
        amountPaid: lines.reduce((s, l) => s + l.quantity * l.sellingPrice, 0),
    };
}

export function credit(branchId, customerId, lines, amountPaid = 0, discount = 0) {
    return { branchId: id(branchId), paymentType: "credit", customerId: id(customerId), items: lines, amountPaid, discount };
}
