import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import DayClose from "../Schemas/dayClose.js";
import Branch from "../Schemas/branch.js";
import Expense from "../Schemas/expense.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import MoneyMovement from "../Schemas/moneyMovement.js";
import DayCloseChange from "../Schemas/dayCloseChange.js";
import { AppError, round2, runInTransaction } from "../utils/transaction.js";
import { drawerIdsOf, inDrawer, drawerAccountIds, resolveHandoverAccount } from "./moneyAccountService.js";
import { lockBranchCash } from "./dayLockService.js";
import { postApprovedCloses } from "./ledger/dayCloseHooks.js";
import {
    addDays, addMonthsToFirst, businessTimeZone, localMidnight, parseDateString, todayLocal,
} from "../utils/period.js";

/**
 * Day close: count the cash drawer of one branch for one business-local day.
 *
 * Expected cash for branch B on local day D (D = [local midnight, next local midnight)):
 *   cashSales            Σ Sale.amountPaid of B's sales on D — the full amount of
 *                        cash sales plus the part paid up front on credit sales
 *   − cashRefunds        Σ SaleReturn.cashRefund of returns recorded at B on D
 *   + customerPaymentsCash  Σ LedgerEntry.amount, type "payment", recorded at B on D,
 *                        EXCLUDING the up-front payment entry a credit sale writes
 *                        (that cash is already in cashSales).
 *
 * Telling the two kinds of payment entry apart: credit sales now mark their
 * up-front entry `atSale: true`. Entries written before that field existed are
 * recognised by what the sale wrote: referenceSaleId set, note exactly
 * "Partial payment at time of sale", and no clientRequestId (POST /payments
 * never writes that note itself; it is only there if a user typed it).
 * All customer payments are assumed to be cash: LedgerEntry has no payment method.
 *
 * Money out of the drawer (all of it is subtracted; there is no "paid by bank"
 * field, so every payment is assumed to come from the drawer):
 *   − expensesPaid       Σ Expense.amount of B's expenses dated on D
 *   − supplierPayments   Σ SupplierLedger.amount, type "payment", recorded at B on D
 *                        (includes the part paid at stock in, stored the same way)
 *   − salaryPayments     Σ SalaryPayment.payments[].amount paid from B on D,
 *                        skipping `legacy` entries (back-filled from records made
 *                        before payments[] existed; their real payout time is unknown)
 * Owner money moves (Phase 5b): active MoneyMovement documents of day D whose
 * from/to account is this branch's drawer: + movesIn (capital, transfer in),
 * − movesOut (drawings, transfer out, bank deposit). Reversed moves ignored.
 * Payments undone: − paymentsUndone, the "payment_reversal" entries made on D.
 * customerPaymentsCash keeps the payment on the day it was made, so a day that
 * is already closed never changes.
 * expensesIncluded: true. expectedCash may be negative (more paid out than came in).
 * expensesPaidCash (old field) mirrors expensesPaid for old clients.
 *
 * Money accounts (General ledger Phase 1): every figure above counts only
 * money that went into / came out of THIS DRAWER. A record whose money
 * account (Sale/LedgerEntry/SupplierLedger/Expense moneyAccountId,
 * SaleReturn refundAccountId, salary payments[].moneyAccountId) is set and
 * is not the branch's drawer is left out, and its amount is shown in
 * breakdown.notInDrawer { sales, customerPayments, refunds, expenses,
 * supplierPayments, salary, paymentsUndone } instead. Records without the field (all old
 * ones) are drawer money. The detail counts are drawer-only too (each
 * count matches its breakdown amount); detail.notInDrawerCount counts the
 * records whose money went to another account.
 *
 * Opening cash (Step B): expectedCash() stays the day's NET (no opening
 * cash). It also returns openingSuggested = leftInDrawer of the previous
 * close of the branch (latest date < D, not rejected; null when there is
 * none or it was saved before Step B) and openingFrom = that close's date.
 * A saved close stores expectedCash = openingCash + net, so
 * difference = countedCash − (openingCash + net). Closes saved before Step B
 * have no openingCash: their expectedCash is the net alone (opening 0).
 */

/** |difference| strictly above this (rupees) needs a written reason. */
export const DIFF_REASON_THRESHOLD = 500;

export const AT_SALE_NOTE = "Partial payment at time of sale";

/** Payment entries that were NOT written by a sale (= customer payments). */
export const NOT_AT_SALE = {
    atSale: { $ne: true },
    $nor: [{ referenceSaleId: { $ne: null }, note: AT_SALE_NOTE, clientRequestId: { $exists: false } }],
};

export function dayRange(date) {
    const tz = businessTimeZone();
    return { start: localMidnight(date, tz), end: localMidnight(addDays(date, 1), tz) };
}

