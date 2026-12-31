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
import { round2 } from "../utils/transaction.js";
import { addDays, businessTimeZone, localDateString, localMidnight, todayLocal } from "../utils/period.js";
import { dayRange, NOT_AT_SALE } from "./dayCloseService.js";
import { drawerAccountIds, inDrawer } from "./moneyAccountService.js";

/**
 * The cash in the drawer right now (plans/better-home.md, B1), for Home:
 *
 *   leftInDrawer of the branch's newest day close (day D)
 *   + drawer money in − drawer money out since that count
 *
 * "Since" starts at T = the earlier of closedAt and the end of day D. The
 * records, signs and drawer test are those of expectedCash(), so for a day
 * closed the evening before: drawerNow = leftInDrawer + expectedCash(today).
 *
 * The amount is NOT KNOWN, never guessed, when:
 *   notCounted  no close in the last 7 days, or it has no leftInDrawer, or
 *               day D was closed after it had ended and drawer money moved in
 *               between: nobody can say whether the counted cash already had it
 *   sentBack    the newest close was sent back (its cash may be handed over)
 *   overdrawn   the result is below 0
 *
 * Different from expectedCash on purpose:
 *   - an offline sale counts from when it was sold, also when a closed month
 *     moved its createdAt (soldAtOriginal): sold before the count = counted;
 *   - an offline sale whose money account was refused (moneyAccountFallback) is
 *     booked to the drawer, but the seller took that money somewhere else.
 */

/** A count older than this many days says nothing about today's drawer. */
const MAX_COUNT_AGE_DAYS = 7;

const oid = (v) => new mongoose.Types.ObjectId(String(v));

/** Could cash ever have been put in this drawer? One that never got any is empty (a godown). */
async function everHadCash(organizationId, branchId, drawers) {
    const mine = { organizationId, branchId };
    return Boolean(
        await Sale.exists(mine)
        || await DayClose.exists(mine)
        || await LedgerEntry.exists({ ...mine, type: "payment" })
        || await MoneyMovement.exists({ organizationId, toBranchId: branchId, toAccountId: { $in: drawers }, status: "active" })
    );
}

/** What is needed to add up the money since a close. */
function countOf(branchId, close) {
    const day = dayRange(close.date);
    const closedAt = new Date(close.closedAt);
    const late = closedAt > day.end;
    return {
        branchId, date: close.date, left: close.leftInDrawer,
        dayStart: day.start,
        dayEnd: day.end,
        from: late ? day.end : closedAt,
        // Closed after the day had ended: money moved before this moment may
        // or may not have been in the counted cash.
        closedAt: late ? closedAt : null,
        closedOn: late ? localDateString(closedAt) : null,
    };
}

/**
 * Drawer money of every branch in `counts` since its count, one read per
 * collection: Map branchId → { net, unsure, openDays }. `unsure` is the part
 * of net that moved before a late close was saved.
 */
