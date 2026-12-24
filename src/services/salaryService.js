import SalaryPayment from "../Schemas/salaryPayment.js";
import MonthClose from "../Schemas/monthClose.js";
import { AppError, round2 } from "../utils/transaction.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { salaryDraft } from "./ledger/rules.js";

const paisa = (n) => Math.round(Number(n || 0) * 100);

/**
 * The status of a month's salary, decided on the server (never typed):
 * "paid" when the total for the month reaches the agreed monthly salary (or
 * the salary is 0), else "partial". Compared in whole paisa.
 */
export function salaryStatus(monthlySalary, total) {
    const agreed = paisa(monthlySalary);
    if (agreed <= 0) return "paid";
    return paisa(total) >= agreed ? "paid" : "partial";
}

const fmt = (n) => Number(n).toLocaleString("en-PK", { maximumFractionDigits: 2 });

/**
 * Over the agreed salary and not marked as a bonus -> 400 BUSINESS_RULE on
 * `amount`. A salary of 0 (not set) never refuses.
 */
export function assertNotOverpaid({ monthlySalary, existingTotal, amount, isBonus }) {
    if (isBonus || !(paisa(monthlySalary) > 0)) return;
    const newTotal = paisa(existingTotal) + paisa(amount);
    if (newTotal > paisa(monthlySalary)) {
        const extra = (newTotal - paisa(monthlySalary)) / 100;
        throw new AppError(
            400,
            `This is Rs ${fmt(extra)} more than the monthly salary of Rs ${fmt(monthlySalary)}. Tick 'Bonus' to pay extra.`,
            { code: "BUSINESS_RULE", field: "amount" }
        );
    }
}

/**
 * Nobody but the owner records or reverses their own salary: 403
 * SALARY_OWN_RECORD. Matched on the login linked to the employee record.
 */
export function assertNotOwnSalary({ isOwner, userId, employee, message }) {
    if (!isOwner && employee?.userId && String(employee.userId) === String(userId)) {
        throw new AppError(403, message, { code: "SALARY_OWN_RECORD" });
    }
}

/**
 * Reverse one payout of a month's salary record (correction). Runs inside the
 * caller's transaction `session`. The payout keeps its place (marked
 * reversedAt/By/Reason) and a NEGATIVE entry of the same amount, branch and
 * money account is appended; the record's amount drops by it and the status
 * is recomputed. The ledger gets a new entry with the sides swapped; the
 * original entry is never changed. Reversing twice is refused (the
 * conditional update on reversedAt makes a retry or a race safe).
 *
 * `branchLock` = the only branch a manager/cashier may touch (null = owner).
 * Returns { doc, reversalIndex, amount, afterDayClose }.
 */
export async function reversePayout({ organizationId, salaryId, paymentIndex, reason, userId, branchLock = null, session }) {
    const record = await SalaryPayment.findOne({ _id: salaryId, organizationId }, null, { session }).populate({
        path: "employeeId", select: "monthlySalary userId", options: { session },
    });
    if (!record) throw new AppError(404, "Salary record not found");
    assertNotOwnSalary({
        isOwner: !branchLock, userId, employee: record.employeeId,
        message: "You can't reverse your own salary payment. Ask the owner to do it.",
    });
    if (branchLock && String(record.branchId) !== String(branchLock)) {
        throw new AppError(403, "You can only correct salary payments of your branch");
    }

    const entry = record.payments?.[paymentIndex];
    if (!record.payments || !entry) {
        throw new AppError(400, "Payment not found", { code: "BUSINESS_RULE", field: "paymentIndex" });
    }
    if (entry.legacy) {
        throw new AppError(400, "This payment was made before payments were tracked and cannot be reversed here.", { code: "BUSINESS_RULE", field: "paymentIndex" });
    }
    if (entry.kind === "reversal" || !(entry.amount > 0)) {
        throw new AppError(400, "A reversal cannot be reversed. Record a new payment instead.", { code: "BUSINESS_RULE", field: "paymentIndex" });
    }
    if (entry.reversedAt) {
        throw new AppError(409, "This payment is already reversed.", { code: "BUSINESS_RULE", field: "paymentIndex" });
    }
    if (await MonthClose.exists({ organizationId, monthKey: record.month }).session(session)) {
        throw new AppError(409, `${record.month} is already closed, so its salary cannot be changed.`, { code: "MONTH_CLOSED" });
    }

    const branchId = entry.branchId ?? record.branchId;
    const now = new Date();
    const i = Number(paymentIndex);
    const p = `payments.${i}`;

    // Conditional update: only the first reversal of a real payout wins.
    const marked = await SalaryPayment.findOneAndUpdate(
        {
            _id: record._id, organizationId,
            [`${p}.reversedAt`]: { $exists: false },
            [`${p}.legacy`]: { $ne: true },
            [`${p}.kind`]: { $ne: "reversal" },
        },
        { $set: { [`${p}.reversedAt`]: now, [`${p}.reversedBy`]: userId, [`${p}.reversalReason`]: reason } },
        { returnDocument: "after", session }
    );
    if (!marked) throw new AppError(409, "This payment is already reversed.", { code: "BUSINESS_RULE", field: "paymentIndex" });

    const amount = round2(entry.amount);
    const closed = await closedToday({ organizationId, branchId, session, now });
    const reversal = {
        amount: -amount, paidAt: now, branchId, createdBy: userId, note: reason,
        kind: "reversal", reversesIndex: i,
        ...(entry.moneyAccountId ? { moneyAccountId: entry.moneyAccountId } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    };
    const newTotal = Math.max(0, round2(marked.amount - amount));
    const status = salaryStatus(record.employeeId?.monthlySalary, newTotal);
    const doc = await SalaryPayment.findOneAndUpdate(
        { _id: record._id },
        { $set: { amount: newTotal, status }, $push: { payments: reversal } },
        { returnDocument: "after", session }
    );

    if (closed) {
        await logNowChange(closed, {
            organizationId, branchId, kind: "salary", refId: doc._id, amount,
            cashEffect: entry.moneyAccountId ? 0 : amount, userId,
        }, session);
    }

    // The money goes back where it came from, even if that account is turned off now.
    const money = {
        moneyAccountId: entry.moneyAccountId ?? null,
        branchId: await moneyBranchOf({ organizationId, branchId, accountId: entry.moneyAccountId, session }),
    };
    const reversalIndex = doc.payments.length - 1;
    await post(session, organizationId, () => salaryDraft({ doc, index: reversalIndex, money }));
    return { doc, reversalIndex, amount, afterDayClose: Boolean(closed) };
}