/** Validate a "YYYY-MM-DD" date (default today, business time) that is not in the future. */
export function resolveDay(date) {
    const today = todayLocal();
    const d = date || today;
    try {
        parseDateString(d, "date");
    } catch (err) {
        throw new AppError(400, err.message);
    }
    if (d > today) throw new AppError(400, `date cannot be after today (${today})`);
    return d;
}

export async function requireBranch(organizationId, branchId) {
    const branch = await Branch.findOne({ _id: branchId, organizationId }).select("name isActive").lean();
    if (!branch) throw new AppError(400, "Branch not found in your organization");
    return branch;
}

/**
 * Salary paid out from `branchId` in [start, end), legacy entries skipped:
 * { total, count, byAccount: [{ moneyAccountId|null, total }] }.
 */
async function salaryPaidOut(organizationId, branchId, start, end) {
    // ObjectIds, not strings: aggregate() does not cast.
    const org = new mongoose.Types.ObjectId(String(organizationId));
    const branch = new mongoose.Types.ObjectId(String(branchId));
    const entry = { branchId: branch, paidAt: { $gte: start, $lt: end }, legacy: { $ne: true } };
    // $elemMatch in the first $match keeps both bounds of the payments multikey
    // index on ONE entry; the second $match keeps only the matching entries.
    const rows = await SalaryPayment.aggregate([
        { $match: { organizationId: org, payments: { $elemMatch: entry } } },
        { $project: { payments: 1 } },
        { $unwind: "$payments" },
        { $match: { "payments.branchId": branch, "payments.paidAt": { $gte: start, $lt: end }, "payments.legacy": { $ne: true } } },
        { $group: { _id: { $ifNull: ["$payments.moneyAccountId", null] }, total: { $sum: "$payments.amount" }, count: { $sum: 1 } } },
    ]);
    return {
        total: round2(rows.reduce((t, r) => t + r.total, 0)),
        count: rows.reduce((t, r) => t + r.count, 0),
        byAccount: rows.map((r) => ({ moneyAccountId: r._id ?? null, total: r.total, count: r.count })),
    };
}

