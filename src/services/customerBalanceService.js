import mongoose from "mongoose";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import { round2 } from "../utils/transaction.js";
import { dayRange, resolveBranch } from "../utils/controllerHelpers.js";

/**
 * May this person see what the customer owes? The same people who find the
 * balance on the Customers or Customer dues screen: the owner, and staff with
 * customers.view or payments.viewLedger for customers of their own branch.
 */
const seesBalances = (req) => req.user.role === "admin"
    || Boolean(req.permissions?.customers?.view || req.permissions?.payments?.viewLedger);

/**
 * { customerBalanceNow, customerBalanceAt } for a receipt, or {} when there is
 * no customer or the person may not see the balance. Always read fresh, never
 * a stored balanceAfter, so a repeated request shows today's figure with its
 * own time. Never throws: the sale or return is already saved, and a receipt
 * without the balance is better than an error that makes someone sell again.
 */
export async function customerBalanceFor(req, customerId) {
    if (!customerId || !seesBalances(req)) return {};
    try {
        const customerBalanceAt = new Date(); // before the read: the figure is at least this new
        const filter = { _id: customerId, organizationId: req.user.organizationId };
        if (req.user.role !== "admin") filter.branchId = resolveBranch(req, null);
        const customer = await Customer.findOne(filter).select("currentBalance").lean();
        return customer ? { customerBalanceNow: round2(customer.currentBalance ?? 0), customerBalanceAt } : {};
    } catch (err) {
        console.error("customerBalanceFor error:", err);
        return {};
    }
}

// What each statement row does to the balance, and its name in `totals`.
const ROWS = {
    sale:              { sign: 1,  total: "sales" },
    payment:           { sign: -1, total: "payments" },
    return:            { sign: -1, total: "returns" },
    writeoff:          { sign: -1, total: "writeoffs" },
    writeoff_reversal: { sign: 1,  total: "writeoffReversals" },
    payment_reversal:  { sign: 1,  total: "paymentReversals" },
};

/** Sums per { before the period, type }, in whole paisa. */
export function periodPipeline({ organizationId, customerId, start, end }) {
    // An end before the start is an empty period: still read up to the start.
    const until = start && end && end < start ? start : end;
    return [
        { $match: {
            // aggregate() does not cast: these must be ObjectIds.
            organizationId: new mongoose.Types.ObjectId(String(organizationId)),
            customerId: new mongoose.Types.ObjectId(String(customerId)),
            ...(until ? { createdAt: { $lt: until } } : {}),
        } },
        { $group: {
            _id: { type: "$type", before: start ? { $lt: ["$createdAt", start] } : { $literal: false } },
            paisa: { $sum: { $round: [{ $multiply: ["$amount", 100] }, 0] } },
        } },
    ];
}

/**
 * The balance at the start and end of a statement period. The opening balance
 * is the customer's own opening balance plus every entry dated before the
 * period, so a late offline sale is counted on the day it was sold.
 */
export async function statementPeriod({ customer, startDate, endDate }) {
    const { start, end } = dayRange(startDate, endDate);
    const groups = await LedgerEntry.aggregate(periodPipeline({
        organizationId: customer.organizationId, customerId: customer._id, start, end,
    }));

    let opening = Math.round((customer.openingBalance ?? 0) * 100);
    let change = 0;
    const totals = Object.fromEntries(Object.values(ROWS).map((r) => [r.total, 0]));
    for (const { _id: { type, before }, paisa } of groups) {
        const { sign, total } = ROWS[type];
        if (before) {
            opening += sign * paisa;
        } else {
            change += sign * paisa;
            totals[total] = paisa / 100;
        }
    }
    return {
        startDate: startDate ?? null,
        endDate: endDate ?? null,
        openingBalance: opening / 100,
        closingBalance: (opening + change) / 100,
        totals,
    };
}
