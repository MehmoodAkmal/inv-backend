import { EXPENSE_CATEGORIES } from "../../Schemas/expense.js";
import { round2 } from "../../utils/transaction.js";
import { splitLots } from "../transferLots.js";
import { LedgerRuleError } from "./errors.js";

/**
 * Posting rules (plans/general-ledger-phase2.md sections 4 and 6). Pure
 * functions: they get the SAVED source documents (plus the resolved money
 * account) and return a draft, or null when nothing should post.
 *
 *   draft = { date, sourceType, sourceId, postingKey, memo?, createdBy?,
 *             sourceCreatedAt?, lines: [{ account, branchId, debit, credit }] }
 *
 * `account` is a systemKey ("ar", "expense:rent", ...), { moneyAccountId }
 * for a stored money account, or { drawerOf: branchId } for a branch's cash
 * drawer. `branchId` is the line's partition (null = Head office). The
 * rules do NOT add the "ho_account" lines; postingService does, per
 * partition. Hooks must be pure functions of the saved documents, because
 * the driver may re-run a transaction closure and the repost script
 * re-derives drafts from the same documents.
 *
 * `money` is what moneyAccountService.resolveMoneyAccount returned:
 * { moneyAccountId (null = drawer), branchId (the money line's partition) }.
 */

const line = (account, branchId, debit, credit) => ({
    account,
    branchId: branchId ?? null,
    debit: debit ? round2(debit) : 0,
    credit: credit ? round2(credit) : 0,
});

const moneyRef = (money) => (money?.moneyAccountId
    ? { moneyAccountId: money.moneyAccountId }
    : { drawerOf: money?.branchId ?? null });

const need = (value, what) => {
    if (value === undefined || value === null) throw new LedgerRuleError(`missing ${what}`);
    return value;
};

/** systemKey of the chart account of an expense category (unknown falls back to misc). */
export const expenseAccountKey = (category) => (
    EXPENSE_CATEGORIES.includes(category) ? `expense:${category}` : "expense:misc"
);

/**
 * #4 Customer payment: Dr money (its branch), Cr AR (the customer's branch).
 * A payment undone (type "payment_reversal") swaps the sides and is dated the
 * day it was undone, so the drawer of a closed day and a closed month stay as
 * they are. `reversesKey` names the entry it reverses, if there is one: a
 * payment from before go-live has none, it is inside the opening balances.
 */
export function customerPaymentDraft({ entry, customer, money }) {
    if (entry.atSale) return null; // inside the sale's own entry
    const amount = round2(entry.amount);
    if (!(amount > 0)) return null;
    need(money, "money account");
    const undone = entry.type === "payment_reversal";
    const side = (account, branchId, debit, credit) => (undone
        ? line(account, branchId, credit, debit) : line(account, branchId, debit, credit));
    return {
        date: entry.createdAt,
        sourceType: "customer_payment",
        sourceId: entry._id,
        postingKey: `cpay:${entry._id}`,
        ...(undone ? { reversesKey: `cpay:${entry.reversesEntryId}` } : {}),
        memo: undone ? "Customer payment undone" : "Customer payment",
        createdBy: entry.createdBy,
        lines: [
            side(moneyRef(money), money.branchId, amount, 0),
            side("ar", need(customer, "customer").branchId, 0, amount),
        ],
    };
}

/** #7 Supplier payment: Dr AP (Head office), Cr money. */
export function supplierPaymentDraft({ entry, money }) {
    const amount = round2(entry.amount);
    if (!(amount > 0)) return null;
    need(money, "money account");
    return {
        date: entry.createdAt,
        sourceType: "supplier_payment",
        sourceId: entry._id,
        postingKey: `spay:${entry._id}`,
        memo: "Supplier payment",
        createdBy: entry.createdBy,
        lines: [
            line("ap", null, amount, 0),
            line(moneyRef(money), money.branchId, 0, amount),
        ],
    };
}