/** Expected cash in the drawer of `branchId` on local day `date`. */
export async function expectedCash({ organizationId, branchId, date }) {
    const { start, end } = dayRange(date);
    const base = { organizationId, branchId, createdAt: { $gte: start, $lt: end } };

    const [sales, returns, customerRows, expenses, supplierPaid, salary, prev, drawerIds, moves] = await Promise.all([
        Sale.find(base).select("paymentType amountPaid moneyAccountId").lean(),
        SaleReturn.find(base).select("cashRefund refundAccountId").lean(),
        LedgerEntry.find({ ...base, $or: [{ type: "payment", ...NOT_AT_SALE }, { type: "payment_reversal" }] })
            .select("type amount moneyAccountId").lean(),
        Expense.find({ organizationId, branchId, date: { $gte: start, $lt: end } }).select("amount moneyAccountId").lean(),
        SupplierLedger.find({ ...base, type: "payment" }).select("amount moneyAccountId").lean(),
        salaryPaidOut(organizationId, branchId, start, end),
        // Previous close (skipping gap days): backward scan on the unique
        // {organizationId, branchId, date} index. status is Step C; until then
        // no close has it and $ne matches every close.
        DayClose.findOne({ organizationId, branchId, date: { $lt: date }, status: { $ne: "rejected" } })
            .sort({ date: -1 }).select("date leftInDrawer").lean(),
        // The branch's drawer account(s): a record that stores the drawer's
        // own id still counts as drawer money. One indexed read.
        drawerIdsOf(organizationId, branchId),
        // General ledger Phase 5b: owner money moves touching this branch on
        // this Karachi day (one find, served by the fromBranchId / toBranchId
        // + day indexes). Reversed moves never count. The branch snapshot also
        // matches bank/wallet accounts of the branch, so the sides are
        // filtered to the drawer account below.
        MoneyMovement.find({
            organizationId, status: "active", day: date,
            $or: [{ fromBranchId: branchId }, { toBranchId: branchId }],
        }).select("amount fromAccountId toAccountId").lean(),
    ]);

    // Split each list into drawer money and money in other accounts.
    const drawerMoney = (accountId) => inDrawer(drawerIds, accountId);
    // countOf: how many records a row stands for (salary rows are grouped).
    const sumBy = (rows, amountOf, accountOf, countOf = () => 1) => {
        let drawer = 0;
        let other = 0;
        let drawerCount = 0;
        let otherCount = 0;
        for (const r of rows) {
            const amt = amountOf(r) || 0;
            const n = countOf(r);
            if (drawerMoney(accountOf(r))) { drawer += amt; drawerCount += n; }
            else { other += amt; if (amt > 0) otherCount += n; }
        }
        return { drawer: round2(drawer), other: round2(other), drawerCount, otherCount };
    };

    let cashSalesFull = 0;
    let creditUpfront = 0;
    let cashSaleCount = 0;
    let creditSaleCount = 0;
    // Drawer sales only, so each count matches its amount (a sale paid into
    // another account is in notInDrawer / notInDrawerCount instead).
    for (const s of sales) {
        if (!drawerMoney(s.moneyAccountId)) continue;
        if (s.paymentType === "cash") { cashSalesFull += s.amountPaid; cashSaleCount += 1; }
        else { creditUpfront += s.amountPaid || 0; creditSaleCount += 1; }
    }
    const salesOut = sumBy(sales, (s) => s.amountPaid, (s) => s.moneyAccountId);
    const refundsOut = sumBy(returns, (r) => r.cashRefund, (r) => r.refundAccountId, (r) => (r.cashRefund > 0 ? 1 : 0));
    const paymentsOut = sumBy(customerRows.filter((p) => p.type === "payment"), (p) => p.amount, (p) => p.moneyAccountId);
    const undoneOut = sumBy(customerRows.filter((p) => p.type === "payment_reversal"), (p) => p.amount, (p) => p.moneyAccountId);
    const expensesOut = sumBy(expenses, (e) => e.amount, (e) => e.moneyAccountId);
    const supplierOut = sumBy(supplierPaid, (p) => p.amount, (p) => p.moneyAccountId);
    const salaryOut = sumBy(salary.byAccount, (r) => r.total, (r) => r.moneyAccountId, (r) => r.count);

    // Moves: money into the drawer adds, money out of it subtracts.
    let movesIn = 0;
    let movesOut = 0;
    let moveCount = 0;
    for (const m of moves) {
        const into = m.toAccountId != null && drawerIds.has(String(m.toAccountId));
        const out = m.fromAccountId != null && drawerIds.has(String(m.fromAccountId));
        if (into) movesIn += m.amount;
        if (out) movesOut += m.amount;
        if (into || out) moveCount += 1;
    }
    movesIn = round2(movesIn);
    movesOut = round2(movesOut);

    const cashRefunds = refundsOut.drawer;
    const customerPaymentsCash = paymentsOut.drawer;
    const cashSales = round2(cashSalesFull + creditUpfront);
    const expensesPaid = expensesOut.drawer;
    const supplierPayments = supplierOut.drawer;
    const salaryPayments = salaryOut.drawer;

    return {
        branchId: String(branchId),
        date,
        timeZone: businessTimeZone(),
        from: start,
        to: end,
        expectedCash: round2(
            cashSales - cashRefunds + customerPaymentsCash - expensesPaid - supplierPayments - salaryPayments
            + movesIn - movesOut - undoneOut.drawer
        ),
        breakdown: {
            cashSales,
            cashRefunds,
            customerPaymentsCash,
            expensesPaid,
            supplierPayments,
            salaryPayments,
            expensesPaidCash: expensesPaid, // old field, kept for old clients
            // Owner money moves into / out of this drawer (Phase 5b).
            movesIn,
            movesOut,
            // Customer payments undone on this day, whenever they were made.
            paymentsUndone: undoneOut.drawer,
            // Money that went to other accounts (bank, JazzCash, ...): shown,
            // never part of expectedCash.
            notInDrawer: {
                sales: salesOut.other,
                customerPayments: paymentsOut.other,
                refunds: refundsOut.other,
                expenses: expensesOut.other,
                supplierPayments: supplierOut.other,
                salary: salaryOut.other,
                paymentsUndone: undoneOut.other,
            },
        },
        expensesIncluded: true,
        openingSuggested: prev?.leftInDrawer ?? null,
        openingFrom: prev?.date ?? null,
        reasonRequiredAbove: DIFF_REASON_THRESHOLD,
        detail: {
            cashSaleCount,
            creditSaleCount,
            cashSalesFull: round2(cashSalesFull),
            creditSalesUpfront: round2(creditUpfront),
            refundCount: refundsOut.drawerCount,
            customerPaymentCount: paymentsOut.drawerCount,
            expenseCount: expensesOut.drawerCount,
            supplierPaymentCount: supplierOut.drawerCount,
            salaryPaymentCount: salaryOut.drawerCount,
            moveCount,
            paymentsUndoneCount: undoneOut.drawerCount,
            // Records (any kind above) whose money went to another account.
            notInDrawerCount: salesOut.otherCount + paymentsOut.otherCount + refundsOut.otherCount
                + expensesOut.otherCount + supplierOut.otherCount + salaryOut.otherCount + undoneOut.otherCount,
        },
    };
}

