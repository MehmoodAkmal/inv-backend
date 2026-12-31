import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import MonthClose from "../Schemas/monthClose.js";
import DayClose from "../Schemas/dayClose.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { localDateString } from "../utils/period.js";
import { assertQtyForUnit, roundQty, lineAmount, QTY_MIN } from "../utils/quantity.js";
import Organization from "../Schemas/organization.js";
import {
    assertDiscountRules, assertNotBelowCost, assertNotBelowLowest, assertPriceGiven, checkOpenLine, lineAtLowest, lineFloor, lineLowest,
} from "./discountRules.js";
import { ratesInForce, samePrice } from "./rateService.js";
import { amountFits, givenPrice, lineMoney, packFits, packPriceAt, readOfflineLines } from "./saleLines.js";
import { removeStockFIFO, removeAvailableStockFIFO, requireActiveBranch, saveMovements } from "./inventoryCore.js";
import { resolveMoneyAccount, moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { saleDraft } from "./ledger/rules.js";
import { branchMayUseCustomer, notShared } from "./customerSharingService.js";
import { assertFeature } from "../utils/features.js";
import { assertSameDetails, byKey, fingerprint, idKey, saveOnce, textKey } from "../utils/requestKey.js";
import { SOLD_BEFORE_COUNT, countedAfter, countedItemsOf, stillToPutBack, putStockBack } from "./soldBeforeCount.js";

/** How far an offline sale's soldAt may be from the server clock. */
export const SOLD_AT_MAX_FUTURE_MS = 5 * 60 * 1000;
export const SOLD_AT_MAX_PAST_MS = 30 * 24 * 60 * 60 * 1000;
/** Older than this at sync: still saved, with the review reason "late_sync". */
export const LATE_SYNC_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Record a sale. Everything (stock, batches, movements, sale, customer
 * ledger and balance) is written in one transaction: either all of it is
 * saved or none of it is.
 *
 * Returns { sale, replayed } — replayed is true when the Idempotency-Key was
 * already used and the original sale is returned instead of selling twice. An
 * online sale with the key of another online sale is a 409 (utils/requestKey.js).
 *
 * `branchId` is where the sale is recorded. The caller locks it for online
 * sales. For an offline sale it is only the branch the app says it sold in,
 * and `ownBranchId` is the branch the person works in now: see offlineBranch.
 * A replayed sale can belong to another branch than the caller's, so the
 * caller must not show it in full.
 */
export async function createSale(input) {
    const { organizationId, idempotencyKey, offline = false, soldAt = null, viewer } = input;

    if (offline && !idempotencyKey) {
        throw new AppError(400, "Offline sales require an Idempotency-Key header");
    }
    if (soldAt && !offline) {
        throw new AppError(400, "soldAt is only accepted for offline sales (offline: true)");
    }

    // Only an online sale is compared with the first one. An offline sale
    // already happened at the counter, so its key always returns the first
    // sale, also when that one was sent online and the reply was lost.
    const hash = offline ? null : saleFingerprint(input);
    const find = async (session) => {
        const sale = await Sale.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
            .select("+clientRequestHash").session(session);
        if (!sale) return null;
        if (!offline && !sale.offline) {
            const { _id, totalAmount: amount, createdAt, createdBy, branchId, clientRequestHash } = sale;
            assertSameDetails({
                hash, viewer, label: "sale", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
            });
        }
        return { sale, replayed: true };
    };

    // Checked after the replay lookup: a retry of an old offline sale must
    // still return the original even when its soldAt is now out of range.
    let timing = null;
    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find,
        before: async () => {
            // Feature gates: never for an offline sale (it already happened
            // at the counter, so it is recorded).
            if (offline) timing = await offlineTiming(organizationId, soldAt);
            else assertSaleFeatures(input);
        },
        run: async (session) => ({ sale: await createSaleInSession({ ...input, timing, requestHash: hash }, session) }),
    });
}

/**
 * Fingerprint of an online sale. The amount paid is the one that would be
 * recorded (settledPaid), so 1 paisa of rounding between two versions of the
 * app is never "other details".
 */