/** #8 Supplier opening balance (only when we owe them): Dr OBE, Cr AP, both Head office. */
export function supplierOpeningDraft({ supplier, userId }) {
    const amount = round2(supplier.openingBalance);
    if (!(amount > 0)) return null;
    return {
        date: supplier.createdAt,
        sourceType: "supplier_opening",
        sourceId: supplier._id,
        postingKey: `sopen:${supplier._id}`,
        memo: "Supplier opening balance",
        createdBy: userId,
        lines: [
            line("opening_balance_equity", null, amount, 0),
            line("ap", null, 0, amount),
        ],
    };
}

/** #9 Customer opening balance (only when they owe us): Dr AR (customer branch), Cr OBE (HO). */
export function customerOpeningDraft({ customer, userId }) {
    const amount = round2(customer.openingBalance);
    if (!(amount > 0)) return null;
    return {
        date: customer.createdAt,
        sourceType: "customer_opening",
        sourceId: customer._id,
        postingKey: `copen:${customer._id}`,
        memo: "Customer opening balance",
        createdBy: userId,
        lines: [
            line("ar", customer.branchId, amount, 0),
            line("opening_balance_equity", null, 0, amount),
        ],
    };
}

/**
 * #14 Expense: Dr the category account (the expense's branch), Cr money.
 * `version` is the counter in the key (exp:<id>:<n>); an edit posts n+1.
 * sourceCreatedAt lets postingService skip an expense that predates go-live.
 */
export function expenseDraft({ expense, money, version = 1, userId }) {
    const amount = round2(expense.amount);
    if (!(amount > 0)) return null;
    need(money, "money account");
    return {
        date: expense.date,
        sourceType: "expense",
        sourceId: expense._id,
        postingKey: `exp:${expense._id}:${version}`,
        memo: `Expense: ${expense.category}`,
        createdBy: userId ?? expense.createdBy,
        sourceCreatedAt: expense.createdAt,
        lines: [
            line(expenseAccountKey(expense.category), expense.branchId, amount, 0),
            line(moneyRef(money), money.branchId, 0, amount),
        ],
    };
}

/**
 * #15 Salary payout: payments[index] of a SalaryPayment document. The array
 * is append-only, so the index is a stable key. Legacy entries (made before
 * payments[] existed) are never posted.
 */
export function salaryDraft({ doc, index, money }) {
    const entry = doc.payments?.[index];
    if (!entry || entry.legacy) return null;
    const signed = round2(entry.amount);
    if (!signed) return null;
    need(money, "money account");
    const branchId = entry.branchId ?? doc.branchId;
    const amount = Math.abs(signed);
    // A negative amount is a reversal of an earlier payout: the sides swap
    // (Dr money / Cr salary expense). The original entry is never touched.
    return {
        date: entry.paidAt,
        sourceType: "salary",
        sourceId: doc._id,
        postingKey: `sal:${doc._id}:${index}`,
        memo: signed < 0 ? `Salary ${doc.month} (reversed)` : `Salary ${doc.month}`,
        createdBy: entry.createdBy,
        lines: signed < 0
            ? [line(moneyRef(money), money.branchId, amount, 0), line("expense:salary", branchId, 0, amount)]
            : [line("expense:salary", branchId, amount, 0), line(moneyRef(money), money.branchId, 0, amount)],
    };
}

// ── Stock and sales rules (step 2b) ──────────────────────────────────────

/** Signed Stock differences line: amount > 0 is a debit (a loss), < 0 a credit (a gain). */
const sdLine = (branchId, amount) => (amount >= 0
    ? line("stock_differences", branchId, amount, 0)
    : line("stock_differences", branchId, 0, -amount));