/**
 * QA fix A6 (item 4): the owner dashboard's "Today's till". It sums the same
 * expectedCash() the Close the day screen uses, for Karachi today, so the two
 * numbers can never disagree.
 *   cashInDrawerNow   Σ expectedCash (the day's net drawer cash, no opening float)
 *   otherAccounts     Σ breakdown.notInDrawer.sales (JazzCash, bank, ...)
 *   owedFromToday     today's credit sales total minus the part paid at sale
 *   cashSalesInDrawer / customerPaymentsCash  the two drawer inflows
 *   paymentsUndone    customer payments undone today (out of the drawer, already
 *                     taken off cashInDrawerNow)
 * `branchIds` null/empty = every active branch of the organization (the caller
 * has already applied manager/cashier branch scope). Branches are read in
 * groups of 10 to keep the load on the database small.
 */
export async function todayTill({ organizationId, branchIds = null, date = null }) {
    const day = date || todayLocal();
    let ids = (branchIds || []).map(String);
    if (!ids.length) {
        const rows = await Branch.find({ organizationId, isActive: true }).select("_id").lean();
        ids = rows.map((b) => String(b._id));
    }
    const results = [];
    for (let i = 0; i < ids.length; i += 10) {
        const chunk = ids.slice(i, i + 10);
        results.push(...await Promise.all(chunk.map((branchId) => expectedCash({ organizationId, branchId, date: day }))));
    }
    const { start, end } = dayRange(day);
    const orgOid = new mongoose.Types.ObjectId(String(organizationId));
    const saleMatch = { organizationId: orgOid, paymentType: "credit", createdAt: { $gte: start, $lt: end } };
    if (ids.length) saleMatch.branchId = { $in: ids.map((b) => new mongoose.Types.ObjectId(b)) };
    const credit = await Sale.aggregate([
        { $match: saleMatch },
        { $group: { _id: null, total: { $sum: "$totalAmount" }, paid: { $sum: { $ifNull: ["$amountPaid", 0] } } } },
    ]);
    const sum = (f) => round2(results.reduce((t, r) => t + f(r), 0));
    return {
        date: day,
        cashInDrawerNow: sum((r) => r.expectedCash),
        otherAccounts: sum((r) => r.breakdown.notInDrawer.sales),
        owedFromToday: round2((credit[0]?.total ?? 0) - (credit[0]?.paid ?? 0)),
        cashSalesInDrawer: sum((r) => r.breakdown.cashSales),
        customerPaymentsCash: sum((r) => r.breakdown.customerPaymentsCash),
        paymentsUndone: sum((r) => r.breakdown.paymentsUndone),
    };
}

/** { id, name } for a populated user, else the raw id (or null). */
function person(u) {
    if (u && typeof u === "object" && u.firstName !== undefined) {
        return { id: String(u._id), name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() };
    }
    return u ?? null;
}

/** A sent-back attempt as stored, with closedBy / decidedBy as { id, name } when populated. */
function shapeAttempt(a) {
    return { ...a, closedBy: person(a.closedBy), decidedBy: person(a.decidedBy) };
}

function shape(doc) {
    return {
        id: String(doc._id),
        branchId: String(doc.branchId?._id ?? doc.branchId),
        branchName: doc.branchId?.name,
        date: doc.date,
        expectedCash: doc.expectedCash,
        countedCash: doc.countedCash,
        difference: doc.difference,
        breakdown: doc.breakdown,
        expensesIncluded: doc.expensesIncluded,
        detail: doc.detail,
        // Step B fields; absent (undefined) on closes saved before Step B.
        openingCash: doc.openingCash,
        openingFrom: doc.openingFrom,
        // null on closes saved before it was kept, and when there was nothing to suggest.
        openingSuggested: doc.openingSuggested ?? null,
        leftInDrawer: doc.leftInDrawer,
        handedOver: doc.handedOver,
        // General ledger 2c: the account the handed-over cash went to; null = "Cash with owner".
        handedToAccountId: doc.handedToAccountId ? String(doc.handedToAccountId) : null,
        denominations: doc.denominations,
        note: doc.note,
        closedBy: person(doc.closedBy),
        closedAt: doc.closedAt,
        // Step C: owner approval. Closes saved before Step C have no status
        // and count as approved.
        status: doc.status ?? "approved",
        decidedBy: person(doc.decidedBy),
        decidedAt: doc.decidedAt ?? null,
        decisionNote: doc.decisionNote ?? null,
        attempts: (doc.attempts ?? []).map(shapeAttempt),
    };
}

const USER_FIELDS = "firstName lastName";
const populateClose = (q) => q
    .populate("branchId", "name")
    .populate("closedBy", USER_FIELDS)
    .populate("decidedBy", USER_FIELDS)
    .populate("attempts.closedBy", USER_FIELDS)
    .populate("attempts.decidedBy", USER_FIELDS);

