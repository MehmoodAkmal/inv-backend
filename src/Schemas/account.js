import mongoose from "mongoose";
import { AppError } from "../utils/transaction.js";
import JournalEntry from "./journalEntry.js";

/**
 * Account — one line of an organization's chart of accounts (General ledger
 * plan, plans/general-ledger.md §2).
 *
 * Phase 1 uses only MONEY accounts (isMoney: true): where money physically
 * goes when a sale, payment, expense, salary payout or refund happens.
 *   - each branch's cash drawer: a system account created automatically
 *     (systemKey "drawer:<branchId>", see drawerAccountDoc below);
 *   - accounts the owner adds: personal cash, bank, JazzCash, Easypaisa, other.
 * Phase 2 adds the preset chart (AR, AP, Inventory, Sales, COGS, ...) as
 * non-money system accounts on the same schema: they use `type` + `group`
 * and a fixed `systemKey` (e.g. "ar", "ap"), with no moneyKind.
 *
 * branchId: null = Head office (HO). A money account at HO can be used by
 * every branch; a branch account only by its branch (plan §5).
 *
 * There is deliberately NO running balance here. Balances come from the
 * journal (Phase 2+), so posting never updates this document: no hot
 * document and no write conflicts between parallel sales.
 *
 * Sensitive data: only `last4` (exactly 4 digits) may be stored to tell two
 * bank accounts apart. Never store full account numbers, IBANs or PINs.
 */

export const ACCOUNT_TYPES = Object.freeze(["asset", "liability", "equity", "income", "expense"]);

export const ACCOUNT_GROUPS = Object.freeze([
    "cash", "bank", "wallet", "receivable", "inventory", "transit", "ho_current",
    "payable", "capital", "drawings", "opening", "sales", "contra_sales", "cogs",
    "expense", "other", "fixed_assets", "accruals",
]);

export const MONEY_KINDS = Object.freeze(["cash", "bank", "jazzcash", "easypaisa", "other"]);

/** Group a money account belongs to, from its kind (always derived, never typed). */
const MONEY_GROUP = Object.freeze({
    cash: "cash", bank: "bank", jazzcash: "wallet", easypaisa: "wallet", other: "other",
});
export const moneyGroupFor = (moneyKind) => MONEY_GROUP[moneyKind] ?? null;

/**
 * Fields that may not change once the account has a journal line (plan §2,
 * §5): moving an account to another branch or changing its type would
 * silently rewrite every past report.
 */
export const LOCKED_AFTER_FIRST_USE = Object.freeze(["branchId", "type"]);

const DRAWER_PREFIX = "drawer:";

/** systemKey of branch B's cash drawer. */
export const drawerSystemKey = (branchId) => `${DRAWER_PREFIX}${String(branchId)}`;
export const isDrawerKey = (systemKey) => typeof systemKey === "string" && systemKey.startsWith(DRAWER_PREFIX);

/**
 * The full document for branch B's cash drawer. Complete and valid on its
 * own (no hook needed), so it can also be written with bulkWrite/upsert,
 * which skips Mongoose middleware (see db/backfillMoneyAccounts.js).
 * Upsert on { organizationId, systemKey } with $setOnInsert to stay idempotent.
 */
/** The generated name of a branch's cash drawer. */
export const drawerNameFor = (branchName) => (branchName ? `Cash drawer (${String(branchName).trim()})`.slice(0, 80) : "Cash drawer");

export function drawerAccountDoc({ organizationId, branchId, branchName, createdBy = null }) {
    const name = drawerNameFor(branchName);
    return {
        organizationId,
        code: `DRAWER-${String(branchId)}`,
        name,
        type: "asset",
        group: "cash",
        systemKey: drawerSystemKey(branchId),
        isSystem: true,
        isMoney: true,
        moneyKind: "cash",
        branchId,
        last4: null,
        isActive: true,
        createdBy,
    };
}

/**
 * Default placement for a new money account (plan §5): a bank account goes to
 * Head office (null), wallets and other kinds to the branch it is added from.
 * Only a default for the form; the owner may choose either.
 */
export const defaultMoneyBranchId = (moneyKind, branchId) => (moneyKind === "bank" ? null : (branchId ?? null));

const accountSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    // Short code shown in the chart and reports; unique per organization.
    code: { type: String, required: true, trim: true, maxlength: 40 },
    // System accounts are displayed through i18n (ledger.accounts.<key>); the
    // stored name is the English fallback.
    name: { type: String, required: true, trim: true, maxlength: 80 },
    type: { type: String, required: true, enum: ACCOUNT_TYPES },
    group: { type: String, required: true, enum: ACCOUNT_GROUPS },
    // Stable key of system accounts ("drawer:<branchId>", later "ar", "ap", ...).
    // ABSENT on user accounts, never null: the unique partial index below
    // indexes every document that has the field, so null would collide.
    // The setter turns null/"" into "not set". Immutable once written.
    systemKey: {
        type: String,
        trim: true,
        immutable: true,
        set: (v) => (v == null || v === "" ? undefined : v),
    },
    isSystem: { type: Boolean, default: false, immutable: true },
    isMoney: { type: Boolean, default: false, immutable: true },
    // Only on money accounts (null otherwise).
    moneyKind: { type: String, enum: [...MONEY_KINDS, null], default: null },
    // null = Head office. LOCKED after the first journal line (see below).
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null },
    // Last 4 digits of a bank/wallet account number, to tell accounts apart.
    // NEVER the full number, IBAN or PIN.
    last4: {
        type: String,
        default: null,
        trim: true,
        match: [/^\d{4}$/, "last4 must be exactly 4 digits"],
        set: (v) => (v == null || v === "" ? null : String(v).trim()),
    },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true });

