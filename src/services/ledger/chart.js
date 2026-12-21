import Account, { isDrawerKey } from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import { EXPENSE_CATEGORIES } from "../../Schemas/expense.js";
import { createTtlCache } from "../../utils/ttlCache.js";
import { ensureDrawer } from "../moneyAccountService.js";
import { LedgerRuleError } from "./errors.js";
import { MANUAL_NEW_KEYS } from "./manualPolicy.js";
import { expenseAccountKey } from "./rules.js";

/**
 * The preset chart of accounts (plans/general-ledger-phase2.md section 2).
 * `name` is the English name stored on the Account; `nameUr` is the Urdu
 * display name (the frontend keeps it under ledger.accounts.<systemKey>).
 * Branch lives on the journal LINE, so only money accounts carry a branchId.
 */
const base = (code, systemKey, name, nameUr, type, group, extra = {}) => ({
    code, systemKey, name, nameUr, type, group, ...extra,
});

// One row per expense category. Adding a category to EXPENSE_CATEGORIES needs
// a row here in the same commit (ledgerChart.test.js checks the parity).
const EXPENSE_ROWS = {
    rent: ["6200", "Rent", "کرایہ"],
    utilities: ["6210", "Utilities", "یوٹیلٹیز (بجلی، گیس، پانی)"],
    transport: ["6220", "Transport", "ٹرانسپورٹ"],
    maintenance: ["6230", "Maintenance", "مرمت"],
    supplies: ["6240", "Supplies", "دکان کا سامان"],
    misc: ["6290", "Other expenses", "متفرق اخراجات"],
};

export const PRESET_CHART = Object.freeze([
    base("1010", "cash_with_owner", "Cash with owner", "مالک کے پاس نقد", "asset", "cash",
        { isMoney: true, moneyKind: "cash" }),
    base("1100", "ar", "Customer dues (Udhaar)", "گاہکوں کا ادھار", "asset", "receivable"),
    base("1200", "inventory", "Stock (Inventory)", "مال / اسٹاک", "asset", "inventory"),
    base("1210", "stock_in_transit", "Stock in transit", "راستے میں مال", "asset", "transit"),
    base("1300", "ho_account", "Head office account", "ہیڈ آفس کھاتہ", "asset", "ho_current"),
    // Manual journal accounts (Phase 6b). Existing organizations get them on first
    // use of the journal (ensureManualAccounts); new ones through ensureChart.
    base("1400", "fixed_assets", "Fixed assets", "مستقل اثاثے", "asset", "fixed_assets"),
    base("2100", "ap", "Supplier dues", "سپلائرز کو دینا", "liability", "payable"),
    base("2200", "accrued_expenses", "Accrued expenses", "واجب الادا اخراجات", "liability", "accruals"),
    base("2300", "loans_payable", "Loans and other payables", "قرضے اور دیگر واجبات", "liability", "accruals"),
    base("3100", "owner_capital", "Owner capital", "مالک کا سرمایہ", "equity", "capital"),
    base("3200", "drawings", "Owner drawings", "مالک کی نکلوائی", "equity", "drawings"),
    base("3900", "opening_balance_equity", "Opening balance equity", "ابتدائی توازن (سرمایہ)", "equity", "opening"),
    base("4100", "sales", "Sales", "فروخت", "income", "sales"),
    base("4200", "discounts_given", "Discounts given", "دی گئی رعایت", "income", "contra_sales"),
    base("4300", "sales_returns", "Sales returns", "فروخت کی واپسی", "income", "contra_sales"),
    base("4400", "other_income", "Other income", "دیگر آمدنی", "income", "other"),
    base("5100", "cogs", "Cost of goods sold", "فروخت شدہ مال کی لاگت", "expense", "cogs"),
    base("5200", "stock_differences", "Stock differences", "مال میں کمی بیشی", "expense", "other"),
    base("5300", "cash_short_over", "Cash short/over", "نقد کمی بیشی", "expense", "other"),
    base("6100", "expense:salary", "Salaries", "تنخواہیں", "expense", "expense"),
    base("6250", "depreciation", "Depreciation", "فرسودگی", "expense", "expense"),
    base("6300", "bank_charges", "Bank charges", "بینک چارجز", "expense", "expense"),
    // Set by the customer write-off (plans/customer-write-off.md); not an expense category, not manual.
    base("6400", "bad_debts", "Bad debts", "ڈوبا ہوا ادھار (بیڈ ڈیبٹ)", "expense", "expense"),
    base("6390", "adjustments_expense", "Other adjustments", "دیگر ایڈجسٹمنٹ", "expense", "expense"),
    ...Object.entries(EXPENSE_ROWS).map(([category, [code, name, nameUr]]) => (
        base(code, expenseAccountKey(category), name, nameUr, "expense", "expense")
    )),
].map((row) => Object.freeze(row)));

const PRESET_BY_KEY = new Map(PRESET_CHART.map((row) => [row.systemKey, row]));

/** Every EXPENSE_CATEGORIES value that has no preset account (must be empty). */
export const expenseCategoriesWithoutPreset = () => EXPENSE_CATEGORIES.filter((c) => !PRESET_BY_KEY.has(expenseAccountKey(c)));

/** Debit-normal accounts: asset, expense and the contra-sales income accounts. */
export const normalSide = (account) => (
    account.type === "asset" || account.type === "expense" || account.group === "contra_sales" ? "debit" : "credit"
);