export const PENDING_MESSAGE = "This day is waiting for the owner's OK";
const alreadyClosed = (date) => `${date} is already closed for this branch`;

/** The 409 for a close that exists and is not sent back. */
function closedConflict(existing, date) {
    if (existing?.status === "pending") return new AppError(409, PENDING_MESSAGE);
    return new AppError(409, alreadyClosed(date));
}

/** The figures and decision of a sent-back close, as pushed into attempts[]. */
function attemptSnapshot(doc) {
    const keys = [
        "expectedCash", "countedCash", "difference", "breakdown", "detail", "expensesIncluded",
        "openingCash", "openingFrom", "openingSuggested", "leftInDrawer", "handedOver", "handedToAccountId", "denominations", "note",
        "closedBy", "closedAt", "status", "decidedBy", "decidedAt", "decisionNote",
    ];
    const snap = {};
    for (const k of keys) if (doc[k] !== undefined && doc[k] !== null) snap[k] = doc[k];
    return snap;
}

/**
 * Close the drawer of `branchId` for `date`.
 * Owner (role admin): approved at once. Manager / cashier: pending until the
 * owner approves it. A sent-back (rejected) close is closed again on the same
 * document: its old figures and decision are pushed into attempts[].
 * 409 when the day is pending (PENDING_MESSAGE) or already closed.
 * openingCash missing (old app) → the suggested opening, or 0.
 * openingCash more than DIFF_REASON_THRESHOLD away from the suggested opening
 * (worked out here, never sent by the app) needs a note: 400
 * OPENING_NOTE_REQUIRED. openingSuggested is stored with the close.
 * leftInDrawer optional; when given 0 ≤ left ≤ counted, handedOver = counted − left.
 * |difference| > DIFF_REASON_THRESHOLD needs a note.
 * handedToAccountId (General ledger 2c): where the handed-over cash went.
 * Only the owner may choose; it is stored only when handedOver > 0; absent
 * or null = "Cash with owner". Validated by resolveHandoverAccount.
 *
 * The write (create or re-close) and the ledger posting (postApprovedCloses)
 * are ONE transaction. This runs for every organization, started or not:
 * before the ledger starts the sweep is a single Organization read.
 *
 * A payment undone while the figures were being worked out: worked out again.
 */
export async function closeDay(input) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const closed = await closeDayOnce(input);
        if (closed) return closed;
    }
    throw new AppError(409, "The cash of this day is changing. Please try again.");
}

/** Payments undone at the branch on `date`, drawer or not. Append-only, so an equal sum means nothing was added. */
async function undoneTotal({ organizationId, branchId, date, session }) {
    const { start, end } = dayRange(date);
    const rows = await LedgerEntry.find({
        organizationId, branchId, createdAt: { $gte: start, $lt: end }, type: "payment_reversal",
    }).select("amount").session(session).lean();
    return round2(rows.reduce((t, r) => t + r.amount, 0));
}

const CASH_CHANGED = Symbol("cash changed");

