import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import { AppError, round2 } from "../utils/transaction.js";
import Item from "../Schemas/item.js";
import { assertQtyForUnit, roundQty, QTY_EPS } from "../utils/quantity.js";
import { addStockLots, requireActiveBranch, saveMovements } from "./inventoryCore.js";
import { incrementBalance } from "./saleService.js";
import { returnedMoney } from "./saleLines.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { resolveMoneyAccount, moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { returnDraft } from "./ledger/rules.js";
import { assertFeature } from "../utils/features.js";
import { assertSameDetails, byKey, fingerprint, idKey, linesKey, saveOnce, textKey } from "../utils/requestKey.js";

/**
 * Customer returns against a sale. One transaction per return:
 *   - each sale line's returnedQuantity is raised with a conditional update,
 *     so parallel returns can never return more than was sold;
 *   - the goods go back into the sale's branch as new batches at the cost the
 *     sale used (newest allocation first), with a "sale_return" movement;
 *     unless restock is false (default for damaged / expired): then no batch,
 *     no movement, the return stores restocked:false and writtenOffCost;
 *   - refund = qty × line price − proportional share of the sale discount; a line
 *     sold by amount or in packs gives back a share of its total (saleLines.js);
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
    const { organizationId, idempotencyKey, viewer } = input;
    const hash = fingerprint({
        saleId: idKey(input.saleId), items: linesKey(input.items), reason: textKey(input.reason), note: textKey(input.note),
        restock: input.restock ?? null, reasonCode: input.reasonCode ?? null, refundAccountId: idKey(input.refundAccountId),
    });
    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find: async (session) => {
            const saleReturn = await SaleReturn.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
                .select("+clientRequestHash").session(session);
            if (!saleReturn) return null;
            const { _id, totalRefund: amount, createdAt, createdBy, branchId, clientRequestHash } = saleReturn;
            assertSameDetails({
                hash, viewer, label: "return", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
            });
            return { saleReturn, replayed: true };
        },
        before: () => {
            if (input.refundAccountId) assertFeature(input.disabledFeatures, "moneyAccounts", "refundAccountId");
        },
        run: async (session) => ({ saleReturn: await createReturnInSession({ ...input, requestHash: hash }, session) }),
    });
}

/**
 * Does this reason mean the goods are unfit to sell again? `damaged` and
 * `expired`, as a code or as the old English label (any case).
 */
export function isLossReason(value) {
    const v = String(value ?? "").trim().toLowerCase();
    return v === "damaged" || v === "expired";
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
        skip = roundQty(skip - s);
        avail = roundQty(avail - s);
        const take = roundQty(Math.min(avail, need));
        if (take > 0) {
            lots.push({ quantity: take, costPrice: a.costPrice });
            need = roundQty(need - take);
        }
        if (need <= 0) break;
    }
    // Allocations should always cover the line; fall back to the average cost.
    if (need > 0) lots.push({ quantity: need, costPrice: line.costPriceAtSale });
    return lots;
}