/**
 * Is this batch "found stock"? allocateFIFO makes a batch called
 * GAPFILL-<Date.now() in base 36> when a branch has fewer batch units than
 * stock units (legacy stock). Such a batch is stock the ledger never saw, so
 * taking from it posts Dr Inventory / Cr Stock differences first (the gap
 * guard). Only a gap batch made AT OR AFTER go-live counts: one made earlier
 * is already inside the opening Inventory. `since` = ledger.startedAt (a Date
 * or ms); with no `since` every numeric GAPFILL- stamp counts.
 * Old gap batches were called OPENING-<stamp>; they all predate go-live, so they are
 * already in the opening Inventory and never count. stockService refuses user batch
 * numbers that start with GAPFILL-, so a typed name cannot fake found stock.
 * Step 2c: fillBatchGaps (the go-live batches) MUST use a different prefix, GOLIVE-.
 */
export function isFoundBatch(batchNumber, since = 0) {
    const m = /^GAPFILL-([0-9A-Z]+)$/.exec(String(batchNumber ?? ""));
    if (!m) return false;
    const madeAt = parseInt(m[1], 36);
    return Number.isFinite(madeAt) && madeAt >= new Date(since).getTime();
}

/**
 * Value of FIFO allocations [{ batchNumber, quantity, costPrice, value? }]:
 * { total, found } in rupees, `found` = the part from gap batches (see
 * isFoundBatch). Each is rounded once, over the whole list. `value` is the
 * exact cost taken from the lot; adjustments, and older sales and transfers,
 * do not store it and use quantity x cost.
 */
export function allocationValue(allocations = [], since = 0) {
    let total = 0;
    let found = 0;
    for (const a of allocations) {
        const v = a.value ?? a.quantity * a.costPrice;
        total += v;
        if (isFoundBatch(a.batchNumber, since)) found += v;
    }
    return { total: round2(total), found: round2(found) };
}

const sum2 = (rows, fn) => round2(rows.reduce((s, r) => s + fn(r), 0));

/**
 * #1/#2 Sale (online and offline, one rule).
 *   Dr money (amountPaid)  Dr AR (balanceDue, the customer's home branch)
 *   Dr Discounts given     Cr Sales (subtotal)
 *   Dr COGS = sum of round2(qty x costPriceAtSale)
 *     (costPriceAtSale is not rounded, so this is the line's exact cost)
 *   Cr Inventory = the value of the allocations (allocationValue)
 *   Stock differences takes COGS - Inventory (short-sold units are in COGS
 *   but never left the shelf: a credit; older sales, whose costPriceAtSale was
 *   rounded: a few paisa either way)
 *   gap guard: Dr Inventory / Cr Stock differences for found stock.
 * `money` = { moneyAccountId (null = drawer), branchId } of the paid part.
 * `ledger.startedAt` feeds the gap guard. Date = sale.createdAt (soldAt for
 * an offline sale); postingService clamps it to go-live.
 */
export function saleDraft({ sale, customer, money, ledger }) {
    const branchId = sale.branchId;
    const paid = round2(sale.amountPaid);
    const due = round2(sale.balanceDue);
    const allocs = sale.items.flatMap((i) => i.batchAllocations ?? []);
    const { total: inventory, found } = allocationValue(allocs, ledger?.startedAt ?? 0);
    const cogs = sum2(sale.items, (i) => round2(i.quantity * i.costPriceAtSale));

    const lines = [];
    if (paid > 0) lines.push(line(moneyRef(need(money, "money account")), money.branchId, paid, 0));
    if (due > 0) lines.push(line("ar", need(customer, "customer").branchId, due, 0));
    lines.push(
        line("discounts_given", branchId, sale.discount, 0),
        line("sales", branchId, 0, sale.subtotal),
        line("cogs", branchId, cogs, 0),
        line("inventory", branchId, 0, inventory),
        sdLine(branchId, round2(inventory - cogs)),
    );
    if (found > 0) lines.push(line("inventory", branchId, found, 0), line("stock_differences", branchId, 0, found));
    return {
        date: sale.createdAt,
        sourceType: "sale",
        sourceId: sale._id,
        postingKey: `sale:${sale._id}`,
        memo: sale.offline ? "Sale (offline)" : "Sale",
        createdBy: sale.createdBy,
        lines,
    };
}

