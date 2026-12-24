import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import StockMovement from "../Schemas/stockMovement.js";
import MonthClose from "../Schemas/monthClose.js";
import DayClose from "../Schemas/dayClose.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { localDateString } from "../utils/period.js";
import { assertQtyForUnit, roundQty, lineAmount, QTY_MIN } from "../utils/quantity.js";
import Organization from "../Schemas/organization.js";
import { assertDiscountRules, assertNotBelowCost } from "./discountRules.js";
import { removeStockFIFO, removeAvailableStockFIFO } from "./inventoryCore.js";
import { resolveMoneyAccount, moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { saleDraft } from "./ledger/rules.js";
import { assertFeature } from "../utils/features.js";

/** How far an offline sale's soldAt may be from the server clock. */
export const SOLD_AT_MAX_FUTURE_MS = 5 * 60 * 1000;
export const SOLD_AT_MAX_PAST_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Record a sale. Everything (stock, batches, movements, sale, customer
 * ledger and balance) is written in one transaction: either all of it is
 * saved or none of it is.
 *
 * Returns { sale, replayed } — replayed is true when the Idempotency-Key was
 * already used and the original sale is returned instead of selling twice.
 */
export async function createSale(input) {
    const { organizationId, idempotencyKey, offline = false, soldAt = null } = input;

    if (offline && !idempotencyKey) {
        throw new AppError(400, "Offline sales require an Idempotency-Key header");
    }
    if (soldAt && !offline) {
        throw new AppError(400, "soldAt is only accepted for offline sales (offline: true)");
    }

    if (idempotencyKey) {
        const existing = await Sale.findOne({ organizationId, clientRequestId: idempotencyKey });
        if (existing) return { sale: existing, replayed: true };
    }

    // Feature gates: after the replay lookup, and never for an offline sale
    // (it already happened at the counter, so it is recorded).
    if (!offline) assertSaleFeatures(input);

    // Checked after the replay lookup: a retry of an old offline sale must
    // still return the original even when its soldAt is now out of range.
    const timing = offline ? await offlineTiming(organizationId, soldAt) : null;

    try {
        const sale = await runInTransaction((session) => createSaleInSession({ ...input, timing }, session));
        return { sale, replayed: false };
    } catch (err) {
        // A parallel request with the same key won the race (our transaction
        // failed on the unique key, or on stock after the driver retried it).
        if (idempotencyKey) {
            const existing = await Sale.findOne({ organizationId, clientRequestId: idempotencyKey });
            if (existing) return { sale: existing, replayed: true };
        }
        throw err;
    }
}

function assertSaleFeatures({ disabledFeatures, discount, paymentType, customerId, moneyAccountId }) {
    if (discount > 0) assertFeature(disabledFeatures, "discounts", "discount");
    if (paymentType === "credit") assertFeature(disabledFeatures, "udhaar", "paymentType");
    if (customerId) assertFeature(disabledFeatures, "udhaar", "customerId");
    if (moneyAccountId) assertFeature(disabledFeatures, "moneyAccounts", "moneyAccountId");
}

/**
 * When an offline sale is recorded.
 *  - soldAt (when the sale really happened) must be within 5 minutes ahead
 *    of and 7 days before the server clock, else 400;
 *  - it becomes createdAt of the sale and of its movements and ledger
 *    entries, unless its business-local month is closed (MonthClose): then the
 *    sale is recorded at server time and soldAt is kept in soldAtOriginal.
 * Returns { createdAt (Date|null = server time), soldAtOriginal, offlineNote, syncedAt }.
 */
async function offlineTiming(organizationId, soldAt, now = new Date()) {
    const timing = { createdAt: null, soldAtOriginal: null, offlineNote: null, syncedAt: now };
    if (!soldAt) return timing;

    const when = new Date(soldAt);
    if (Number.isNaN(when.getTime())) throw new AppError(400, "soldAt must be a valid date");
    if (when.getTime() - now.getTime() > SOLD_AT_MAX_FUTURE_MS) {
        throw new AppError(400, "soldAt cannot be more than 5 minutes in the future");
    }
    if (now.getTime() - when.getTime() > SOLD_AT_MAX_PAST_MS) {
        throw new AppError(400, "soldAt cannot be more than 7 days in the past");
    }

    const monthKey = localDateString(when).slice(0, 7);
    const closed = await MonthClose.exists({ organizationId, monthKey, branchId: null });
    if (closed) {
        timing.soldAtOriginal = when;
        timing.offlineNote = `Sold offline at ${when.toISOString()}, inside closed month ${monthKey}; recorded at sync time instead`;
        return timing;
    }
    timing.createdAt = when;
    return timing;
}

const paisa = (n) => Math.round((Number(n) || 0) * 100);

/**
 * The amount recorded as paid. The Counter adds up weighed lines with plain
 * maths, the server with lineAmount(), so the Counter's total can be 1 paisa
 * per line below the server's (0.235 x 145: 34.07 and 34.08). Such a sale is
 * paid in full: the server's total is recorded, so nothing is left owing.
 *  - cash: any gap of up to 1 paisa per line;
 *  - credit: only when the amount paid is exactly the Counter's own total
 *    (the customer paid everything); every other part payment stays as sent.
 * Online, paying nothing is never "in full" (that would be a free sale).
 * Compared in whole paisa. Anything else is returned unchanged.
 */
function settledPaid({ paymentType, items, discount, totalAmount, paid, offline }) {
    const gap = paisa(totalAmount) - paisa(paid);
    if (gap <= 0 || gap > items.length) return paid;
    if (paid <= 0 && !offline) return paid;
    if (paymentType === "cash") return totalAmount;

    const counterSubtotal = items.reduce((s, l) => s + paisa(l.quantity * l.sellingPrice), 0);
    return paisa(paid) === counterSubtotal - paisa(discount) ? totalAmount : paid;
}

async function createSaleInSession(input, session) {
    const {
        organizationId, userId, branchId, paymentType, customerId,
        items, amountPaid, discount = 0, note, idempotencyKey,
        offline = false, timing = null, canEditPrice = true, moneyAccountId = null,
        role = "cashier",
    } = input;
    // Offline: the effective time of every record (null = now, set by Mongoose).
    const at = timing?.createdAt ? { createdAt: timing.createdAt } : {};

    if (paymentType === "credit" && !customerId) {
        throw new AppError(400, "Credit sales require a customer");
    }

    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true })
        .session(session).lean();
    if (!branch) throw new AppError(400, "Branch not found or inactive");

    // Late sale: the sale's business day (after any month-close shift, so the
    // day it is really recorded on) already has a close that was not sent
    // back. The sale is kept and flagged "day_closed" for review. Only a read,
    // never an error. Run after the branch check (not in parallel): operations
    // inside one transaction session must not run concurrently.
    const saleDay = localDateString(timing?.createdAt ?? new Date());
    const afterDayClose = Boolean(await DayClose.exists({
        organizationId, branchId, date: saleDay, status: { $ne: "rejected" },
    }).session(session));

    // ── Items ──────────────────────────────────────────────────────────────
    const requestedIds = items.map((l) => l.itemId.toString());
    // An offline sale already happened at the counter: an item or customer
    // deactivated since the Counter last synced is still accepted.
    const activeOnly = offline ? {} : { isActive: true };
    const itemDocs = await Item.find({ _id: { $in: requestedIds }, organizationId, ...activeOnly })
        .session(session).lean();
    const itemMap = new Map(itemDocs.map((i) => [i._id.toString(), i]));
    const missing = requestedIds.find((id) => !itemMap.has(id));
    if (missing) throw new AppError(400, `Item not found or inactive: ${missing}`);

    // Quantities: a whole-unit item (piece, bag, box) takes whole numbers.
    // An offline sale already happened at the counter, so it is never refused
    // for this; its quantity is just rounded to 3 decimals (never to zero).
    const lineQty = items.map((l, i) => {
        if (offline) return Math.max(QTY_MIN, roundQty(l.quantity));
        const item = itemMap.get(l.itemId.toString());
        assertQtyForUnit(item.unit, l.quantity, { field: `items.${i}.quantity`, itemName: item.name });
        return roundQty(l.quantity);
    });

    // ── Customer ───────────────────────────────────────────────────────────
    let customer = null;
    if (customerId) {
        customer = await Customer.findOne({ _id: customerId, organizationId, ...activeOnly })
            .session(session).lean();
        if (!customer) {
            throw new AppError(400, "Customer not found or does not belong to your organization");
        }
    }

    // ── Totals (checked before any write) ─────────────────────────────────
    const subtotal = round2(items.reduce((s, l, i) => s + lineAmount(lineQty[i], l.sellingPrice), 0));
    const totalAmount = round2(subtotal - discount);
    const paid = settledPaid({
        paymentType, items, discount, totalAmount, paid: round2(amountPaid), offline,
    });

    if (totalAmount < 0) {
        throw new AppError(400, "Discount cannot be more than the subtotal", { code: "BUSINESS_RULE", field: "discount" });
    }
    // Discount limits (owner: none, but nobody sells free or over 100%).
    // Online a broken rule refuses the sale; offline it only adds review
    // reasons, because the sale already happened at the counter.
    const isOwner = role === "admin";
    const discountOrg = !isOwner && discount > 0
        ? await Organization.findById(organizationId)
            .select("discountLimitManager discountLimitCashier").session(session).lean()
        : null;
    const discountReasons = assertDiscountRules({
        role, org: discountOrg, subtotal, discount, totalAmount, offline,
    });

    if (paymentType === "cash" && paid !== totalAmount) {
        throw new AppError(400, `Cash sales require full payment. Expected ${totalAmount}, received ${amountPaid}`,
            { code: "BUSINESS_RULE", field: "amountPaid" });
    }
    if (paid > totalAmount) {
        throw new AppError(400, "Amount paid cannot exceed the total amount", { code: "BUSINESS_RULE", field: "amountPaid" });
    }

    // Where amountPaid went (only when something was paid). Absent = the
    // branch's drawer. Offline: an invalid account never refuses the sale,
    // it is booked to the drawer with moneyAccountFallback: true.
    const money = paid > 0
        ? await resolveMoneyAccount({ organizationId, branchId, accountId: moneyAccountId, offline, session })
        : { moneyAccountId: null, fallback: false };
    const moneyFields = {
        ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
        ...(money.fallback ? { moneyAccountFallback: true } : {}),
    };

    const saleId = new mongoose.Types.ObjectId();
    const saleItems = [];
    const movements = [];

    let anyShort = false;
    let anyPriceChanged = false;
    let totalCost = 0;

    for (const [lineIndex, line] of items.entries()) {
        const item = itemMap.get(line.itemId.toString());
        const qty = lineQty[lineIndex];

        // Price rights: online, a different price is refused; offline the
        // counter may have charged an older cached price, so the sale is kept
        // and flagged with the server's current price for review.
        const priceChanged = !canEditPrice && round2(line.sellingPrice) !== round2(item.sellingPrice);
        if (priceChanged && !offline) {
            throw new AppError(
                403,
                `You can't change the price of "${item.name}". Its price is ${round2(item.sellingPrice)}.`
            );
        }
        if (priceChanged) anyPriceChanged = true;

        // Online: take stock only if enough is left (atomic, no oversell).
        // Offline: take what the branch has (never below zero); the rest is
        // "short", costed at the item's cost price, and the sale is flagged.
        // Either way batches are consumed oldest first (FIFO).
        const taken = offline
            ? await removeAvailableStockFIFO({ organizationId, branchId, item, qty, userId, session })
            : { ...(await removeStockFIFO({ organizationId, branchId, item, qty, userId, session })), taken: qty, short: 0 };
        const shortQty = taken.short;
        if (shortQty > 0) anyShort = true;
        const lineCost = taken.totalCost + round2(shortQty * item.costPrice);
        totalCost += lineCost;

        saleItems.push({
            itemId: item._id,
            itemName: item.name,
            quantity: qty,
            sellingPrice: line.sellingPrice,
            costPriceAtSale: round2(lineCost / qty),
            lineTotal: lineAmount(qty, line.sellingPrice),
            batchAllocations: taken.allocations,
            ...(shortQty > 0 ? { shortQuantity: shortQty } : {}),
            ...(priceChanged ? { listPrice: round2(item.sellingPrice) } : {}),
        });

        if (taken.taken > 0) {
            movements.push({
                organizationId, branchId,
                itemId: item._id,
                type: "sale",
                quantity: taken.taken,
                previousQuantity: taken.previousQuantity,
                newQuantity: taken.newQuantity,
                refId: saleId,
                note: note || null,
                createdBy: userId,
                ...at,
            });
        }
    }

    // Below cost (FIFO cost of what was taken): refused online for non-owners
    // (the transaction rolls the stock back), flagged offline.
    const belowCost = assertNotBelowCost({ role, totalAmount, totalCost, offline });
    const reviewReasons = [
        ...(anyShort ? ["short_stock"] : []),
        ...(anyPriceChanged ? ["price_changed"] : []),
        ...(afterDayClose ? ["day_closed"] : []),
        ...discountReasons,
        ...(belowCost ? ["below_cost"] : []),
    ];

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
        ...moneyFields,
        ...(idempotencyKey ? { clientRequestId: idempotencyKey } : {}),
        ...(offline ? {
            offline: true,
            syncedAt: timing?.syncedAt ?? new Date(),
            soldAtOriginal: timing?.soldAtOriginal ?? null,
            offlineNote: timing?.offlineNote ?? null,
        } : {}),
        ...(reviewReasons.length ? {
            needsReview: true,
            reviewStatus: "pending",
            reviewReasons,
        } : {}),
        ...(afterDayClose ? { afterDayClose: true } : {}),
        ...at,
    }], { session });

    if (movements.length) await StockMovement.create(movements, { session, ordered: true });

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
            ...at,
        }];
        if (paid > 0) {
            entries.push({
                organizationId, branchId, customerId,
                type: "payment",
                amount: paid,
                balanceAfter: finalBalance,
                referenceSaleId: saleId,
                note: "Partial payment at time of sale",
                atSale: true,
                ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
                createdBy: userId,
                ...at,
            });
        }
        await LedgerEntry.create(entries, { session, ordered: true });
    }

    // Ledger #1/#2 (online and offline). Reads only the saved sale and the
    // customer loaded above; a rule bug is skipped and logged, never fails the sale.
    await post(session, organizationId, async ({ ledger }) => saleDraft({
        sale, customer, ledger,
        money: {
            moneyAccountId: sale.moneyAccountId ?? null,
            branchId: await moneyBranchOf({ organizationId, branchId, accountId: sale.moneyAccountId, session }),
        },
    }));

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

