import { isDrawerKey } from "../../Schemas/account.js";

/**
 * Which accounts an owner may touch in a manual journal
 * (plans/general-ledger-phase6.md section 1.2). Pure, no database.
 *
 * ALLOW-LIST, not warnings: every blocked account has a Checks reconciliation
 * against documents (customers, suppliers, stock, drawers, sales, expenses),
 * so a manual line there would turn a check red that only support can fix.
 *
 * Allowed:
 *   - money accounts that are NOT cash drawers (cash with owner, banks,
 *     wallets, other): the line branch is the account's own branch
 *   - owner capital, owner drawings, opening balance equity: Head office only
 *   - the 7 manual-journal accounts: any branch or Head office
 */

/** The 7 accounts this phase adds to the preset chart. */
export const MANUAL_NEW_KEYS = Object.freeze([
    "fixed_assets", "accrued_expenses", "loans_payable", "other_income", "bank_charges", "depreciation", "adjustments_expense",
]);

/** Income and expense accounts that have no source document (the Checks bridge part `manualJournal`, plRecon exclusion). */
export const MANUAL_PL_KEYS = Object.freeze(["other_income", "bank_charges", "depreciation", "adjustments_expense"]);

/** Equity accounts: Head office (no branch) only. */
export const HEAD_ONLY_KEYS = Object.freeze(["owner_capital", "drawings", "opening_balance_equity"]);

export const MANUAL_ALLOWED_KEYS = Object.freeze([...HEAD_ONLY_KEYS, ...MANUAL_NEW_KEYS]);

const ALLOWED = new Set(MANUAL_ALLOWED_KEYS);

/**
 * `account` is an Account document (or null/undefined when not found).
 * Returns { ok: true } or { ok: false, reason: "CONTROLLED" | "INACTIVE" | "NOT_FOUND" }.
 */
export function manualPolicy(account) {
    if (!account) return { ok: false, reason: "NOT_FOUND" };
    if (account.isMoney) {
        if (isDrawerKey(account.systemKey)) return { ok: false, reason: "CONTROLLED" };
        return account.isActive === false ? { ok: false, reason: "INACTIVE" } : { ok: true };
    }
    if (!ALLOWED.has(account.systemKey)) return { ok: false, reason: "CONTROLLED" };
    return account.isActive === false ? { ok: false, reason: "INACTIVE" } : { ok: true };
}

/** Where the owner should go instead, in plain words, for a blocked account. */
export function controlledMessage(account) {
    const key = account?.systemKey ?? "";
    const name = account?.name ? `"${account.name}"` : "This account";
    if (isDrawerKey(key)) return `${name} is a cash drawer. Move cash with Money moves, and fix a count at Day close.`;
    if (key === "ar") return `${name} follows your customers. Change it from the Customers page (sales, payments, returns).`;
    if (key === "ap") return `${name} follows your suppliers. Change it from the Suppliers page (stock in, payments).`;
    if (key === "inventory" || key === "stock_in_transit") return `${name} follows your stock. Change it with Stock in, Stock corrections, Stock counts or Transfers.`;
    if (key === "ho_account") return `${name} is filled in by the books automatically so every branch balances. Do not enter it by hand.`;
    if (key === "stock_differences") return `${name} is set by Stock corrections and Stock counts, not by hand.`;
    if (key === "cash_short_over") return `${name} is set by Day close, not by hand.`;
    if (key === "bad_debts") return `${name} is set by Write off on the Customers page, not by hand.`;
    if (key.startsWith("expense:")) return `${name} is an expense account. Record the expense on the Expenses page (or Salary).`;
    if (["sales", "discounts_given", "sales_returns", "cogs"].includes(key)) return `${name} is changed by sales and returns, not by hand. Use the Counter or the Sales page.`;
    return `${name} is changed by sales, stock, customer, supplier or day-close records, not by hand. Use the matching screen.`;
}

export function inactiveMessage(account) {
    return `${account?.name ? `"${account.name}"` : "This account"} is turned off. Turn it on, or choose another account.`;
}
