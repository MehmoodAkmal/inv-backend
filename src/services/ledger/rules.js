import { EXPENSE_CATEGORIES } from "../../Schemas/expense.js";
import { round2 } from "../../utils/transaction.js";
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

/** #4 Customer payment: Dr money (its branch), Cr AR (the customer's branch). */
export function customerPaymentDraft({ entry, customer, money }) {
    if (entry.atSale) return null; // inside the sale's own entry
    const amount = round2(entry.amount);
    if (!(amount > 0)) return null;
    need(money, "money account");
    return {
        date: entry.createdAt,
        sourceType: "customer_payment",
        sourceId: entry._id,
        postingKey: `cpay:${entry._id}`,
        memo: "Customer payment",
        createdBy: entry.createdBy,
        lines: [
            line(moneyRef(money), money.branchId, amount, 0),
            line("ar", need(customer, "customer").branchId, 0, amount),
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
    const amount = round2(entry.amount);
    if (!(amount > 0)) return null;
    need(money, "money account");
    const branchId = entry.branchId ?? doc.branchId;
    return {
        date: entry.paidAt,
        sourceType: "salary",
        sourceId: doc._id,
        postingKey: `sal:${doc._id}:${index}`,
        memo: `Salary ${doc.month}`,
        createdBy: entry.createdBy,
        lines: [
            line("expense:salary", branchId, amount, 0),
            line(moneyRef(money), money.branchId, 0, amount),
        ],
    };
}