function saleFingerprint({ branchId, paymentType, customerId, items, amountPaid, discount = 0, note, moneyAccountId }) {
    const { totalAmount } = saleTotals(items, items.map((l) => roundQty(l.quantity)), discount);
    const paid = settledPaid({ paymentType, items, discount, totalAmount, paid: round2(amountPaid), offline: false });
    return fingerprint({
        branchId: idKey(branchId), paymentType, customerId: idKey(customerId),
        // amount and packs only when sent, so the keys of older sales still
        // match. The price per unit of a pack line is not used, so not compared.
        items: items.map((l) => [
            idKey(l.itemId), roundQty(l.quantity), l.packs ? null : round2(l.sellingPrice),
            ...(l.amount ? ["amount", round2(l.amount)] : []),
            ...(l.packs ? ["packs", l.packs, round2(l.packPrice)] : []),
        ]),
        paid, discount: round2(discount), note: textKey(note),
        moneyAccountId: paid > 0 ? idKey(moneyAccountId) : null, // ignored when nothing is paid
    });
}

/** Does the line belong to the product as it is now? True for a plain line. */
const soldAsFits = ({ item, line, quantity }) => {
    if (line.broken) return false;
    if (line.packs) return packFits({ item, line, quantity });
    return line.amount === undefined || line.amount === null
        || amountFits({ unit: item.unit, quantity, price: line.sellingPrice, amount: line.amount });
};

/** Online: 400 for an amount or a pack that does not belong to the line. */
function assertSoldAs({ items, lineQty, itemMap }) {
    for (const [i, line] of items.entries()) {
        const item = itemMap.get(line.itemId.toString());
        if (soldAsFits({ item, line, quantity: lineQty[i] })) continue;
        throw line.packs
            ? new AppError(400, `The pack of "${item.name}" was changed. Remove this line and add it again.`,
                { code: "PACK_CHANGED", field: `items.${i}.packs` })
            : new AppError(400, `The amount of "${item.name}" does not match its weight. Enter it again.`,
                { code: "AMOUNT_MISMATCH", field: `items.${i}.amount` });
    }
}

/** Was the line sold at the product's price, with `rate` as its price per unit? */
const pricedAt = (item, line, rate) => (line.packs
    ? Boolean(item.pack) && samePrice(line.packPrice, packPriceAt(item, rate))
    : samePrice(line.sellingPrice, rate));

/** What is saved of an amount or pack line; the pack is a copy, so an old sale never changes. */
function soldAsFields({ item, line, quantity }) {
    if (line.packs) {
        const packSize = packFits({ item, line, quantity }) ? item.pack.size : roundQty(quantity / line.packs);
        return {
            packs: line.packs, packPrice: line.packPrice,
            ...(item.pack ? { packName: item.pack.name } : {}), ...(packSize > 0 ? { packSize } : {}),
        };
    }
    return line.amount === undefined || line.amount === null ? {} : { amount: round2(line.amount) };
}

const saleTotals = (items, quantities, discount) => {
    const subtotal = round2(items.reduce((s, l, i) => s + lineMoney(l, quantities[i]), 0));
    return { subtotal, totalAmount: round2(subtotal - discount) };
};

function assertSaleFeatures({ disabledFeatures, discount, paymentType, customerId, moneyAccountId }) {
    if (discount > 0) assertFeature(disabledFeatures, "discounts", "discount");
    if (paymentType === "credit") assertFeature(disabledFeatures, "udhaar", "paymentType");
    if (customerId) assertFeature(disabledFeatures, "udhaar", "customerId");
    if (moneyAccountId) assertFeature(disabledFeatures, "moneyAccounts", "moneyAccountId");
}

/**
 * When an offline sale is recorded.
 *  - soldAt (when the sale really happened) must be within 5 minutes ahead
 *    of and 30 days before the server clock, else 400; more than 7 days
 *    before it is saved and flagged "late_sync" (lateSync: true);
 *  - it becomes createdAt of the sale and of its movements and ledger
 *    entries, unless its business-local month is closed (MonthClose): then the
 *    sale is recorded at server time and soldAt is kept in soldAtOriginal.
 * Returns { createdAt (Date|null = server time), soldAtOriginal, offlineNote, lateSync }.
 */
