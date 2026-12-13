import mongoose from "mongoose";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import DayClose from "../Schemas/dayClose.js";
import Branch from "../Schemas/branch.js";
import Expense from "../Schemas/expense.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import { AppError, round2 } from "../utils/transaction.js";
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
 * expensesIncluded: true. expectedCash may be negative (more paid out than came in).
 * expensesPaidCash (old field) mirrors expensesPaid for old clients.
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

const AT_SALE_NOTE = "Partial payment at time of sale";

/** Payment entries that were NOT written by a sale (= customer payments). */
const NOT_AT_SALE = {
    atSale: { $ne: true },
    $nor: [{ referenceSaleId: { $ne: null }, note: AT_SALE_NOTE, clientRequestId: { $exists: false } }],
};

function dayRange(date) {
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

/** Salary paid out from `branchId` in [start, end), legacy entries skipped: { total, count }. */
async function salaryPaidOut(organizationId, branchId, start, end) {
    // ObjectIds, not strings: aggregate() does not cast.
    const org = new mongoose.Types.ObjectId(String(organizationId));
    const branch = new mongoose.Types.ObjectId(String(branchId));
    const entry = { branchId: branch, paidAt: { $gte: start, $lt: end }, legacy: { $ne: true } };
    // $elemMatch in the first $match keeps both bounds of the payments multikey
    // index on ONE entry; the second $match keeps only the matching entries.
    const [row] = await SalaryPayment.aggregate([
        { $match: { organizationId: org, payments: { $elemMatch: entry } } },
        { $project: { payments: 1 } },
        { $unwind: "$payments" },
        { $match: { "payments.branchId": branch, "payments.paidAt": { $gte: start, $lt: end }, "payments.legacy": { $ne: true } } },
        { $group: { _id: null, total: { $sum: "$payments.amount" }, count: { $sum: 1 } } },
    ]);
    return { total: round2(row?.total ?? 0), count: row?.count ?? 0 };
}

/** Expected cash in the drawer of `branchId` on local day `date`. */
export async function expectedCash({ organizationId, branchId, date }) {
    const { start, end } = dayRange(date);
    const base = { organizationId, branchId, createdAt: { $gte: start, $lt: end } };

    const [sales, returns, payments, expenses, supplierPaid, salary, prev] = await Promise.all([
        Sale.find(base).select("paymentType amountPaid").lean(),
        SaleReturn.find(base).select("cashRefund").lean(),
        LedgerEntry.find({ ...base, type: "payment", ...NOT_AT_SALE }).select("amount").lean(),
        Expense.find({ organizationId, branchId, date: { $gte: start, $lt: end } }).select("amount").lean(),
        SupplierLedger.find({ ...base, type: "payment" }).select("amount").lean(),
        salaryPaidOut(organizationId, branchId, start, end),
        // Previous close (skipping gap days): backward scan on the unique
        // {organizationId, branchId, date} index. status is Step C; until then
        // no close has it and $ne matches every close.
        DayClose.findOne({ organizationId, branchId, date: { $lt: date }, status: { $ne: "rejected" } })
            .sort({ date: -1 }).select("date leftInDrawer").lean(),
    ]);

    let cashSalesFull = 0;
    let creditUpfront = 0;
    let cashSaleCount = 0;
    let creditSaleCount = 0;
    for (const s of sales) {
        if (s.paymentType === "cash") { cashSalesFull += s.amountPaid; cashSaleCount += 1; }
        else { creditUpfront += s.amountPaid || 0; creditSaleCount += 1; }
    }
    const cashRefunds = round2(returns.reduce((t, r) => t + (r.cashRefund || 0), 0));
    const customerPaymentsCash = round2(payments.reduce((t, p) => t + p.amount, 0));
    const cashSales = round2(cashSalesFull + creditUpfront);
    const expensesPaid = round2(expenses.reduce((t, e) => t + e.amount, 0));
    const supplierPayments = round2(supplierPaid.reduce((t, p) => t + p.amount, 0));
    const salaryPayments = salary.total;

    return {
        branchId: String(branchId),
        date,
        timeZone: businessTimeZone(),
        from: start,
        to: end,
        expectedCash: round2(
            cashSales - cashRefunds + customerPaymentsCash - expensesPaid - supplierPayments - salaryPayments
        ),
        breakdown: {
            cashSales,
            cashRefunds,
            customerPaymentsCash,
            expensesPaid,
            supplierPayments,
            salaryPayments,
            expensesPaidCash: expensesPaid, // old field, kept for old clients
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
            refundCount: returns.filter((r) => r.cashRefund > 0).length,
            customerPaymentCount: payments.length,
            expenseCount: expenses.length,
            supplierPaymentCount: supplierPaid.length,
            salaryPaymentCount: salary.count,
        },
    };
}

function shape(doc) {
    const by = doc.closedBy && typeof doc.closedBy === "object" && doc.closedBy.firstName !== undefined
        ? { id: String(doc.closedBy._id), name: `${doc.closedBy.firstName ?? ""} ${doc.closedBy.lastName ?? ""}`.trim() }
        : doc.closedBy;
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
        leftInDrawer: doc.leftInDrawer,
        handedOver: doc.handedOver,
        denominations: doc.denominations,
        note: doc.note,
        closedBy: by,
        closedAt: doc.closedAt,
    };
}