// Money accounts: kind decides type and group, so the caller only gives
// moneyKind. Non-money accounts never carry money-only fields.
accountSchema.pre("validate", function deriveMoneyFields() {
    if (this.isMoney) {
        this.type = "asset";
        const group = moneyGroupFor(this.moneyKind);
        if (group) this.group = group;
    }
});

accountSchema.path("moneyKind").validate(function moneyKindMatchesIsMoney(v) {
    return this.isMoney ? v != null : v == null;
}, "moneyKind is required on money accounts and not allowed on other accounts");

accountSchema.path("last4").validate(function last4OnlyOnNonCashMoney(v) {
    if (v == null) return true;
    return this.isMoney === true && this.moneyKind !== "cash";
}, "last4 is only for bank, wallet or other money accounts");

/**
 * The "locked after first use" check (plan §2, §5): true when any journal
 * line uses this account. Served by the { organizationId, "lines.accountId",
 * date, _id } index. journalEntry.js imports nothing from here, so there
 * is no import cycle and the model is always registered with Account.
 */
accountSchema.statics.hasJournalLines = async function hasJournalLines(account, session) {
    const hit = await JournalEntry
        .exists({ organizationId: account.organizationId, "lines.accountId": account._id })
        .session(session ?? null);
    return Boolean(hit);
};

// Changing branchId or type on save(): system accounts never move; other
// accounts only while they have no journal lines.
accountSchema.pre("save", async function enforceFirstUseLock() {
    if (this.isNew) return;
    const changed = LOCKED_AFTER_FIRST_USE.filter((f) => this.isModified(f));
    if (!changed.length) return;
    if (this.isSystem) {
        throw new AppError(409, "A system account cannot be moved or retyped.", { code: "BUSINESS_RULE", field: changed[0] });
    }
    if (await this.constructor.hasJournalLines(this, this.$session())) {
        throw new AppError(409, "This account is already used in the books, so its branch and type can no longer change.",
            { code: "BUSINESS_RULE", field: changed[0] });
    }
});

// Update queries cannot see the document, so they may not touch the locked
// fields at all: edit branchId/type through doc.save(), which runs the check
// above. Replacing a whole account is never allowed.
const LOCK_ERROR = "Account branchId/type can only be changed with document.save() (first-use lock).";
function touchesLockedField(update) {
    if (!update || Array.isArray(update)) return false;
    // $setOnInsert only applies when an upsert creates the document, so it is allowed.
    const parts = [update, update.$set, update.$unset, update.$rename];
    return parts.some((p) => p && LOCKED_AFTER_FIRST_USE.some((f) => Object.hasOwn(p, f)));
}
for (const hook of ["updateOne", "updateMany", "findOneAndUpdate"]) {
    accountSchema.pre(hook, function blockLockedFieldUpdate() {
        if (touchesLockedField(this.getUpdate())) throw new Error(LOCK_ERROR);
    });
}
for (const hook of ["replaceOne", "findOneAndReplace"]) {
    accountSchema.pre(hook, function blockReplace() {
        throw new Error("Account documents cannot be replaced; update fields instead.");
    });
}

// One code per organization (chart order and lookups by code).
accountSchema.index({ organizationId: 1, code: 1 }, { unique: true });

// One system account per key per organization (one drawer per branch, later
// one "ar", one "ap", ...). Partial: user accounts have no systemKey.
// $exists rather than $type: "string" on purpose: the planner only uses a
// partial index when the query implies its filter, and an equality on
// systemKey implies $exists but NOT $type (checked with explain() on
// MongoDB 7: a $type-partial index was skipped for { organizationId,
// systemKey: "drawer:..." } in favour of an org-wide scan). The setter
// above guarantees systemKey is a string or absent, never null.
accountSchema.index(
    { organizationId: 1, systemKey: 1 },
    { unique: true, partialFilterExpression: { systemKey: { $exists: true } } },
);

// Money accounts a branch may use: { organizationId, isMoney: true,
// branchId: { $in: [B, null] } } (counter picker, resolveMoneyAccount, day
// close). isActive is filtered after the scan: a handful of rows per branch.
accountSchema.index({ organizationId: 1, isMoney: 1, branchId: 1 });

const Account = mongoose.model("Account", accountSchema);
export default Account;