/** One attempt; null when a payment was undone after the figures were read. */
async function closeDayOnce({
    organizationId, branchId, date, countedCash, note, userId,
    openingCash, leftInDrawer, denominations, role, handedToAccountId,
}) {
    const branch = await requireBranch(organizationId, branchId);
    if (!branch.isActive) throw new AppError(400, "Branch is inactive");

    const early = await DayClose.findOne({ organizationId, branchId, date }).select("status").lean();
    if (early && early.status !== "rejected") throw closedConflict(early, date);

    const counted = round2(countedCash);
    let left = null;
    if (leftInDrawer !== undefined && leftInDrawer !== null) {
        left = round2(leftInDrawer);
        if (!(left >= 0 && left <= counted)) {
            throw new AppError(400, `Cash left in the drawer must be between 0 and the counted cash (Rs ${counted})`,
                { code: "BUSINESS_RULE", field: "leftInDrawer" });
        }
    }
    const handedOver = left === null ? null : round2(counted - left);
    // Only the owner chooses, and only when cash was handed over. Anyone else,
    // or no choice, means "Cash with owner" (stored as nothing).
    const handedTo = role === "admin" && handedOver > 0 && handedToAccountId
        ? await resolveHandoverAccount({ organizationId, branchId, accountId: handedToAccountId })
        : null;

    const exp = await expectedCash({ organizationId, branchId, date });
    const opening = round2(openingCash ?? exp.openingSuggested ?? 0);
    const expected = round2(opening + exp.expectedCash);
    const difference = round2(counted - expected);
    const reason = typeof note === "string" ? note.trim() : "";
    // A lower opening would hide cash missing overnight: the difference stays 0.
    if (exp.openingSuggested !== null && !reason
        && Math.abs(round2(opening - exp.openingSuggested)) > DIFF_REASON_THRESHOLD) {
        throw new AppError(400,
            `Please write a note: the opening cash is Rs ${opening}, but Rs ${exp.openingSuggested} was left in the drawer at the last close`,
            { code: "OPENING_NOTE_REQUIRED", field: "note" });
    }
    if (Math.abs(difference) > DIFF_REASON_THRESHOLD && !reason) {
        throw new AppError(400, `Please write a reason: the cash is more than Rs ${DIFF_REASON_THRESHOLD} off`,
            { code: "BUSINESS_RULE", field: "note" });
    }

    const now = new Date();
    const decision = role === "admin"
        ? { status: "approved", decidedBy: userId, decidedAt: now }
        : { status: "pending" };
    const figures = {
        expectedCash: expected,
        countedCash: counted,
        difference,
        breakdown: exp.breakdown,
        expensesIncluded: exp.expensesIncluded,
        openingCash: opening,
        openingFrom: exp.openingFrom,
        openingSuggested: exp.openingSuggested,
        leftInDrawer: left,
        handedOver,
        detail: exp.detail,
        note: reason || null,
        closedBy: userId,
        closedAt: now,
    };

    try {
        const saved = await runInTransaction(async (session) => {
            await lockBranchCash({ organizationId, branchId, session });
            const undone = round2(exp.breakdown.paymentsUndone + exp.breakdown.notInDrawer.paymentsUndone);
            if (await undoneTotal({ organizationId, branchId, date, session }) !== undone) throw CASH_CHANGED;

            // Read again inside the transaction: this is the version we compare and set.
            const existing = await DayClose.findOne({ organizationId, branchId, date }).session(session).lean();
            if (existing && existing.status !== "rejected") throw closedConflict(existing, date);

            let doc;
            if (existing) {
                // Re-close after the owner sent it back (compare-and-set on "rejected").
                // Users stay ids here, as in the response of a new close.
                doc = await DayClose.findOneAndUpdate(
                    { _id: existing._id, organizationId, status: "rejected" },
                    {
                        $push: { attempts: attemptSnapshot(existing) },
                        $set: {
                            ...figures,
                            handedToAccountId: handedTo, // null clears an older choice
                            denominations: denominations ?? null,
                            decidedBy: null, decidedAt: null, decisionNote: null,
                            ...decision,
                        },
                    },
                    { dayCloseWorkflow: true, returnDocument: "after", session },
                ).lean();
                if (!doc) {
                    // Someone else closed it again (or it changed) in the meantime.
                    const now2 = await DayClose.findOne({ organizationId, branchId, date }).select("status").session(session).lean();
                    throw closedConflict(now2, date);
                }
            } else {
                const [created] = await DayClose.create([{
                    organizationId, branchId, date,
                    ...figures,
                    ...(handedTo ? { handedToAccountId: handedTo } : {}),
                    ...(denominations ? { denominations } : {}),
                    ...decision,
                }], { session });
                doc = created.toObject();
            }
            // Ledger #16: the owner's close is approved at once and posts here;
            // a pending one posts nothing (the sweep stops at it).
            await postApprovedCloses(session, organizationId, branchId);
            return doc;
        });
        return { ...shape(saved), branchName: branch.name };
    } catch (err) {
        if (err === CASH_CHANGED) return null;
        // The unique {organizationId, branchId, date} index: another request closed the same day.
        if (err?.code === 11000 && err.keyPattern && "date" in err.keyPattern) {
            const now2 = await DayClose.findOne({ organizationId, branchId, date }).select("status").lean();
            throw closedConflict(now2, date);
        }
        throw err;
    }
}

/**
 * Owner decision on a pending close: approve (optional note) or send back
 * (reason required). Compare-and-set on status "pending", so two decisions
 * can't both land. 404 when the close is not in the organization, 409 when it
 * is no longer pending. A sent-back close keeps its figures; they are pushed
 * into attempts[] when it is closed again.
 * The decision and the ledger sweep (postApprovedCloses) are one transaction.
 * Both outcomes run the sweep: an approval posts this close (and any later
 * approved ones that were waiting behind it); a rejection frees the closes
 * that were waiting behind it.
 */
async function decide({ organizationId, closeId, userId, status, note }) {
    const decidedId = await runInTransaction(async (session) => {
        const updated = await DayClose.findOneAndUpdate(
            { _id: closeId, organizationId, status: "pending" },
            { $set: { status, decidedBy: userId, decidedAt: new Date(), decisionNote: note || null } },
            { dayCloseWorkflow: true, returnDocument: "after", session },
        ).select("_id branchId").lean();
        if (!updated) return null;
        await postApprovedCloses(session, organizationId, updated.branchId);
        return updated._id;
    });
    if (decidedId) return shape(await populateClose(DayClose.findById(decidedId)).lean());

    const existing = await DayClose.findOne({ _id: closeId, organizationId }).select("status").lean();
    if (!existing) throw new AppError(404, "Day close not found");
    if (existing.status === "rejected") throw new AppError(409, "This day close was already sent back");
    throw new AppError(409, "This day close was already approved");
}

