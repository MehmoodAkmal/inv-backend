import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import StockMovement from "../Schemas/stockMovement.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { addStockLots, requireActiveBranch } from "./inventoryCore.js";
import { incrementBalance } from "./saleService.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { resolveMoneyAccount, moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { returnDraft } from "./ledger/rules.js";

/**
 * Customer returns against a sale. One transaction per return:
 *   - each sale line's returnedQuantity is raised with a conditional update,
 *     so parallel returns can never return more than was sold;
 *   - the goods go back into the sale's branch as new batches at the cost the
 *     sale used (newest allocation first), with a "sale_return" movement;
 *   - refund = qty × line price − proportional share of the sale discount;
 *   - credit sale: the customer's balance goes down (never below 0) with a
 *     "return" ledger entry, any extra is refunded in cash; cash sale: cash.
 *
 * Made after today's close of the sale's branch (pending or approved):
 * still saved, the return gets afterDayClose: true and a DayCloseChange row
 * (kind "return", amount cashRefund, cashEffect −cashRefund; logged even
 * when the refund is all credit, since stock moved). A replay returns before
 * that and is never logged twice.
 *
 * Returns { saleReturn, replayed }.
 */
export async function createReturn(input) {
    const { organizationId, idempotencyKey } = input;

    if (idempotencyKey) {
        const existing = await SaleReturn.findOne({ organizationId, clientRequestId: idempotencyKey });
        if (existing) return { saleReturn: existing, replayed: true };
    }

    try {
        const saleReturn = await runInTransaction((session) => createReturnInSession(input, session));
        return { saleReturn, replayed: false };
    } catch (err) {
        if (idempotencyKey && err?.code === 11000 && err.keyPattern?.clientRequestId) {
            const existing = await SaleReturn.findOne({ organizationId, clientRequestId: idempotencyKey });
            if (existing) return { saleReturn: existing, replayed: true };
        }
        throw err;
    }
}

/** Cost lots for `qty` units of a sale line, newest allocation first, after `alreadyReturned`. */
function returnLots(line, alreadyReturned, qty) {
    const allocations = (line.batchAllocations ?? []).slice().reverse();
    if (!allocations.length) return [{ quantity: qty, costPrice: line.costPriceAtSale }];

    const lots = [];
    let skip = alreadyReturned;
    let need = qty;
    for (const a of allocations) {
        let avail = a.quantity;
        const s = Math.min(skip, avail);
        skip -= s;
        avail -= s;
        const take = Math.min(avail, need);
        if (take > 0) {
            lots.push({ quantity: take, costPrice: a.costPrice });
            need -= take;
        }
        if (need <= 0) break;
    }
    // Allocations should always cover the line; fall back to the average cost.
    if (need > 0) lots.push({ quantity: need, costPrice: line.costPriceAtSale });
    return lots;
}