/**
 * #3 Return of a sale (corrected discount split, plan 1.1 f).
 *   Dr Sales returns (subtotal, gross)  Cr Discounts given (the discount share)
 *   Cr AR (creditApplied, customer's branch)  Cr money (cashRefund)
 *   Dr Inventory / Cr COGS (totalCost); when restocked is false (damaged or
 *   expired goods that did not go back on the shelf): Dr Stock differences / Cr COGS
 * The residual between subtotal - discountShare and totalRefund (only when
 * the refund was clamped) goes to Discounts given on the matching side.
 */
export function returnDraft({ saleReturn, customer, money }) {
    const r = saleReturn;
    const branchId = r.branchId;
    const subtotal = round2(r.subtotal);
    const credit = round2(r.creditApplied);
    const cash = round2(r.cashRefund);
    const cost = round2(r.totalCost);
    const discount = round2(subtotal - round2(r.totalRefund)); // = discountShare, plus any clamp residual
    const lines = [line("sales_returns", branchId, subtotal, 0)];
    if (discount >= 0) lines.push(line("discounts_given", branchId, 0, discount));
    else lines.push(line("discounts_given", branchId, -discount, 0));
    if (credit > 0) lines.push(line("ar", need(customer, "customer").branchId, 0, credit));
    if (cash > 0) lines.push(line(moneyRef(need(money, "money account")), money.branchId, 0, cash));
    // A written-off return (restocked false) never went back on the shelf: the cost is a stock
    // loss (Dr Stock differences) instead of Dr Inventory. COGS is netted either way.
    lines.push(line(r.restocked === false ? "stock_differences" : "inventory", branchId, cost, 0), line("cogs", branchId, 0, cost));
    return {
        date: r.createdAt,
        sourceType: "return",
        sourceId: r._id,
        postingKey: `return:${r._id}`,
        memo: "Sales return",
        createdBy: r.createdBy,
        lines,
    };
}

/**
 * What a stock in is worth: the saved amount, the same as on the bill and in
 * the supplier's account. An older lot has none: quantity x cost, as it was posted.
 */
export const stockInValue = (batch) => batch.value ?? round2(batch.initialQuantity * batch.costPrice);

/**
 * #5/#6 Stock in (also product-create opening stock).
 *   Dr Inventory (stockInValue, the batch's branch)
 *   with a supplier: Cr AP (HO); when paid also Dr AP / Cr money (`paid`)
 *   no supplier + a non-drawer account: Cr that account
 *   no supplier + drawer or none: Cr Owner capital (owner decision: the
 *     backend cannot tell "paid from the drawer" from "not paid at all")
 * `paid` = the paid part from the supplier's payment row (0 without one).
 * `money` = { moneyAccountId, branchId } of batch.paidFromAccountId, null when absent.
 */
export function stockInDraft({ batch, supplier, paid = 0, money = null, userId }) {
    const value = stockInValue(batch);
    if (!(value > 0)) return null;
    const branchId = batch.branchId;
    const lines = [line("inventory", branchId, value, 0)];
    if (supplier) {
        const paidNow = Math.min(round2(paid), value);
        lines.push(line("ap", null, 0, value));
        if (paidNow > 0) {
            lines.push(line("ap", null, paidNow, 0));
            lines.push(line(moneyRef(money ?? { branchId }), (money ?? { branchId }).branchId, 0, paidNow));
        }
    } else if (money?.moneyAccountId) {
        lines.push(line(moneyRef(money), money.branchId, 0, value));
    } else {
        lines.push(line("owner_capital", null, 0, value));
    }
    return {
        date: batch.createdAt,
        sourceType: "stock_in",
        sourceId: batch._id,
        postingKey: `stockin:${batch._id}`,
        memo: supplier ? "Stock in (supplier)" : "Stock in",
        createdBy: userId ?? batch.createdBy,
        lines,
    };
}