function presetDoc(organizationId, row) {
    return {
        organizationId,
        code: row.code,
        name: row.name,
        type: row.type,
        group: row.group,
        systemKey: row.systemKey,
        isSystem: true,
        isMoney: row.isMoney === true,
        moneyKind: row.moneyKind ?? null,
        branchId: null,
        last4: null,
        isActive: true,
        createdBy: null,
    };
}

async function upsertPreset(organizationId, row, session) {
    const now = new Date();
    return Account.findOneAndUpdate(
        { organizationId, systemKey: row.systemKey },
        { $setOnInsert: { ...presetDoc(organizationId, row), createdAt: now, updatedAt: now } },
        // timestamps: false, or Mongoose would $set updatedAt on every call.
        { upsert: true, returnDocument: "after", session, timestamps: false },
    ).select("_id").lean();
}

/**
 * Create the preset chart (and a cash drawer for every active branch) when
 * missing. Idempotent: an existing account is never changed. Run it inside
 * the caller's transaction (`session`).
 */
export async function ensureChart(organizationId, session = null) {
    const ids = {};
    for (const row of PRESET_CHART) {
        ids[row.systemKey] = (await upsertPreset(organizationId, row, session))._id;
    }
    const branches = await Branch.find({ organizationId }).select("organizationId name isActive").session(session).lean();
    for (const branch of branches) {
        if (branch.isActive === false) continue;
        const drawer = await ensureDrawer(branch, session);
        ids[drawer.systemKey] = drawer._id;
    }
    return ids;
}

// systemKey -> _id of every system account of an organization (chart and
// drawers). Only COMMITTED accounts are cached, and a systemKey is immutable
// and never deleted, so an entry never goes stale. A miss re-reads the
// database before it creates anything.
const chartCache = createTtlCache(5 * 60 * 1000);
export const clearChartCache = () => chartCache.clear();

async function loadKeys(organizationId) {
    const rows = await Account.find({ organizationId, systemKey: { $exists: true } }).select("systemKey").lean();
    const map = new Map(rows.map((a) => [a.systemKey, a._id]));
    chartCache.set(String(organizationId), map);
    return map;
}

/** Map of systemKey -> account _id for the organization (cached). */
export async function systemAccounts(organizationId) {
    return chartCache.get(String(organizationId)) ?? loadKeys(organizationId);
}

/**
 * The _id of a system account. On a miss: refresh from the database, then
 * create it in `session` (the preset, or a branch's drawer). A new id made
 * in a transaction is NOT cached: the transaction may still roll back.
 */
export async function accountIdFor(session, organizationId, systemKey) {
    const cached = (await systemAccounts(organizationId)).get(systemKey);
    if (cached) return cached;
    const fresh = (await loadKeys(organizationId)).get(systemKey);
    if (fresh) return fresh;

    if (isDrawerKey(systemKey)) {
        const drawer = await ensureDrawer(systemKey.slice("drawer:".length), session);
        return drawer._id;
    }
    const row = PRESET_BY_KEY.get(systemKey);
    if (!row) throw new LedgerRuleError(`unknown ledger account "${systemKey}"`);
    return (await upsertPreset(organizationId, row, session))._id;
}

/**
 * The 7 manual-journal accounts (Fixed assets, Accrued expenses, Loans and
 * other payables, Other income, Bank charges, Depreciation, Other
 * adjustments), created when missing. Idempotent and race-safe: the upsert is
 * $setOnInsert only, and two requests that race on the same missing account
 * collide on the unique { organizationId, systemKey } index; the loser
 * (E11000) simply reads the winner's row. One cached read when all exist.
 * Returns a Map systemKey -> _id for those 7 keys.
 */
export async function ensureManualAccounts(organizationId, session = null) {
    const wanted = MANUAL_NEW_KEYS;
    let known = session ? await loadKeys(organizationId) : await systemAccounts(organizationId);
    if (!wanted.every((k) => known.has(k))) known = await loadKeys(organizationId);
    const out = new Map();
    let created = false;
    for (const key of wanted) {
        if (known.has(key)) { out.set(key, known.get(key)); continue; }
        let row;
        try {
            row = await upsertPreset(organizationId, PRESET_BY_KEY.get(key), session);
        } catch (err) {
            if (err?.code !== 11000 || session) throw err;
            row = await Account.findOne({ organizationId, systemKey: key }).select("_id").lean();
            if (!row) throw err;
        }
        out.set(key, row._id);
        created = true;
    }
    // Only committed ids are cached: with a session the caller's transaction may still roll back.
    if (created && !session) chartCache.clear();
    return out;
}

/**
 * One preset account (for example "bad_debts") created when missing, for
 * organizations whose chart predates it. NOT in a session: call it before the
 * transaction, so the posting transaction never has to upsert. Race-safe: the
 * upsert is $setOnInsert only; the loser of a race on the unique
 * { organizationId, systemKey } index (E11000) reads the winner's row.
 * Returns the account _id.
 */
export async function ensureAccount(organizationId, systemKey) {
    const known = await systemAccounts(organizationId);
    if (known.has(systemKey)) return known.get(systemKey);
    const fresh = (await loadKeys(organizationId)).get(systemKey);
    if (fresh) return fresh;
    const row = PRESET_BY_KEY.get(systemKey);
    if (!row) throw new LedgerRuleError(`unknown ledger account "${systemKey}"`);
    let doc;
    try {
        doc = await upsertPreset(organizationId, row, null);
    } catch (err) {
        if (err?.code !== 11000) throw err;
        doc = await Account.findOne({ organizationId, systemKey }).select("_id").lean();
        if (!doc) throw err;
    }
    chartCache.clear();
    return doc._id;
}
