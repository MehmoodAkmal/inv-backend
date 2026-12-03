import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";

/**
 * Record a sale. Everything (stock, batches, movements, sale, customer
 * ledger and balance) is written in one transaction: either all of it is
 * saved or none of it is.
 *
 * Returns { sale, replayed } — replayed is true when the Idempotency-Key was
 * already used and the original sale is returned instead of selling twice.
 */
export async function createSale(input) {
    const { organizationId, idempotencyKey } = input;

    if (idempotencyKey) {
        const existing = await Sale.findOne({ organizationId, clientRequestId: idempotencyKey });
        if (existing) return { sale: existing, replayed: true };
    }

    try {
        const sale = await runInTransaction((session) => createSaleInSession(input, session));
        return { sale, replayed: false };
    } catch (err) {
        // A parallel request with the same key won the race.
        if (idempotencyKey && err?.code === 11000 && err.keyPattern?.clientRequestId) {
            const existing = await Sale.findOne({ organizationId, clientRequestId: idempotencyKey });
            if (existing) return { sale: existing, replayed: true };
        }
        throw err;
    }
}

async function createSaleInSession(input, session) {
    const {
        organizationId, userId, branchId, paymentType, customerId,
        items, amountPaid, discount = 0, note, idempotencyKey,
    } = input;

    if (paymentType === "credit" && !customerId) {
        throw new AppError(400, "Credit sales require a customer");
    }

    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true })
        .session(session).lean();
    if (!branch) throw new AppError(400, "Branch not found or inactive");

    // ── Items ──────────────────────────────────────────────────────────────
    const requestedIds = items.map((l) => l.itemId.toString());
    const itemDocs = await Item.find({ _id: { $in: requestedIds }, organizationId, isActive: true })
        .session(session).lean();
    const itemMap = new Map(itemDocs.map((i) => [i._id.toString(), i]));
    const missing = requestedIds.find((id) => !itemMap.has(id));
    if (missing) throw new AppError(400, `Item not found or inactive: ${missing}`);

    // ── Customer ───────────────────────────────────────────────────────────
    if (customerId) {
        const customer = await Customer.findOne({ _id: customerId, organizationId, isActive: true })
            .session(session).lean();
        if (!customer) {
            throw new AppError(400, "Customer not found or does not belong to your organization");
        }
    }

    // ── Totals (checked before any write) ─────────────────────────────────
    const subtotal = round2(items.reduce((s, l) => s + round2(l.quantity * l.sellingPrice), 0));
    const totalAmount = round2(subtotal - discount);
    const paid = round2(amountPaid);

    if (totalAmount < 0) throw new AppError(400, "Discount cannot be more than the subtotal");
    if (paymentType === "cash" && paid !== totalAmount) {
        throw new AppError(400, `Cash sales require full payment. Expected ${totalAmount}, received ${amountPaid}`);
    }
    if (paid > totalAmount) throw new AppError(400, "Amount paid cannot exceed the total amount");

    const saleId = new mongoose.Types.ObjectId();
    const saleItems = [];
    const movements = [];

    for (const line of items) {
        const item = itemMap.get(line.itemId.toString());
        const qty = line.quantity;

        // ── Take stock only if enough is left (atomic, no oversell) ──────
        const stockDoc = await Stock.findOneAndUpdate(
            { organizationId, branchId, itemId: item._id, quantity: { $gte: qty } },
            { $inc: { quantity: -qty } },
            { returnDocument: "after", session }
        );
        if (!stockDoc) {
            const current = await Stock.findOne({ organizationId, branchId, itemId: item._id })
                .session(session).lean();
            throw new AppError(
                400,
                `Insufficient stock for "${item.name}" (available: ${current?.quantity ?? 0})`
            );
        }

        // ── Allocate from batches, oldest first (FIFO) ───────────────────
        const batches = await StockBatch.find({
            organizationId, branchId, itemId: item._id,
            status: "active", remainingQuantity: { $gt: 0 },
        }).sort({ createdAt: 1 }).session(session);

        // Legacy stock that was added before batches existed: cover the gap
        // with an opening batch at the item's cost price.
        const batchQty = batches.reduce((s, b) => s + b.remainingQuantity, 0);
        if (batchQty < qty) {
            const missingQty = qty - batchQty;
            const [openingBatch] = await StockBatch.create([{
                organizationId, branchId, itemId: item._id,
                batchNumber: `OPENING-${Date.now().toString(36).toUpperCase()}`,
                costPrice: item.costPrice,
                initialQuantity: missingQty,
                remainingQuantity: missingQty,
                status: "active",
                note: "Auto-created opening batch for legacy unbatched stock",
                createdBy: userId,
            }], { session });
            batches.push(openingBatch);
        }

        let needed = qty;
        let lineCost = 0;
        const batchAllocations = [];
        for (const b of batches) {
            if (needed <= 0) break;
            const take = Math.min(b.remainingQuantity, needed);
            b.remainingQuantity -= take;
            if (b.remainingQuantity <= 0) {
                b.remainingQuantity = 0;
                b.status = "depleted";
            }
            await b.save({ session });
            batchAllocations.push({ batchId: b._id, batchNumber: b.batchNumber, quantity: take, costPrice: b.costPrice });
            lineCost += take * b.costPrice;
            needed -= take;
        }

        saleItems.push({
            itemId: item._id,
            itemName: item.name,
            quantity: qty,
            sellingPrice: line.sellingPrice,
            costPriceAtSale: round2(lineCost / qty),
            lineTotal: round2(qty * line.sellingPrice),
            batchAllocations,
        });

        movements.push({
            organizationId, branchId,
            itemId: item._id,
            type: "sale",
            quantity: qty,
            previousQuantity: stockDoc.quantity + qty,
            newQuantity: stockDoc.quantity,
            refId: saleId,
            note: note || null,
            createdBy: userId,
        });
    }

    const balanceDue = round2(totalAmount - paid);

    const [sale] = await Sale.create([{
        _id: saleId,
        organizationId, branchId,
        customerId: customerId || null,
        paymentType,
        items: saleItems,
        subtotal,
        discount,
        totalAmount,
        amountPaid: paid,
        balanceDue,
        createdBy: userId,
        note: note || null,
        ...(idempotencyKey ? { clientRequestId: idempotencyKey } : {}),
    }], { session });

    await StockMovement.create(movements, { session, ordered: true });

    // ── Customer ledger (credit sales) ─────────────────────────────────────
    if (paymentType === "credit") {
        const finalBalance = await incrementBalance(customerId, organizationId, balanceDue, session);
        const balanceBefore = round2(finalBalance - balanceDue);

        const entries = [{
            organizationId, branchId, customerId,
            type: "sale",
            amount: totalAmount,
            balanceAfter: round2(balanceBefore + totalAmount),
            referenceSaleId: saleId,
            note: note || null,
            createdBy: userId,
        }];
        if (paid > 0) {
            entries.push({
                organizationId, branchId, customerId,
                type: "payment",
                amount: paid,
                balanceAfter: finalBalance,
                referenceSaleId: saleId,
                note: "Partial payment at time of sale",
                createdBy: userId,
            });
        }
        await LedgerEntry.create(entries, { session, ordered: true });
    }

    return sale;
}

/**
 * Atomically add `delta` to a customer's balance and return the new balance,
 * rounded to 2 decimals (and stored rounded, so float drift never builds up).
 */
export async function incrementBalance(customerId, organizationId, delta, session, extraFilter = {}) {
    const updated = await Customer.findOneAndUpdate(
        { _id: customerId, organizationId, ...extraFilter },
        { $inc: { currentBalance: delta } },
        { returnDocument: "after", session }
    );
    if (!updated) return null;

    const rounded = round2(updated.currentBalance);
    if (rounded !== updated.currentBalance) {
        await Customer.updateOne({ _id: customerId }, { $set: { currentBalance: rounded } }, { session });
    }
    return rounded;
}