export function approveClose({ organizationId, closeId, userId, note }) {
    const text = typeof note === "string" ? note.trim() : "";
    return decide({ organizationId, closeId, userId, status: "approved", note: text });
}

export function rejectClose({ organizationId, closeId, userId, reason }) {
    return decide({ organizationId, closeId, userId, status: "rejected", note: String(reason).trim() });
}

export const PENDING_LIMIT = 50;

/** Closes waiting for the owner, all branches, oldest day first (at most PENDING_LIMIT). */
export async function listPending({ organizationId }) {
    const filter = { organizationId, status: "pending" };
    const [closes, total] = await Promise.all([
        populateClose(DayClose.find(filter)).sort({ date: 1, _id: 1 }).limit(PENDING_LIMIT).lean(),
        DayClose.countDocuments(filter),
    ]);
    return { closes: closes.map(shape), total };
}

/**
 * Closed days of a month (one branch, or every branch when branchId is null),
 * the past days of that month (before today) that had sales but were not
 * closed, and, when the month contains today, where each branch stands today
 * (todayStatus).
 */
export async function listMonth({ organizationId, branchId = null, month }) {
    const first = `${month}-01`;
    const nextFirst = addMonthsToFirst(first, 1);
    const today = todayLocal();
    const tz = businessTimeZone();
    // ObjectIds, not strings: aggregate() does not cast.
    const toId = (v) => new mongoose.Types.ObjectId(String(v));
    const scope = branchId
        ? { organizationId: toId(organizationId), branchId: toId(branchId) }
        : { organizationId: toId(organizationId) };

    const [closes, changes] = await Promise.all([
        populateClose(DayClose.find({ ...scope, date: { $gte: first, $lt: nextFirst } }))
            .sort({ date: 1 })
            .lean(),
        // Changes made to days that were already closed (lock closed days),
        // on the {organizationId, branchId, date} index.
        DayCloseChange.find({ ...scope, date: { $gte: first, $lt: nextFirst } })
            .populate("createdBy", USER_FIELDS)
            .sort({ createdAt: 1, _id: 1 })
            .lean(),
    ]);
    const lateChanges = lateChangesByClose(closes, changes);

    // Sales per branch and day of this month up to today: the sale count
    // (for unclosed past days) and the sales made after the day was closed
    // (afterDayClose: late sales, shown on the close).
    const lastPast = today < nextFirst ? today : nextFirst; // exclusive, for unclosedDays
    const salesEnd = today < nextFirst ? addDays(today, 1) : nextFirst; // exclusive, includes today
    let unclosedDays = [];
    let todayStatus = [];
    const late = new Map();
    if (first < salesEnd) {
        const isLate = { $eq: ["$afterDayClose", true] };
        // Late cash counts drawer money only (same rule as expectedCash): a
        // sale with no money account, or with its branch drawer's own id.
        // The rest (JazzCash, bank, ...) is lateSales.notInDrawer.
        const drawers = await drawerAccountIds(organizationId, branchId);
        const toDrawer = { $or: [
            { $eq: [{ $ifNull: ["$moneyAccountId", null] }, null] },
            { $in: ["$moneyAccountId", drawers] },
        ] };
        const rows = await Sale.aggregate([
            { $match: { ...scope, createdAt: { $gte: localMidnight(first, tz), $lt: localMidnight(salesEnd, tz) } } },
            { $group: {
                _id: { b: "$branchId", d: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: tz } } },
                saleCount: { $sum: 1 },
                lateCount: { $sum: { $cond: [isLate, 1, 0] } },
                lateCash: { $sum: { $cond: [{ $and: [isLate, toDrawer] }, "$amountPaid", 0] } },
                lateOther: { $sum: { $cond: [{ $and: [isLate, { $not: [toDrawer] }] }, "$amountPaid", 0] } },
            } },
        ]);
        for (const r of rows) {
            if (r.lateCount > 0) {
                late.set(`${String(r._id.b)}|${r._id.d}`, {
                    count: r.lateCount, cash: round2(r.lateCash), notInDrawer: round2(r.lateOther),
                });
            }
        }

        // Loaded here (not inside the unclosedDays branch) so todayStatus
        // works on the 1st of the month too, when there are no past days.
        const branches = await Branch.find({ organizationId, ...(branchId ? { _id: branchId } : {}) })
            .select("name isActive")
            .lean();
        const names = new Map(branches.map((b) => [String(b._id), b.name]));

        if (first <= today && today < nextFirst) {
            todayStatus = buildTodayStatus({ branches, rows, closes, today });
        }

        if (first < lastPast) {
            // A sent-back (rejected) close does not close the day.
            const keyOf = (c) => `${String(c.branchId?._id ?? c.branchId)}|${c.date}`;
            const closed = new Set(closes.filter((c) => c.status !== "rejected").map(keyOf));
            const rejected = new Map(closes.filter((c) => c.status === "rejected" && c.date < lastPast).map((c) => [keyOf(c), c]));
            const days = new Map();
            for (const r of rows) {
                const k = `${String(r._id.b)}|${r._id.d}`;
                if (r._id.d >= lastPast || closed.has(k)) continue;
                days.set(k, { date: r._id.d, branchId: String(r._id.b), branchName: names.get(String(r._id.b)) ?? null, saleCount: r.saleCount });
            }
            // Sent-back days are listed even without sales.
            for (const [k, c] of rejected) {
                const b = String(c.branchId?._id ?? c.branchId);
                const day = days.get(k) ?? { date: c.date, branchId: b, branchName: names.get(b) ?? null, saleCount: 0 };
                days.set(k, { ...day, rejected: true, rejectReason: c.decisionNote ?? null });
            }
            unclosedDays = [...days.values()]
                .sort((a, b) => a.date.localeCompare(b.date) || String(a.branchName).localeCompare(String(b.branchName)));
        }
    }

    return {
        month,
        branchId: branchId ? String(branchId) : null,
        today,
        timeZone: tz,
        closes: closes.map((c) => ({
            ...shape(c),
            lateSales: late.get(`${String(c.branchId?._id ?? c.branchId)}|${c.date}`) ?? { count: 0, cash: 0, notInDrawer: 0 },
            lateChanges: lateChanges.get(String(c._id)) ?? { count: 0, cashEffect: 0, items: [] },
        })),
        unclosedDays,
        todayStatus,
    };
}