async function createReturnInSession(input, session) {
    const {
        organizationId, userId, saleId, items, reason, note, idempotencyKey, allowedBranchId,
        refundAccountId = null,
    } = input;

    const sale = await Sale.findOne({ _id: saleId, organizationId }).session(session);
    if (!sale) throw new AppError(404, "Sale not found");
    if (allowedBranchId && sale.branchId.toString() !== allowedBranchId.toString()) {
        throw new AppError(404, "Sale not found");
    }
    await requireActiveBranch(organizationId, sale.branchId, session);

    const returnId = new mongoose.Types.ObjectId();
    const returnedNow = new Map(); // sale line _id → qty returned by this request
    const plan = [];               // [{ line, qty, prevReturned }]

    // ── Validate and spread each requested item over its sale lines ───────
    for (const req of items) {
        const lines = sale.items.filter((l) => l.itemId.toString() === req.itemId.toString());
        if (!lines.length) throw new AppError(400, `Item ${req.itemId} is not part of this sale`);

        const returnable = lines.reduce((s, l) => s + (l.quantity - (l.returnedQuantity || 0)), 0);
        if (req.quantity > returnable) {
            throw new AppError(
                400,
                `Cannot return ${req.quantity} of "${lines[0].itemName}": only ${returnable} left to return on this sale`
            );
        }

        let left = req.quantity;
        for (const line of lines) {
            if (left <= 0) break;
            const prevReturned = line.returnedQuantity || 0;
            const take = Math.min(line.quantity - prevReturned, left);
            if (take <= 0) continue;
            plan.push({ line, qty: take, prevReturned });
            returnedNow.set(line._id.toString(), take);
            left -= take;
        }
    }

    const returnLines = [];
    const movements = [];

    for (const { line, qty, prevReturned } of plan) {
        // Conditional: only if this line still has `qty` units not yet returned.
        const upd = await Sale.updateOne(
            {
                _id: sale._id, organizationId,
                items: { $elemMatch: {
                    _id: line._id,
                    $or: [
                        { returnedQuantity: { $lte: line.quantity - qty } },
                        { returnedQuantity: { $exists: false } },
                    ],
                } },
            },
            { $inc: { "items.$.returnedQuantity": qty } },
            { session }
        );
        if (upd.matchedCount !== 1) {
            throw new AppError(409, `"${line.itemName}" was returned by another request; please reload the sale`);
        }

        const lots = returnLots(line, prevReturned, qty);
        const added = await addStockLots({
            organizationId,
            branchId: sale.branchId,
            itemId: line.itemId,
            lots,
            batchPrefix: "RET",
            note: `Returned from sale ${sale._id.toString().slice(-6).toUpperCase()}`,
            userId,
            session,
        });

        const grossAmount = round2(qty * line.sellingPrice);
        const discountShare = sale.subtotal > 0 ? round2((sale.discount || 0) * grossAmount / sale.subtotal) : 0;

        returnLines.push({
            itemId: line.itemId,
            itemName: line.itemName,
            saleLineId: line._id,
            quantity: qty,
            sellingPrice: line.sellingPrice,
            grossAmount,
            discountShare,
            refundAmount: round2(grossAmount - discountShare),
            costValue: round2(added.totalCost),
            batchAllocations: added.batches.map((b) => ({
                batchId: b._id, batchNumber: b.batchNumber, quantity: b.initialQuantity, costPrice: b.costPrice,
            })),
        });

        movements.push({
            organizationId,
            branchId: sale.branchId,
            itemId: line.itemId,
            type: "sale_return",
            quantity: qty,
            previousQuantity: added.previousQuantity,
            newQuantity: added.newQuantity,
            refId: returnId,
            batchId: added.batches.length === 1 ? added.batches[0]._id : null,
            costPrice: round2(added.totalCost / qty),
            note: `Return on sale ${sale._id.toString().slice(-6).toUpperCase()}${reason ? ` (${reason})` : ""}`,
            createdBy: userId,
        });
    }

    // ── Totals; a return that completes the sale refunds exactly what is left ──
    const fullyReturned = sale.items.every((l) =>
        (l.returnedQuantity || 0) + (returnedNow.get(l._id.toString()) || 0) >= l.quantity);
    let totalRefund = round2(returnLines.reduce((s, l) => s + l.refundAmount, 0));
    if (fullyReturned) {
        const remaining = round2(sale.totalAmount - (sale.returnedAmount || 0));
        const diff = round2(remaining - totalRefund);
        if (diff !== 0) {
            const last = returnLines[returnLines.length - 1];
            last.refundAmount = round2(last.refundAmount + diff);
            last.discountShare = round2(last.grossAmount - last.refundAmount);
            totalRefund = remaining;
        }
    }
    totalRefund = Math.max(0, totalRefund);
    const subtotal = round2(returnLines.reduce((s, l) => s + l.grossAmount, 0));
    const totalCost = round2(returnLines.reduce((s, l) => s + l.costValue, 0));

    // What is still owed on this sale shrinks by the value returned (never
    // below zero); for cash sales balanceDue is already 0.
    const dueReduction = round2(Math.min(totalRefund, Math.max(0, sale.balanceDue || 0)));
    await Sale.updateOne(
        { _id: sale._id, organizationId },
        {
            $inc: { returnedAmount: totalRefund, balanceDue: -dueReduction },
            $set: { returnStatus: fullyReturned ? "full" : "partial" },
        },
        { session }
    );

    // ── Settle the refund ─────────────────────────────────────────────────
    let creditApplied = 0;
    let ledgerEntry = null;
    let customer = null; // also read by the ledger hook (its home branch)
    if (sale.paymentType === "credit" && sale.customerId) {
        customer = await Customer.findOne({ _id: sale.customerId, organizationId }).session(session).lean();
        const balance = round2(customer?.currentBalance ?? 0);
        creditApplied = round2(Math.min(totalRefund, Math.max(0, balance)));

        if (creditApplied > 0) {
            const newBalance = await incrementBalance(
                sale.customerId, organizationId, -creditApplied, session,
                { currentBalance: { $gte: creditApplied - 0.001 } }
            );
            if (newBalance === null) {
                throw new AppError(409, "Customer balance changed while processing the return; please try again");
            }
            ledgerEntry = {
                organizationId,
                branchId: sale.branchId,
                customerId: sale.customerId,
                type: "return",
                amount: creditApplied,
                balanceAfter: newBalance,
                referenceSaleId: sale._id,
                referenceReturnId: returnId,
                note: [reason, note].filter(Boolean).join(" — ") || "Goods returned",
                createdBy: userId,
            };
        }
    }
    const cashRefund = round2(totalRefund - creditApplied);
    // Where the cash refund came from (absent = the branch's drawer); only
    // when money is actually paid out. An invalid account is a 400.
    const refundFrom = cashRefund > 0 && refundAccountId
        ? (await resolveMoneyAccount({
            organizationId, branchId: sale.branchId, accountId: refundAccountId, session, field: "refundAccountId",
        })).moneyAccountId
        : null;
    const closed = await closedToday({ organizationId, branchId: sale.branchId, session });

    const [saleReturn] = await SaleReturn.create([{
        _id: returnId,
        organizationId,
        branchId: sale.branchId,
        saleId: sale._id,
        customerId: sale.customerId || null,
        paymentType: sale.paymentType,
        items: returnLines,
        subtotal,
        discountShare: round2(returnLines.reduce((s, l) => s + l.discountShare, 0)),
        totalRefund,
        totalCost,
        creditApplied,
        cashRefund,
        reason: reason || null,
        note: note || null,
        createdBy: userId,
        ...(refundFrom ? { refundAccountId: refundFrom } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    }], { session });

    await StockMovement.create(movements, { session, ordered: true });
    if (ledgerEntry) await LedgerEntry.create([ledgerEntry], { session });
    if (closed) {
        await logNowChange(closed, {
            organizationId, branchId: sale.branchId, kind: "return", refId: saleReturn._id,
            amount: cashRefund, cashEffect: refundFrom ? 0 : (round2(-cashRefund) || 0), userId,
        }, session);
    }

    // Ledger #3. Reads only the saved return and the customer loaded above.
    await post(session, organizationId, async () => returnDraft({
        saleReturn, customer,
        money: {
            moneyAccountId: saleReturn.refundAccountId ?? null,
            branchId: await moneyBranchOf({
                organizationId, branchId: sale.branchId, accountId: saleReturn.refundAccountId, session,
            }),
        },
    }));

    return saleReturn;
}