// ── Review of offline sales that sold more than the branch had ─────────────

export const REVIEW_RESOLUTIONS = ["stock_corrected", "accepted"];

/**
 * Record the review decision on a sale flagged needsReview. Only a pending
 * sale can be reviewed (atomic: two reviewers can't both decide). Nothing is
 * adjusted automatically: "stock_corrected" says someone fixed the stock
 * (e.g. a stock adjustment or count), "accepted" says the shortage is accepted.
 */
export const STOCK_CORRECTED_NEEDS_SHORT =
    "Stock corrected is only for sales that sold more than the branch had. Use accepted instead.";

/**
 * "stock_corrected" needs a short_stock reason. Sales flagged before
 * reviewReasons existed (no reasons stored) were all short_stock ones.
 */
const HAS_SHORT_STOCK = { $or: [{ reviewReasons: "short_stock" }, { reviewReasons: { $exists: false } }] };

export async function reviewSale({ organizationId, saleId, allowedBranchId, userId, resolution, note }) {
    const filter = { _id: saleId, organizationId, needsReview: true };
    if (allowedBranchId) filter.branchId = allowedBranchId;

    const updated = await Sale.findOneAndUpdate(
        { ...filter, reviewStatus: "pending", ...(resolution === "stock_corrected" ? HAS_SHORT_STOCK : {}) },
        { $set: { reviewStatus: resolution, reviewedBy: userId, reviewedAt: new Date(), reviewNote: note || null } },
        { returnDocument: "after" }
    );
    if (updated) return updated;

    const existing = await Sale.findOne(filter).select("reviewStatus reviewReasons").lean();
    if (!existing) throw new AppError(404, "Sale not found or does not need review");
    if (existing.reviewStatus !== "pending") {
        throw new AppError(409, `This sale was already reviewed (${existing.reviewStatus})`);
    }
    // Still pending, so the short_stock condition is what failed.
    throw new AppError(400, STOCK_CORRECTED_NEEDS_SHORT, { code: "BUSINESS_RULE", field: "resolution" });
}