/**
 * Close the drawer of `branchId` for `date`. 409 when already closed.
 * openingCash missing (old app) → the suggested opening, or 0.
 * leftInDrawer optional; when given 0 ≤ left ≤ counted, handedOver = counted − left.
 * |difference| > DIFF_REASON_THRESHOLD needs a note.
 */
export async function closeDay({
    organizationId, branchId, date, countedCash, note, userId,
    openingCash, leftInDrawer, denominations,
}) {
    const branch = await requireBranch(organizationId, branchId);
    if (!branch.isActive) throw new AppError(400, "Branch is inactive");

    if (await DayClose.exists({ organizationId, branchId, date })) {
        throw new AppError(409, `${date} is already closed for this branch`);
    }

    const counted = round2(countedCash);
    let left = null;
    if (leftInDrawer !== undefined && leftInDrawer !== null) {
        left = round2(leftInDrawer);
        if (!(left >= 0 && left <= counted)) {
            throw new AppError(400, `Cash left in the drawer must be between 0 and the counted cash (Rs ${counted})`,
                { code: "BUSINESS_RULE", field: "leftInDrawer" });
        }
    }

    const exp = await expectedCash({ organizationId, branchId, date });
    const opening = round2(openingCash ?? exp.openingSuggested ?? 0);
    const expected = round2(opening + exp.expectedCash);
    const difference = round2(counted - expected);
    const reason = typeof note === "string" ? note.trim() : "";
    if (Math.abs(difference) > DIFF_REASON_THRESHOLD && !reason) {
        throw new AppError(400, `Please write a reason: the cash is more than Rs ${DIFF_REASON_THRESHOLD} off`,
            { code: "BUSINESS_RULE", field: "note" });
    }

    try {
        const [doc] = await DayClose.create([{
            organizationId, branchId, date,
            expectedCash: expected,
            countedCash: counted,
            difference,
            breakdown: exp.breakdown,
            expensesIncluded: exp.expensesIncluded,
            openingCash: opening,
            openingFrom: exp.openingFrom,
            leftInDrawer: left,
            handedOver: left === null ? null : round2(counted - left),
            ...(denominations ? { denominations } : {}),
            detail: exp.detail,
            note: reason || null,
            closedBy: userId,
            closedAt: new Date(),
        }]);
        return { ...shape(doc.toObject()), branchName: branch.name };
    } catch (err) {
        if (err?.code === 11000) throw new AppError(409, `${date} is already closed for this branch`);
        throw err;
    }
}

/**
 * Closed days of a month (one branch, or every branch when branchId is null)
 * and the past days of that month (before today) that had sales but were not
 * closed.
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

    const closes = await DayClose.find({ ...scope, date: { $gte: first, $lt: nextFirst } })
        .populate("branchId", "name")
        .populate("closedBy", "firstName lastName")
        .sort({ date: 1 })
        .lean();

    // Days with sales, before today, in this month
    const lastPast = today < nextFirst ? today : nextFirst; // exclusive
    let unclosedDays = [];
    if (first < lastPast) {
        const rows = await Sale.aggregate([
            { $match: { ...scope, createdAt: { $gte: localMidnight(first, tz), $lt: localMidnight(lastPast, tz) } } },
            { $group: {
                _id: { b: "$branchId", d: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: tz } } },
                saleCount: { $sum: 1 },
            } },
        ]);
        const closed = new Set(closes.map((c) => `${String(c.branchId?._id ?? c.branchId)}|${c.date}`));
        const branches = await Branch.find({ organizationId }).select("name").lean();
        const names = new Map(branches.map((b) => [String(b._id), b.name]));
        unclosedDays = rows
            .filter((r) => !closed.has(`${String(r._id.b)}|${r._id.d}`))
            .map((r) => ({ date: r._id.d, branchId: String(r._id.b), branchName: names.get(String(r._id.b)) ?? null, saleCount: r.saleCount }))
            .sort((a, b) => a.date.localeCompare(b.date) || String(a.branchName).localeCompare(String(b.branchName)));
    }

    return {
        month,
        branchId: branchId ? String(branchId) : null,
        today,
        timeZone: tz,
        closes: closes.map(shape),
        unclosedDays,
    };
}