async function offlineTiming(organizationId, soldAt, now = new Date()) {
    const timing = { createdAt: null, soldAtOriginal: null, offlineNote: null, lateSync: false };
    if (!soldAt) return timing;

    const when = new Date(soldAt);
    if (Number.isNaN(when.getTime())) throw new AppError(400, "soldAt must be a valid date");
    if (when.getTime() - now.getTime() > SOLD_AT_MAX_FUTURE_MS) {
        throw new AppError(400, "soldAt cannot be more than 5 minutes in the future");
    }
    if (now.getTime() - when.getTime() > SOLD_AT_MAX_PAST_MS) {
        throw new AppError(400,
            "This offline sale is more than 30 days old, so it can't be saved. Ask the owner to add it by hand.",
            { code: "OFFLINE_SALE_TOO_OLD", field: "soldAt" });
    }
    timing.lateSync = now.getTime() - when.getTime() > LATE_SYNC_MS;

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

/**
 * The branch an offline sale is recorded in. The sale already happened, so it
 * stays with the branch that sold it, also when the person has moved since or
 * the branch has closed:
 *  - the branch the app sent, when it belongs to this organization;
 *  - else the person's own branch, with a note. A branch of another shop and
 *    one that does not exist are treated exactly the same.
 * Staff can send any branch here, so for them anything but their own branch
 * is flagged "other_branch". The owner has no own branch and no fallback.
 * Returns { branch, reasons, note }.
 */
async function offlineBranch({ organizationId, branchId, ownBranchId, role, session }) {
    const isOwner = role === "admin";
    const find = (_id) => Branch.findOne({ _id, organizationId }).session(session).lean();

    let branch = branchId ? await find(branchId) : null;
    let note = null;
    const kept = Boolean(branch);
    if (!branch && !isOwner) {
        if (!ownBranchId) throw new AppError(400, "No branch assigned to your account");
        branch = await find(ownBranchId);
        if (branchId) note = "Sent for a branch that is not in this shop; saved in the seller's own branch instead";
    }
    if (!branch) throw new AppError(400, "Branch not found or inactive");

    const otherBranch = !isOwner && (kept ? String(branch._id) !== String(ownBranchId ?? "") : Boolean(branchId));
    return {
        branch,
        reasons: [
            ...(otherBranch ? ["other_branch"] : []),
            ...(branch.isActive === false ? ["branch_closed"] : []),
        ],
        note,
    };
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

    const counterSubtotal = items.reduce((s, l) => s + paisa(lineMoney(l, l.quantity, (q, price) => q * price)), 0);
    return paisa(paid) === counterSubtotal - paisa(discount) ? totalAmount : paid;
}

async function createSaleInSession(input, session) {
    const {
        organizationId, userId, paymentType, customerId, ownBranchId = null,
        amountPaid, discount = 0, note, idempotencyKey,
        offline = false, timing = null, canEditPrice = true, moneyAccountId = null,
        role = "cashier", requestHash = null,
    } = input;
    // Taken before the first read, so any stock count approved after this time
    // has seen this sale (see stillToPutBack).
    const syncedAt = new Date();
    // Offline: the effective time of every record (null = now, set by Mongoose).
    const at = timing?.createdAt ? { createdAt: timing.createdAt } : {};

    if (paymentType === "credit" && !customerId) {
        throw new AppError(400, "Credit sales require a customer");
    }

    // Everything below (day close, stock, money account, ledger) uses this
    // branch: the one the sale is really saved in.
    const place = offline
        ? await offlineBranch({ organizationId, branchId: input.branchId, ownBranchId, role, session })
        : { branch: await requireActiveBranch(organizationId, input.branchId, session), reasons: [], note: null };
    const branchId = place.branch._id;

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
    const requestedIds = input.items.map((l) => l.itemId.toString());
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
    const lineQty = input.items.map((l, i) => {
        if (offline) return Math.max(QTY_MIN, roundQty(l.quantity));
        const item = itemMap.get(l.itemId.toString());
        assertQtyForUnit(item.unit, l.quantity, { field: `items.${i}.quantity`, itemName: item.name });
        return roundQty(l.quantity);
    });

    const items = offline
        ? readOfflineLines({ items: input.items, quantities: lineQty, paymentType, amountPaid: round2(amountPaid), discount })
        : input.items;
    if (!offline) assertSoldAs({ items, lineQty, itemMap });

    // An open product has no price until the seller types one. Before the
    // discount rules, which would call a sale of 0 "free".
    const isOpen = (l) => itemMap.get(l.itemId.toString()).openPrice === true;
    const hasOpen = items.some(isOpen);
    if (hasOpen && !offline) {
        for (const [index, l] of items.entries()) {
            if (isOpen(l)) assertPriceGiven({ item: itemMap.get(l.itemId.toString()), index, price: givenPrice(l) });
        }
    }

    // ── Customer ───────────────────────────────────────────────────────────
    let customer = null;
    if (customerId) {
        customer = await Customer.findOne({ _id: customerId, organizationId, ...activeOnly })
            .session(session).lean();
        if (!customer) {
            throw new AppError(400, "Customer not found or does not belong to your organization");
        }
    }
    // Another branch's customer while the shop does not share customers: no
    // credit online; offline the goods are gone, so it is saved and flagged.
    const customerNotShared = paymentType === "credit"
        && !(await branchMayUseCustomer({ organizationId, customer, branchId, session }));
    if (customerNotShared && !offline) throw notShared();

    // ── Totals (checked before any write) ─────────────────────────────────
    const { subtotal, totalAmount } = saleTotals(items, lineQty, discount);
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
    // Offline, nothing but open lines at 0: no price was given, not a discount.
    const noPriceGiven = offline && subtotal <= 0 && items.every(isOpen);
    const discountReasons = noPriceGiven ? [] : assertDiscountRules({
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
    let unreadable = false;
    let floor = 0; // what the sale must bring in, see lineFloor
    let lowest = 0; // the same with the lowest prices of open products, see lineLowest
    let openCost = 0; // the cost of the open products alone, the owner's limit
    let priceLow = false;
    let openBelowCost = false;

    // When an offline sale was really made, also when a closed month moved it.
    const soldAt = offline ? timing?.soldAtOriginal ?? timing?.createdAt : null;
    // Daily products sold at another rate than today's: was it right at that
    // time? One query, only when there is such a line.
    const olderRateIds = soldAt && !isOwner
        ? items.filter((l) => {
            const item = itemMap.get(l.itemId.toString());
            return item.dailyRate === true && !pricedAt(item, l, item.sellingPrice);
        }).map((l) => l.itemId.toString())
        : [];
    const olderRates = olderRateIds.length
        ? await ratesInForce({ organizationId, itemIds: olderRateIds, soldAt, session })
        : new Map();

    for (const [lineIndex, line] of items.entries()) {
        const item = itemMap.get(line.itemId.toString());
        const qty = lineQty[lineIndex];

        // Price rights: online, a different price is refused; offline the
        // counter may have charged an older cached price, so the sale is kept
        // and flagged with the server's current price for review. A daily rate
        // that was right when the sale was made is not another price.
        const atRate = pricedAt(item, line, item.sellingPrice)
            || Boolean(olderRates.get(String(item._id))?.some((rate) => pricedAt(item, line, rate)));
        // Offline only (online it was refused above): an amount that does not
        // belong to the weight, or a pack the product does not have (any more).
        const misfit = offline && !soldAsFits({ item, line, quantity: qty });
        // The price of an open product is the seller's to agree.
        const open = item.openPrice === true;
        const priceChanged = !open && !canEditPrice && !atRate;
        if (priceChanged && !offline) {
            throw new AppError(
                403,
                `You can't change the price of "${item.name}". ${line.packs
                    ? `The price of a whole ${item.pack.name} is ${round2(packPriceAt(item, item.sellingPrice))}.`
                    : `Its price is ${round2(item.sellingPrice)}.`}`
            );
        }
        if (priceChanged || misfit) anyPriceChanged = true;
        if (line.broken) unreadable = true;

        // Online: take stock only if enough is left (atomic, no oversell).
        // Offline: take what the branch has (never below zero); the rest is
        // "short", costed at the item's cost price, and the sale is flagged.
        // Either way batches are consumed oldest first (FIFO).
        const taken = offline
            ? await removeAvailableStockFIFO({ organizationId, branchId, item, qty, userId, session })
            : { ...(await removeStockFIFO({ organizationId, branchId, item, qty, userId, session })), taken: qty, short: 0 };
        const shortQty = taken.short;
        if (shortQty > 0) anyShort = true;
        const shortCost = round2(shortQty * item.costPrice);
        const lineCost = round2(taken.totalCost + shortCost);
        // The below-cost rules compare with quantity x cost, rounded once like
        // the line total. The exact cost of the same weight can be a paisa more
        // or less each time, and a sale at cost must not be refused for that.
        const ruleCost = round2(taken.allocations.reduce((s, a) => s + a.quantity * a.costPrice, 0)) + shortCost;
        const lineTotal = lineMoney(line, qty);
        // At the owner's rate the line's own total is used, so rounding can
        // never refuse a plain sale.
        const lineMin = lineFloor({
            item, cost: ruleCost,
            rateAmount: atRate && !misfit ? lineTotal : lineAmount(qty, item.sellingPrice),
        });
        floor += lineMin;
        if (hasOpen) lowest += lineLowest({ item, quantity: qty, cost: ruleCost, floor: lineMin });
        if (open) {
            openCost += ruleCost;
            const low = checkOpenLine({
                role, item, index: lineIndex, quantity: qty, price: givenPrice(line), lineTotal, cost: ruleCost,
                line, allocations: taken.allocations, offline,
            });
            if (low.priceLow) priceLow = true;
            if (low.belowCost) openBelowCost = true;
        }

        saleItems.push({
            itemId: item._id,
            itemName: item.name,
            quantity: qty,
            // A pack line: the price per unit that was really paid, in full.
            sellingPrice: line.packs ? lineTotal / qty : line.sellingPrice,
            // Not rounded: quantity x this gives the line's cost to the paisa in
            // the books and every report.
            costPriceAtSale: lineCost / qty,
            lineTotal,
            ...soldAsFields({ item, line, quantity: qty }),
            batchAllocations: taken.allocations,
            ...(shortQty > 0 ? { shortQuantity: shortQty } : {}),
            ...(priceChanged || (misfit && !open) ? { listPrice: round2(item.sellingPrice) } : {}),
            ...(open && item.sellingPrice > 0 ? { usualPrice: round2(item.sellingPrice) } : {}),
            ...(open && lineTotal < lineAtLowest({ item, quantity: qty }) ? { lowestPrice: round2(item.minPrice) } : {}),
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

    // Below cost (FIFO cost of what was taken, or the owner's rate for a daily
    // product priced at a loss): refused online for non-owners, and for the owner
    // too on open products (the transaction rolls the stock back), flagged offline.
    let belowCost;
    if (hasOpen) {
        const low = assertNotBelowLowest({
            role, subtotal, totalAmount, totalCost: floor, totalLowest: lowest, openCost,
            flagged: priceLow || openBelowCost, offline,
        });
        belowCost = openBelowCost || low.belowCost;
        priceLow ||= low.priceLow;
    } else belowCost = assertNotBelowCost({ role, totalAmount, totalCost: floor, offline });
    // Made before a stock count that is already approved: these goods are now
    // taken off twice. Offline sales with a time only (one query); a sale that
    // arrives before the approval is handled there instead.
    const countedAt = soldAt
        ? await countedAfter({ organizationId, branchId, itemIds: [...itemMap.keys()], soldAt, session })
        : new Map();
    const reviewReasons = [
        ...(anyShort ? ["short_stock"] : []),
        ...(anyPriceChanged ? ["price_changed"] : []),
        ...(afterDayClose ? ["day_closed"] : []),
        ...discountReasons,
        ...(priceLow ? ["price_low"] : []),
        ...(belowCost ? ["below_cost"] : []),
        ...(timing?.lateSync ? ["late_sync"] : []),
        ...place.reasons,
        ...(customerNotShared ? ["other_branch_customer"] : []),
        ...(countedAt.size ? [SOLD_BEFORE_COUNT] : []),
    ];
    const offlineNote = [
        timing?.offlineNote, place.note,
        unreadable ? "The amount or pack of a line could not be read; its total was worked out from the money paid" : null,
    ].filter(Boolean).join(". ") || null;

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
        ...(idempotencyKey && requestHash ? { clientRequestHash: requestHash } : {}),
        ...(offline ? {
            offline: true,
            syncedAt,
            soldAtOriginal: timing?.soldAtOriginal ?? null,
            offlineNote,
        } : {}),
        ...(reviewReasons.length ? {
            needsReview: true,
            reviewStatus: "pending",
            reviewReasons,
        } : {}),
        ...(countedAt.size ? { countedItems: countedItemsOf(saleItems, countedAt) } : {}),
        ...(afterDayClose ? { afterDayClose: true } : {}),
        ...at,
    }], { session });

    await saveMovements(movements, session);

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

// ── Review of flagged offline sales ────────────────────────────────────────

export const REVIEW_RESOLUTIONS = ["stock_corrected", "accepted", "stock_put_back"];

/** Only the owner decides a sale with one of these reasons. */
export const OWNER_ONLY_REASONS = ["discount_high", "below_cost", "price_low", "other_branch", "other_branch_customer", SOLD_BEFORE_COUNT];

/**
 * Record the review decision on a sale flagged needsReview. Only a pending
 * sale can be reviewed (atomic: two reviewers can't both decide).
 *  - "stock_corrected" says someone fixed the stock (e.g. a stock adjustment
 *    or count), "accepted" says the sale is fine as it is. Neither changes
 *    stock. For a sold_before_count sale both need leaveStock: true, else 409
 *    APP_UPDATE_NEEDED: an old app does not know the stock is wrong.
 *  - "stock_put_back" (sold_before_count only) puts the counted goods back in
 *    the same transaction, see services/soldBeforeCount.js. Returns or a
 *    second decision can't repeat it.
 *
 * Anyone but the owner (role "admin") gets 403 for a sale with an
 * OWNER_ONLY_REASONS reason (REVIEW_OWNER_ONLY) and for a sale they made
 * themselves (REVIEW_OWN_SALE). Both are part of the update's filter too.
 */
export const STOCK_CORRECTED_NEEDS_SHORT =
    "Stock corrected is only for sales that sold more than the branch had. Use accepted instead.";

/**
 * "stock_corrected" needs a short_stock reason. Sales flagged before
 * reviewReasons existed (no reasons stored) were all short_stock ones.
 */
const HAS_SHORT_STOCK = { $or: [{ reviewReasons: "short_stock" }, { reviewReasons: { $exists: false } }] };

export async function reviewSale(input) {
    if (input.resolution !== "stock_put_back") return decide(input, null);

    return runInTransaction(async (session) => {
        const sale = await decide(input, session); // first: a second put-back stops here
        const items = (await stillToPutBack([sale], session)).get(String(sale._id));
        if (!items.length) {
            throw new AppError(400, "There is no stock to put back for this sale. Leave the stock as it is instead.",
                { code: "BUSINESS_RULE", field: "resolution" });
        }
        await putStockBack({ sale, items, userId: input.userId, session });
        sale.countedItems = items; // what was really put back
        await sale.save({ session });
        return sale;
    });
}

/** Claim the pending sale with the decision, or throw why it can't be decided like this. */
async function decide({ organizationId, saleId, allowedBranchId, userId, role, resolution, note, leaveStock = false }, session) {
    const isOwner = role === "admin";
    const filter = { _id: saleId, organizationId, needsReview: true };
    if (allowedBranchId) filter.branchId = allowedBranchId;
    const putBack = resolution === "stock_put_back";

    const updated = await Sale.findOneAndUpdate(
        {
            ...filter,
            reviewStatus: "pending",
            $and: [
                {},
                ...(isOwner ? [] : [{ createdBy: { $ne: userId }, reviewReasons: { $nin: OWNER_ONLY_REASONS } }]),
                ...(resolution === "stock_corrected" ? [HAS_SHORT_STOCK] : []),
                ...(putBack ? [{ reviewReasons: SOLD_BEFORE_COUNT }] : []),
                ...(!putBack && !leaveStock ? [{ reviewReasons: { $ne: SOLD_BEFORE_COUNT } }] : []),
            ],
        },
        { $set: { reviewStatus: resolution, reviewedBy: userId, reviewedAt: new Date(), reviewNote: note || null } },
        { returnDocument: "after", session }
    );
    if (updated) return updated;

    const existing = await Sale.findOne(filter).select("reviewStatus reviewReasons createdBy").session(session).lean();
    if (!existing) throw new AppError(404, "Sale not found or does not need review");
    if (existing.reviewStatus !== "pending") {
        throw new AppError(409, `This sale was already reviewed (${existing.reviewStatus})`);
    }
    const reasons = existing.reviewReasons;
    if (!isOwner) {
        if (reasons?.some((r) => OWNER_ONLY_REASONS.includes(r))) {
            throw new AppError(403, "Only the owner can decide this sale.", { code: "REVIEW_OWNER_ONLY" });
        }
        if (String(existing.createdBy) === String(userId)) {
            throw new AppError(403, "You made this sale, so someone else must check it.", { code: "REVIEW_OWN_SALE" });
        }
    }
    if (putBack) {
        throw new AppError(400, "Only a sale made before a stock count can have its stock put back.",
            { code: "BUSINESS_RULE", field: "resolution" });
    }
    if (resolution === "stock_corrected" && reasons && !reasons.includes("short_stock")) {
        throw new AppError(400, STOCK_CORRECTED_NEEDS_SHORT, { code: "BUSINESS_RULE", field: "resolution" });
    }
    // Still pending and allowed, so leaveStock is what is missing.
    throw new AppError(409, "Please update the app to decide this sale", { code: "APP_UPDATE_NEEDED" });
}