async function createReturnInSession(input, session) {
    const {
        organizationId, userId, saleId, items, reason, note, idempotencyKey, requestHash, allowedBranchId,
        refundAccountId = null, reasonCode = null,
    } = input;
    // Goods back on the shelf? Explicit choice wins; otherwise damaged / expired are written off.
    const restock = input.restock ?? !isLossReason(reasonCode ?? reason);

    const sale = await Sale.findOne({ _id: saleId, organizationId }).session(session);
    if (!sale) throw new AppError(404, "Sale not found");
    if (allowedBranchId && sale.branchId.toString() !== allowedBranchId.toString()) {
        throw new AppError(404, "Sale not found");
    }
    await requireActiveBranch(organizationId, sale.branchId, session);

    // Whole-unit items (piece, bag, box) can only come back in whole numbers.
    const unitDocs = await Item.find({ _id: { $in: items.map((r) => r.itemId) }, organizationId })
        .select("unit name").session(session).lean();
    const unitById = new Map(unitDocs.map((i) => [i._id.toString(), i]));
    items.forEach((r, i) => {
        const it = unitById.get(r.itemId.toString());
        if (it) assertQtyForUnit(it.unit, r.quantity, { field: `items.${i}.quantity`, itemName: it.name });
    });

    const returnId = new mongoose.Types.ObjectId();
    const plan = new Map(); // sale line _id → { line, qty, prevReturned }, qty returned by this request
    const plannedOf = (line) => plan.get(line._id.toString())?.qty ?? 0;

    // ── Validate and spread each requested item over its sale lines ───────
    // Requests that name a line go first: the others take what is left.
    const requests = items.map((r, i) => ({ ...r, i })).sort((a, b) => Boolean(b.saleLineId) - Boolean(a.saleLineId));
    for (const req of requests) {
        const ofItem = sale.items.filter((l) => l.itemId.toString() === req.itemId.toString());
        if (!ofItem.length) throw new AppError(400, `Item ${req.itemId} is not part of this sale`);
        const lines = req.saleLineId ? ofItem.filter((l) => l._id.toString() === req.saleLineId.toLowerCase()) : ofItem;
        if (!lines.length) {
            throw new AppError(400, `This line of "${ofItem[0].itemName}" is not part of this sale`,
                { code: "BUSINESS_RULE", field: `items.${req.i}.saleLineId` });
        }

        const returnable = roundQty(lines.reduce((s, l) => s + (l.quantity - (l.returnedQuantity || 0) - plannedOf(l)), 0));
        const reqQty = roundQty(req.quantity);
        if (reqQty > returnable + QTY_EPS) {
            throw new AppError(
                400,
                `Cannot return ${req.quantity} of "${lines[0].itemName}": only ${returnable} left to return on this sale`
            );
        }

        let left = reqQty;
        for (const line of lines) {
            if (left <= 0) break;
            const prevReturned = roundQty(line.returnedQuantity || 0);
            const planned = plannedOf(line);
            const take = roundQty(Math.min(line.quantity - prevReturned - planned, left));
            if (take <= 0) continue;
            plan.set(line._id.toString(), { line, qty: roundQty(planned + take), prevReturned });
            left = roundQty(left - take);
        }
    }

    const returnLines = [];
    const movements = [];

    for (const { line, qty, prevReturned } of plan.values()) {
        // Conditional: only if this line still has `qty` units not yet returned.
        const upd = await Sale.updateOne(
            {
                _id: sale._id, organizationId,
                items: { $elemMatch: {
                    _id: line._id,
                    $or: [
                        { returnedQuantity: { $lte: roundQty(line.quantity - qty) + QTY_EPS } },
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
        // Drop float noise from the stored counter (0.1 + 0.2).
        if (!Number.isInteger(qty) || !Number.isInteger(prevReturned)) {
            await Sale.updateOne(
                { _id: sale._id, organizationId, "items._id": line._id },
                { $set: { "items.$.returnedQuantity": roundQty(prevReturned + qty) } },
                { session }
            );
        }

        const lots = returnLots(line, prevReturned, qty);
        // Written off: nothing goes back on the shelf, but the cost the sale used is kept
        // on the line so the loss is known (totalCost, writtenOffCost, the books).
        const added = restock
            ? await addStockLots({
                organizationId,
                branchId: sale.branchId,
                itemId: line.itemId,
                lots,
                batchPrefix: "RET",
                note: `Returned from sale ${sale._id.toString().slice(-6).toUpperCase()}`,
                userId,
                session,
            })
            : { totalCost: lots.reduce((c, l) => c + l.quantity * l.costPrice, 0), batches: [] };

        const { gross: grossAmount, discountShare } = returnedMoney({ sale, line, before: prevReturned, quantity: qty });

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

        if (restock) movements.push({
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
        roundQty((l.returnedQuantity || 0) + plannedOf(l)) >= roundQty(l.quantity));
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
        ...(reasonCode ? { reasonCode } : {}),
        ...(restock ? {} : { restocked: false, writtenOffCost: totalCost }),
        ...(refundFrom ? { refundAccountId: refundFrom } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    }], { session });

    await saveMovements(movements, session);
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