/**
 * A wrong stock in undone (a "purchase_reversal" movement), dated when it was
 * undone, for the value saved on the movement (a part of the lot, or all).
 *   Cr Inventory (the lot's branch)
 *   Dr AP (HO) with a supplier: we owe less, or it becomes an advance
 *   Dr Owner capital without one
 * No money line on purpose: what was paid stays paid. One lot can be undone in
 * parts, so the entry has no reversalOf; it shares the lot as its source.
 */
export function stockInReversalDraft({ movement }) {
    const value = round2(movement.value);
    if (!(value > 0)) return null;
    return {
        date: movement.createdAt,
        sourceType: "stock_in",
        sourceId: need(movement.batchId, "stock lot"),
        postingKey: `stockin-rev:${movement._id}`,
        memo: movement.supplierId ? "Stock in undone (supplier)" : "Stock in undone",
        createdBy: movement.createdBy,
        lines: [
            line(movement.supplierId ? "ap" : "owner_capital", null, value, 0),
            line("inventory", movement.branchId, 0, value),
        ],
    };
}

/**
 * #10 Applied stock adjustment (create, approve and count correction).
 * Removal: Dr Stock differences / Cr Inventory (costValue); gap guard for
 * found stock. Addition: Dr Inventory / Cr Stock differences. A pending or
 * rejected adjustment never reaches this rule.
 */
export function adjustmentDraft({ adj, ledger, userId }) {
    const value = round2(adj.costValue);
    if (!(value > 0)) return null;
    const branchId = adj.branchId;
    const lines = [];
    if (adj.quantityChange < 0) {
        const { found } = allocationValue(adj.batchAllocations ?? [], ledger?.startedAt ?? 0);
        lines.push(line("stock_differences", branchId, value, 0), line("inventory", branchId, 0, value));
        if (found > 0) lines.push(line("inventory", branchId, found, 0), line("stock_differences", branchId, 0, found));
    } else {
        lines.push(line("inventory", branchId, value, 0), line("stock_differences", branchId, 0, value));
    }
    return {
        date: adj.appliedAt,
        sourceType: "adjustment",
        sourceId: adj._id,
        postingKey: `adj:${adj._id}`,
        memo: `Stock adjustment (${adj.reason})`,
        createdBy: userId ?? adj.createdBy,
        lines,
    };
}

/**
 * #11 Transfer sent: Dr Stock in transit (totalValue) / Cr Inventory
 * (allocation value) at the SENDING branch; found stock and the rounding
 * remainder go to Stock differences.
 */
export function transferSendDraft({ transfer, ledger, userId }) {
    const branchId = transfer.fromBranchId;
    const transit = round2(transfer.totalValue);
    const allocs = transfer.items.flatMap((i) => i.batchAllocations ?? []);
    const { total: inventory, found } = allocationValue(allocs, ledger?.startedAt ?? 0);
    if (!(transit > 0) && !(inventory > 0)) return null;
    const lines = [
        line("stock_in_transit", branchId, transit, 0),
        line("inventory", branchId, 0, inventory),
        sdLine(branchId, round2(inventory - transit)),
    ];
    if (found > 0) lines.push(line("inventory", branchId, found, 0), line("stock_differences", branchId, 0, found));
    return {
        date: transfer.sentAt ?? transfer.createdAt,
        sourceType: "transfer_send",
        sourceId: transfer._id,
        postingKey: `trf-send:${transfer._id}`,
        memo: `Transfer ${transfer.transferNumber} sent`,
        createdBy: userId ?? transfer.sentBy,
        lines,
    };
}

/** Value of the lots that arrived, from the saved (received) transfer. */
const receivedValue = (transfer) => sum2(transfer.items, (line_) => {
    const qty = line_.receivedQuantity ?? line_.quantity;
    const fallback = line_.quantity > 0 ? line_.costValue / line_.quantity : 0;
    return splitLots(line_.batchAllocations ?? [], qty, fallback)
        .received.reduce((s, l) => s + (l.value ?? l.quantity * l.costPrice), 0);
});