/** At most this many change rows are listed per close (count and cashEffect cover all). */
export const LATE_CHANGES_LIMIT = 20;

/**
 * lateChanges per close id: the DayCloseChange rows of the close's branch and
 * day logged AFTER the close was (last) closed; rows logged before a re-close
 * are already inside its figures. Oldest first, at most LATE_CHANGES_LIMIT
 * items; count and cashEffect (signed effect on the drawer) cover every row.
 */
function lateChangesByClose(closes, changes) {
    const byDay = new Map();
    for (const ch of changes) {
        const k = `${String(ch.branchId)}|${ch.date}`;
        if (!byDay.has(k)) byDay.set(k, []);
        byDay.get(k).push(ch);
    }
    const out = new Map();
    for (const c of closes) {
        const rows = byDay.get(`${String(c.branchId?._id ?? c.branchId)}|${c.date}`);
        if (!rows) continue;
        const closedAt = new Date(c.closedAt).getTime();
        const after = rows.filter((r) => new Date(r.createdAt).getTime() > closedAt);
        if (after.length === 0) continue;
        out.set(String(c._id), {
            count: after.length,
            cashEffect: round2(after.reduce((t, r) => t + r.cashEffect, 0)),
            items: after.slice(0, LATE_CHANGES_LIMIT).map((r) => ({
                kind: r.kind,
                action: r.action,
                amount: r.amount,
                cashEffect: r.cashEffect,
                before: r.before ?? null,
                after: r.after ?? null,
                reason: r.reason ?? null,
                override: r.override === true,
                by: person(r.createdBy),
                at: r.createdAt,
            })),
        });
    }
    return out;
}

/**
 * One row per branch for today: every active branch, plus an inactive branch
 * that still has sales or a close today. status "open" = no close yet;
 * otherwise the close's status (an old close with no status = approved).
 */
function buildTodayStatus({ branches, rows, closes, today }) {
    const salesToday = new Map();
    for (const r of rows) {
        if (r._id.d === today) salesToday.set(String(r._id.b), r.saleCount);
    }
    const closeToday = new Map();
    for (const c of closes) {
        if (c.date === today) closeToday.set(String(c.branchId?._id ?? c.branchId), c);
    }
    return branches
        .map((b) => {
            const key = String(b._id);
            const close = closeToday.get(key) ?? null;
            const saleCount = salesToday.get(key) ?? 0;
            if (b.isActive === false && !close && saleCount === 0) return null;
            const status = close ? (close.status ?? "approved") : "open";
            return {
                branchId: key,
                branchName: b.name,
                saleCount,
                status,
                closeId: close ? String(close._id) : null,
                difference: close ? close.difference : null,
                rejectReason: status === "rejected" ? (close.decisionNote ?? null) : null,
            };
        })
        .filter(Boolean)
        .sort((a, b) => String(a.branchName).localeCompare(String(b.branchName)));
}