async function moneySince(organizationId, counts, drawers, today) {
    const org = oid(organizationId);
    const tz = businessTimeZone();
    const drawerIds = new Set(drawers.map(String));
    const lateOnes = counts.filter((c) => c.closedAt);
    const totals = new Map(counts.map((c) => [String(c.branchId), { net: 0, unsure: 0, openDays: 0 }]));

    const add = (branchId, amount, unsure) => {
        const t = totals.get(String(branchId));
        t.net += amount;
        if (unsure) t.unsure += amount;
    };
    /** Rows of one collection, any branch, each from its own count. */
    const any = (clause) => ({ $or: counts.map((c) => ({ organizationId: org, ...clause(c) })) });
    /** Aggregation test: did this record happen before a late close was saved? */
    const beforeLateClose = (branch, happened) => ({
        $or: lateOnes.map((c) => ({ $and: [{ $eq: [branch, c.branchId] }, happened(c)] })),
    });
    const group = (amount, { branch = "$branchId", account = "$moneyAccountId", at = "$createdAt", unsure, extra = {} } = {}) => ({
        $group: {
            _id: {
                b: branch,
                account: { $ifNull: [account, null] },
                unsure: beforeLateClose(branch, unsure ?? ((c) => ({ $lt: [at, c.closedAt] }))),
                ...extra,
            },
            total: { $sum: amount },
        },
    });
    const since = (c) => ({ branchId: c.branchId, createdAt: { $gte: c.from } });
    const soldAt = { $ifNull: ["$soldAtOriginal", "$createdAt"] };
    const paidOut = (c) => ({ branchId: c.branchId, paidAt: { $gte: c.from }, legacy: { $ne: true } });

    const [sales, returns, payments, supplierPaid, salary, expenses, moves] = await Promise.all([
        Sale.aggregate([
            { $match: any((c) => ({ ...since(c), soldAtOriginal: { $not: { $lt: c.from } } })) },
            group({ $cond: [{ $eq: ["$moneyAccountFallback", true] }, 0, "$amountPaid"] }, {
                at: soldAt,
                extra: { day: { $dateToString: { format: "%Y-%m-%d", date: soldAt, timezone: tz } } },
            }),
        ]),
        SaleReturn.aggregate([{ $match: any(since) }, group("$cashRefund", { account: "$refundAccountId" })]),
        LedgerEntry.aggregate([
            { $match: any((c) => ({ ...since(c), $or: [{ type: "payment", ...NOT_AT_SALE }, { type: "payment_reversal" }] })) },
            group({ $cond: [{ $eq: ["$type", "payment"] }, "$amount", { $multiply: ["$amount", -1] }] }),
        ]),
        SupplierLedger.aggregate([{ $match: any((c) => ({ ...since(c), type: "payment" })) }, group("$amount")]),
        SalaryPayment.aggregate([
            { $match: any((c) => ({ payments: { $elemMatch: paidOut(c) } })) },
            { $project: { payments: 1 } },
            { $unwind: "$payments" },
            { $match: { $or: counts.map((c) => Object.fromEntries(
                Object.entries(paidOut(c)).map(([k, v]) => [`payments.${k}`, v]),
            )) } },
            group("$payments.amount", {
                branch: "$payments.branchId", account: "$payments.moneyAccountId", at: "$payments.paidAt",
            }),
        ]),
        // An expense has a day, not a time. On day D itself only one written
        // down after the count, and before the day ended, is new; one added to
        // day D later was already gone when the cash was counted.
        Expense.aggregate([
            { $match: { $or: counts.flatMap((c) => {
                const mine = { organizationId: org, branchId: c.branchId };
                return [
                    { ...mine, date: { $gte: c.dayEnd } },
                    ...(c.closedAt ? [] : [{
                        ...mine, date: { $gte: c.dayStart, $lt: c.dayEnd }, createdAt: { $gte: c.from, $lt: c.dayEnd },
                    }]),
                ];
            }) } },
            group("$amount", { unsure: (c) => ({ $or: [
                { $lt: ["$createdAt", c.closedAt] },
                { $lt: ["$date", localMidnight(c.closedOn, tz)] },
            ] }) }),
        ]),
        // Moves are few and touch two branches, each with its own count. None
        // can be added to a closed day, so day D is already in the count.
        MoneyMovement.find({ $or: counts.flatMap((c) => {
            const later = { organizationId: org, status: "active", day: { $gt: c.date, $lte: today } };
            return [{ ...later, fromBranchId: c.branchId }, { ...later, toBranchId: c.branchId }];
        }) }).select("amount day createdAt fromAccountId fromBranchId toAccountId toBranchId").lean(),
    ]);

    const addAll = (rows, sign) => {
        for (const r of rows) if (inDrawer(drawerIds, r._id.account)) add(r._id.b, sign * r.total, r._id.unsure);
    };
    addAll(sales, 1);
    addAll(returns, -1);
    addAll(payments, 1); // undone payments are negative already
    addAll(supplierPaid, -1);
    addAll(salary, -1); // a reversed payout is a negative row
    addAll(expenses, -1);

    const countByBranch = new Map(counts.map((c) => [String(c.branchId), c]));
    for (const m of moves) {
        for (const [account, branch, sign] of [[m.fromAccountId, m.fromBranchId, -1], [m.toAccountId, m.toBranchId, 1]]) {
            const c = countByBranch.get(String(branch));
            if (!c || !account || !drawerIds.has(String(account)) || m.day <= c.date) continue;
            add(branch, sign * m.amount, c.closedAt && (m.createdAt < c.closedAt || m.day < c.closedOn));
        }
    }

    // Days with sales between the count and today that nobody closed.
    const openDays = new Set(sales
        .filter((r) => r._id.day > countByBranch.get(String(r._id.b)).date && r._id.day < today)
        .map((r) => `${r._id.b}|${r._id.day}`));
    for (const key of openDays) totals.get(key.split("|")[0]).openDays += 1;
    return totals;
}

/**
 * { amount, branchesKnown, branchesTotal, openDays, unknown: [{ branchId, branchName, reason }] }
 * amount is null when no branch is known. `branchIds` null/empty = every active
 * branch; the caller has already applied manager/cashier branch scope.
 */
export async function drawerNow({ organizationId, branchIds = null, now = new Date() }) {
    const today = todayLocal(now);
    const branches = await Branch.find({
        organizationId, ...(branchIds?.length ? { _id: { $in: branchIds } } : { isActive: true }),
    }).select("name").sort({ name: 1, _id: 1 }).lean();

    const [closes, drawers] = await Promise.all([
        DayClose.find({
            organizationId, branchId: { $in: branches.map((b) => b._id) },
            date: { $gte: addDays(today, -MAX_COUNT_AGE_DAYS), $lte: today },
        }).select("branchId date status leftInDrawer closedAt").sort({ date: 1 }).lean(),
        drawerAccountIds(organizationId),
    ]);
    const newest = new Map(closes.map((c) => [String(c.branchId), c])); // the last one wins

    const counts = [];
    const reasons = new Map();
    await Promise.all(branches.map(async (b) => {
        const close = newest.get(String(b._id));
        if (close?.status === "rejected") reasons.set(String(b._id), "sentBack");
        else if (close && close.leftInDrawer != null) counts.push(countOf(b._id, close));
        else if (close || await everHadCash(organizationId, b._id, drawers)) reasons.set(String(b._id), "notCounted");
    }));
    // Nothing to show at all: a new shop has simply not counted yet.
    if (!counts.length && !reasons.size) for (const b of branches) reasons.set(String(b._id), "notCounted");

    let amount = 0;
    let branchesKnown = 0;
    let openDays = 0;
    if (counts.length) {
        const totals = await moneySince(organizationId, counts, drawers, today);
        for (const c of counts) {
            const { net, unsure, openDays: days } = totals.get(String(c.branchId));
            const cash = round2(c.left + net);
            if (round2(unsure) !== 0) reasons.set(String(c.branchId), "notCounted");
            else if (cash < 0) reasons.set(String(c.branchId), "overdrawn");
            else {
                amount += cash;
                branchesKnown += 1;
                openDays += days;
            }
        }
    }

    return {
        amount: branchesKnown ? round2(amount) : null,
        branchesKnown,
        branchesTotal: branchesKnown + reasons.size,
        openDays,
        unknown: branches.filter((b) => reasons.has(String(b._id)))
            .map((b) => ({ branchId: String(b._id), branchName: b.name, reason: reasons.get(String(b._id)) })),
    };
}