/**
 * #12 Transfer received (from the updated document): Cr Stock in transit
 * (totalValue) at the sender, Dr Inventory (received lots) at the receiver,
 * the difference (the shortfall, plus rounding) Dr Stock differences at the
 * sender.
 */
export function transferReceiveDraft({ transfer, userId }) {
    const transit = round2(transfer.totalValue);
    const inventory = receivedValue(transfer);
    const lines = [
        line("stock_in_transit", transfer.fromBranchId, 0, transit),
        line("inventory", transfer.toBranchId, inventory, 0),
        sdLine(transfer.fromBranchId, round2(transit - inventory)),
    ];
    return {
        date: transfer.receivedAt,
        sourceType: "transfer_receive",
        sourceId: transfer._id,
        postingKey: `trf-recv:${transfer._id}`,
        memo: `Transfer ${transfer.transferNumber} received`,
        createdBy: userId ?? transfer.receivedBy,
        lines,
    };
}

/** #13 Transfer cancelled: the reverse of the send, at the sending branch. */
export function transferCancelDraft({ transfer, userId }) {
    const branchId = transfer.fromBranchId;
    const transit = round2(transfer.totalValue);
    const inventory = sum2(transfer.items, (l) => (l.batchAllocations?.length
        ? l.batchAllocations.reduce((s, a) => s + (a.value ?? a.quantity * a.costPrice), 0)
        : l.costValue));
    return {
        date: transfer.cancelledAt,
        sourceType: "transfer_cancel",
        sourceId: transfer._id,
        postingKey: `trf-cancel:${transfer._id}`,
        memo: `Transfer ${transfer.transferNumber} cancelled`,
        createdBy: userId ?? transfer.cancelledBy,
        lines: [
            line("inventory", branchId, inventory, 0),
            line("stock_in_transit", branchId, 0, transit),
            sdLine(branchId, round2(transit - inventory)),
        ],
    };
}

/**
 * #10 Stock count approval: ONE entry for the whole count (key count:<id>)
 * instead of one per corrected line. `adjustments` = the applied
 * count_correction adjustments (with costValue and batchAllocations).
 * Removals: Dr Stock differences / Cr Inventory (sum of costValue), with the
 * found-stock part (gap guard) summed over the lines; additions: the reverse.
 * Sums are taken in integer paisa of the per-line costValue, so the total
 * equals the per-line figures. Nothing to post when there is no value.
 */
export function stockCountDraft({ count, adjustments, ledger, userId }) {
    const branchId = count.branchId;
    let removed = 0;
    let added = 0;
    let found = 0;
    let at = null;
    for (const a of adjustments) {
        const cents = Math.round(round2(a.costValue) * 100);
        if (a.quantityChange < 0) {
            removed += cents;
            found += Math.round(allocationValue(a.batchAllocations ?? [], ledger?.startedAt ?? 0).found * 100);
        } else added += cents;
        if (a.appliedAt && (!at || a.appliedAt > at)) at = a.appliedAt;
    }
    if (removed === 0 && added === 0) return null;
    return {
        date: at ?? count.approvedAt ?? new Date(),
        sourceType: "adjustment",
        sourceId: count._id,
        postingKey: `count:${count._id}`,
        memo: "Stock count correction",
        createdBy: userId,
        lines: [
            line("stock_differences", branchId, removed / 100, 0),
            line("inventory", branchId, 0, removed / 100),
            line("inventory", branchId, found / 100, 0),
            line("stock_differences", branchId, 0, found / 100),
            line("inventory", branchId, added / 100, 0),
            line("stock_differences", branchId, 0, added / 100),
        ],
    };
}

// ── Day close and go-live (step 2c) ───────────────────────────────────────

/**
 * #16 Day close of one branch (plan section 8, worked example 6e).
 *
 *   trueUp = countedCash - ledgerDrawerBalance(B, as of closedAt)
 *     (NOT the stored `difference`: it self-corrects when the owner typed a
 *     different opening cash, and after late items)
 *   trueUp > 0: Dr Drawer(B) / Cr Cash short/over (B)
 *   trueUp < 0: Dr Cash short/over (B) / Cr Drawer(B)
 *   handedOver > 0: Dr handed-to account / Cr Drawer(B)
 *     handedTo = { moneyAccountId, branchId }; moneyAccountId null = "Cash
 *     with owner" (Head office). Only when leftInDrawer was given.
 * One entry, key dclose:<closeId>, dated closedAt (postingService clamps it
 * to go-live). Returns null when there is nothing to post.
 * `drawerBalance` is the ledger balance of the branch's drawer as of
 * closedAt, BEFORE this entry.
 */
export function dayCloseDraft({ close, drawerBalance, handedTo = null }) {
    const branchId = close.branchId;
    const trueUp = round2(round2(close.countedCash) - round2(drawerBalance));
    const handed = close.leftInDrawer == null ? 0 : round2(close.handedOver ?? 0);
    const drawer = { drawerOf: branchId };
    const lines = [];
    if (trueUp > 0) lines.push(line(drawer, branchId, trueUp, 0), line("cash_short_over", branchId, 0, trueUp));
    else if (trueUp < 0) lines.push(line("cash_short_over", branchId, -trueUp, 0), line(drawer, branchId, 0, -trueUp));
    if (handed > 0) {
        const to = handedTo?.moneyAccountId
            ? { ref: { moneyAccountId: handedTo.moneyAccountId }, branch: handedTo.branchId ?? null }
            : { ref: "cash_with_owner", branch: null };
        lines.push(line(to.ref, to.branch, handed, 0), line(drawer, branchId, 0, handed));
    }
    if (lines.length === 0) return null;
    return {
        date: close.closedAt,
        sourceType: "day_close",
        sourceId: close._id,
        postingKey: `dclose:${close._id}`,
        memo: `Day close ${close.date}`,
        createdBy: close.decidedBy ?? close.closedBy,
        lines,
    };
}

const paisaOf = (v) => Math.round(round2(v) * 100);

/**
 * Phase 5: owner money moves (MoneyMovement). Money lines always name the
 * stored account ({ moneyAccountId }, drawers too) in the account's own
 * branch partition; Owner capital and Drawings are Head office. The
 * ho_account lines are added by postingService, as for every other draft.
 *   capital   Dr money(to)           / Cr owner_capital
 *   drawings  Dr drawings            / Cr money(from)
 *   transfer  Dr money(to)           / Cr money(from)
 */
const MOVE_LABEL = { capital: "Capital introduced", drawings: "Owner drawings", transfer: "Money transfer" };

export function moneyMoveDraft({ move, userId }) {
    const amount = round2(move.amount);
    if (!(amount > 0)) throw new LedgerRuleError("a money move needs an amount above zero");
    const kind = move.kind;
    let lines;
    if (kind === "capital") {
        need(move.toAccountId, "to account");
        lines = [
            line({ moneyAccountId: move.toAccountId }, move.toBranchId, amount, 0),
            line("owner_capital", null, 0, amount),
        ];
    } else if (kind === "drawings") {
        need(move.fromAccountId, "from account");
        lines = [
            line("drawings", null, amount, 0),
            line({ moneyAccountId: move.fromAccountId }, move.fromBranchId, 0, amount),
        ];
    } else if (kind === "transfer") {
        need(move.fromAccountId, "from account");
        need(move.toAccountId, "to account");
        if (String(move.fromAccountId) === String(move.toAccountId)) throw new LedgerRuleError("a transfer needs two different accounts");
        lines = [
            line({ moneyAccountId: move.toAccountId }, move.toBranchId, amount, 0),
            line({ moneyAccountId: move.fromAccountId }, move.fromBranchId, 0, amount),
        ];
    } else {
        throw new LedgerRuleError(`unknown money move kind ${kind}`);
    }
    const note = move.note ? `: ${move.note}` : "";
    return {
        date: move.date,
        sourceType: "money_move",
        sourceId: move._id,
        postingKey: `move:${move._id}`,
        memo: `${MOVE_LABEL[kind]}${note}`,
        createdBy: userId ?? move.createdBy,
        lines,
    };
}

/**
 * Customer write-off (bad debt; plans/customer-write-off.md section 2.2). Pure.
 * Dr Bad debts / Cr Customer dues, BOTH on the branch snapshot stored on the
 * write-off (the customer's home branch then), so one partition and no Head
 * office lines. Uses the snapshot, never the live customer, so repost is exact.
 */
export function customerWriteOffDraft({ writeOff, userId }) {
    const amount = round2(writeOff.amount);
    if (!(amount > 0)) throw new LedgerRuleError("a write-off needs an amount above zero");
    const branchId = need(writeOff.branchId, "branch");
    return {
        date: writeOff.createdAt,
        sourceType: "customer_writeoff",
        sourceId: writeOff._id,
        postingKey: `wo:${writeOff._id}`,
        memo: `Bad debt: ${writeOff.customerName ?? "customer"}`.slice(0, 200),
        sourceCreatedAt: writeOff.createdAt,
        createdBy: userId ?? writeOff.createdBy,
        lines: [
            line("bad_debts", branchId, amount, 0),
            line("ar", branchId, 0, amount),
        ],
    };
}

/**
 * Owner manual journal (plans/general-ledger-phase6.md section 1.4). Pure.
 * `journal` is the saved ManualJournal; its lines are what the owner typed,
 * with the branch already decided by the service (a money account's own
 * branch). Lines name their account by id ({ accountId }). The Head office
 * account lines of each branch partition are added by postingService.
 */
export function manualJournalDraft({ journal, userId }) {
    const typed = journal.lines ?? [];
    if (typed.length < 2) throw new LedgerRuleError("a manual journal needs at least 2 lines");
    const lines = typed.map((l) => line({ accountId: need(l.accountId, "account") }, l.branchId, l.debit, l.credit));
    return {
        date: journal.date,
        sourceType: "manual_journal",
        sourceId: journal._id,
        postingKey: `manual:${journal._id}`,
        memo: `Manual: ${journal.reason}`,
        createdBy: userId ?? journal.createdBy,
        lines,
    };
}

/**
 * Go-live opening entry (key "opening"). Pure.
 *   debitBalances  [{ account, branchId, amount }] amounts are debit-positive
 *                  (a negative amount is a credit): Inventory, Stock in
 *                  transit, Customer dues (net per branch), and every money
 *                  account (typed by the owner, always >= 0).
 *   apBalance      Supplier dues, credit-positive (net; negative = advances).
 * Opening balance equity (Head office) is the balancing figure: the owner's
 * capital at start. Returns { draft, capital } (capital in rupees, > 0 is a
 * credit; a business that owes more than it owns has a negative capital).
 * An empty business has nothing to post: draft is null.
 */
export function openingDraft({ organizationId, startedAt, userId, debitBalances, apBalance = 0 }) {
    const lines = [];
    let net = 0; // debit - credit, in paisa, before the balancing line
    for (const b of debitBalances) {
        const p = paisaOf(b.amount);
        if (p === 0) continue;
        net += p;
        lines.push(p > 0 ? line(b.account, b.branchId, p / 100, 0) : line(b.account, b.branchId, 0, -p / 100));
    }
    const ap = paisaOf(apBalance);
    if (ap !== 0) {
        net -= ap;
        lines.push(ap > 0 ? line("ap", null, 0, ap / 100) : line("ap", null, -ap / 100, 0));
    }
    const capital = net / 100;
    if (net !== 0) lines.push(net > 0 ? line("opening_balance_equity", null, 0, net / 100) : line("opening_balance_equity", null, -net / 100, 0));
    return {
        capital,
        draft: lines.length === 0 ? null : {
            date: startedAt,
            sourceType: "opening",
            sourceId: organizationId,
            postingKey: "opening",
            memo: "Opening balances",
            createdBy: userId,
            lines,
        },
    };
}
