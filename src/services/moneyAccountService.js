import mongoose from "mongoose";
import Account, { drawerAccountDoc, drawerSystemKey, isDrawerKey } from "../Schemas/account.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction } from "../utils/transaction.js";
import { findSameName, cleanName } from "../utils/duplicates.js";

/**
 * Money accounts (General ledger Phase 1, plans/general-ledger.md §3, §5).
 *
 * A money account is where money physically goes: each branch's cash drawer
 * (a system account made automatically) or an account the owner adds (bank,
 * JazzCash, Easypaisa, other, or cash kept away from the drawer).
 *
 * Source records (sale, payment, expense, ...) store the chosen account id.
 * ABSENT means the branch's cash drawer: the branch's own drawer is never
 * stored, so old records and drawer records look the same. Any stored id is
 * therefore a non-drawer account; readers still treat a stored drawer id as
 * the drawer (see drawerIdsOf), to be safe.
 */

const DRAWER_FIRST = (a, b) => Number(b.isDrawer) - Number(a.isDrawer)
    || (a.branchId ? 0 : 1) - (b.branchId ? 0 : 1)
    || String(a.name).localeCompare(String(b.name));

/** systemKey of the "Cash with owner" money account (preset 1010, Head office). */
export const CASH_WITH_OWNER_KEY = "cash_with_owner";

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/** Fields of a money account as the owner sees it (no balances in Phase 1). */
export function shapeAccount(a) {
    return {
        _id: a._id,
        code: a.code,
        name: a.name,
        moneyKind: a.moneyKind,
        group: a.group,
        branchId: a.branchId ?? null,
        last4: a.last4 ?? null,
        isActive: a.isActive !== false,
        isDrawer: isDrawerKey(a.systemKey),
        isSystem: a.isSystem === true,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
    };
}

/** The few fields staff need for the payment picker (no balances, no last4). */
export const shapePickerAccount = (a) => ({
    _id: a._id,
    name: a.name,
    moneyKind: a.moneyKind,
    branchId: a.branchId ?? null,
    isDrawer: isDrawerKey(a.systemKey),
});

/**
 * Branch B's cash drawer, created when missing (idempotent upsert on the
 * unique { organizationId, systemKey } index, $setOnInsert only, so an
 * existing drawer is never changed). `branch` is a branch document or id;
 * with an id the branch is read first (in `session`).
 * Returns the drawer document (lean).
 */
export async function ensureDrawer(branch, session = null, { createdBy = null } = {}) {
    let b = branch;
    if (!b || typeof b !== "object" || !b.organizationId) {
        b = await Branch.findById(branch).select("organizationId name").session(session).lean();
        if (!b) throw new AppError(400, "Branch not found");
    }
    const doc = drawerAccountDoc({ organizationId: b.organizationId, branchId: b._id, branchName: b.name, createdBy });
    const now = new Date();
    const filter = { organizationId: b.organizationId, systemKey: doc.systemKey };
    const upsert = () => Account.findOneAndUpdate(
        filter,
        { $setOnInsert: { ...doc, createdAt: now, updatedAt: now } },
        // timestamps: false, or Mongoose would $set updatedAt on every call.
        { upsert: true, returnDocument: "after", session, timestamps: false },
    ).lean();
    try {
        return await upsert();
    } catch (err) {
        // Two first calls at once outside a transaction: the loser's upsert
        // hits the unique index; the drawer exists now.
        if (err?.code === 11000 && !session) return Account.findOne(filter).lean();
        throw err;
    }
}

/** Active money accounts branch B may use (its own + Head office), drawer first. */
async function usableAccounts(organizationId, branchId, { includeInactive = false } = {}) {
    const rows = await Account.find({
        organizationId, isMoney: true, branchId: { $in: [branchId, null] },
    }).lean();
    return rows.filter((a) => includeInactive || a.isActive !== false);
}

/**
 * GET /money-accounts?branchId=&purpose= — the payment picker of one branch:
 * the branch's drawer first, then its own accounts, then Head office
 * accounts. Only active accounts. Makes the drawer if it is missing
 * (branches created before the backfill ran).
 *
 * purpose (General ledger 2c), absent = every usable account, as before:
 *   counter   where a customer can pay at the counter: "Cash with owner" is
 *             left out, so it never shows as a payment chip in a branch
 *   handover  where the closing cash can be handed to: Head office accounts
 *             (Cash with owner first) and this branch's non-drawer accounts;
 *             no cash drawer
 */
export async function listForBranch({ organizationId, branchId, purpose = null }) {
    const branch = await Branch.findOne({ _id: branchId, organizationId }).select("organizationId name").lean();
    if (!branch) throw new AppError(400, "Branch not found in your organization", { code: "BUSINESS_RULE", field: "branchId" });

    let rows = await usableAccounts(organizationId, branchId);
    const drawerKey = drawerSystemKey(branchId);
    if (!rows.some((a) => a.systemKey === drawerKey)) {
        await ensureDrawer(branch);
        rows = await usableAccounts(organizationId, branchId);
    }
    if (purpose === "counter") rows = rows.filter((a) => a.systemKey !== CASH_WITH_OWNER_KEY);
    else if (purpose === "handover") rows = rows.filter((a) => !isDrawerKey(a.systemKey));
    // Another branch's drawer can never be picked (branchId differs), so
    // isDrawer here is always this branch's drawer.
    const out = rows.map(shapePickerAccount);
    if (purpose === "handover") {
        // Cash with owner (the default) first, then the branch's own, then Head office.
        const rank = (a) => (a.systemKey === CASH_WITH_OWNER_KEY ? 0 : a.branchId ? 1 : 2);
        const byId = new Map(rows.map((a) => [String(a._id), a]));
        return out.sort((a, b) => rank(byId.get(String(a._id))) - rank(byId.get(String(b._id)))
            || String(a.name).localeCompare(String(b.name)));
    }
    return out.sort(DRAWER_FIRST);
}

/**
 * Owner list: every money account of the organization (inactive too), with
 * a drawer for each active branch (made if missing). Branch accounts carry
 * branchName; Head office accounts have branchId null.
 */
export async function listAll({ organizationId }) {
    const branches = await Branch.find({ organizationId }).select("organizationId name isActive").lean();
    let rows = await Account.find({ organizationId, isMoney: true }).lean();
    const have = new Set(rows.map((a) => a.systemKey).filter(Boolean));
    const missing = branches.filter((b) => b.isActive !== false && !have.has(drawerSystemKey(b._id)));
    if (missing.length) {
        for (const b of missing) await ensureDrawer(b);
        rows = await Account.find({ organizationId, isMoney: true }).lean();
    }
    const names = new Map(branches.map((b) => [String(b._id), b.name]));
    return rows
        .map((a) => ({ ...shapeAccount(a), branchName: a.branchId ? (names.get(String(a.branchId)) ?? null) : null }))
        .sort((a, b) => String(a.branchName ?? "").localeCompare(String(b.branchName ?? "")) || DRAWER_FIRST(a, b));
}

async function requireOrgBranch(organizationId, branchId, session = null) {
    if (branchId == null) return null;
    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true }).select("_id").session(session).lean();
    if (!branch) {
        throw new AppError(400, "Branch not found or inactive", { code: "BUSINESS_RULE", field: "branchId" });
    }
    return branch;
}

/**
 * Refuses a money account that repeats another one of the organization: same
 * name (trimmed, spaces collapsed, any case), same kind, same branch (null =
 * Head office) and same last 4 digits (none = none). Turned-off accounts count
 * too (the message says to turn it back on). 409 DUPLICATE on `name`.
 * QA Phase 1 fixes, step B1, item 17.
 */
export async function assertUniqueMoneyAccount(organizationId, { name, moneyKind, branchId = null, last4 = null }, { excludeId = null, activeOnly = false, session = null } = {}) {
    const [hit] = await findSameName(Account, organizationId, name, {
        excludeId, activeOnly, session,
        extra: { isMoney: true, moneyKind, branchId: branchId ?? null, last4: last4 || null },
        select: "name isActive",
    });
    if (!hit) return;
    const off = hit.isActive === false;
    throw new AppError(
        409,
        off
            ? `A money account named "${hit.name}" already exists but is turned off. Turn it back on instead of adding it again.`
            : `A money account named "${hit.name}" already exists for this branch and type. Choose another name or add the last 4 digits.`,
        { code: "DUPLICATE", field: "name", details: { reason: off ? "exists_inactive" : "exists", existingId: String(hit._id) } },
    );
}

/** POST /money-accounts (owner). branchId null/absent = Head office. */
export async function createAccount({ organizationId, userId, name, moneyKind, branchId = null, last4 = null }) {
    await requireOrgBranch(organizationId, branchId);
    const _id = new mongoose.Types.ObjectId();
    const account = await runInTransaction(async (session) => {
        await assertUniqueMoneyAccount(organizationId, { name, moneyKind, branchId, last4 }, { session });
        const [created] = await Account.create([{
            _id,
            organizationId,
            code: `${moneyKind.toUpperCase()}-${String(_id)}`,
            name: cleanName(name),
            isMoney: true,
            moneyKind,
            branchId: branchId ?? null,
            last4: last4 || null,
            createdBy: userId,
        }], { session });
        return created;
    });
    return shapeAccount(account.toObject());
}

async function findAccount(organizationId, id) {
    if (!mongoose.isValidObjectId(id)) throw new AppError(404, "Money account not found");
    const account = await Account.findOne({ _id: id, organizationId, isMoney: true });
    if (!account) throw new AppError(404, "Money account not found");
    return account;
}

const DRAWER_STAYS_ACTIVE = "The cash drawer of a branch cannot be turned off.";
const DRAWER_STAYS = "The cash drawer of a branch cannot be moved.";
const SYSTEM_STAYS_ACTIVE = "This is a system account and cannot be turned off.";
const SYSTEM_STAYS = "This is a system account and cannot be moved.";
// A system account (a branch drawer, Cash with owner) can be renamed, never turned off or moved.
const stayActiveMessage = (account) => (isDrawerKey(account.systemKey) ? DRAWER_STAYS_ACTIVE : SYSTEM_STAYS_ACTIVE);
const stayPutMessage = (account) => (isDrawerKey(account.systemKey) ? DRAWER_STAYS : SYSTEM_STAYS);

/**
 * PUT /money-accounts/:id (owner): name, last4, isActive, branchId.
 * Saved with doc.save(), so the first-use lock of branchId runs (Account
 * schema). A drawer can be renamed but never turned off or moved.
 */
export async function updateAccount({ organizationId, id, changes }) {
    const account = await findAccount(organizationId, id);
    const system = account.isSystem === true;

    if (changes.isActive === false && system) {
        throw new AppError(409, stayActiveMessage(account), { code: "BUSINESS_RULE", field: "isActive" });
    }
    if (changes.branchId !== undefined && !sameId(changes.branchId, account.branchId)
        && !(changes.branchId == null && account.branchId == null)) {
        if (system) throw new AppError(409, stayPutMessage(account), { code: "BUSINESS_RULE", field: "branchId" });
        await requireOrgBranch(organizationId, changes.branchId);
        account.branchId = changes.branchId ?? null;
    }
    if (changes.last4 !== undefined) {
        if (changes.last4 && account.moneyKind === "cash") {
            throw new AppError(400, "Last 4 digits are only for bank, wallet or other accounts",
                { code: "BUSINESS_RULE", field: "last4" });
        }
        account.last4 = changes.last4 || null;
    }
    if (changes.name !== undefined) account.name = cleanName(changes.name);
    if (changes.isActive !== undefined) account.isActive = changes.isActive;

    // Only a change of name, branch or last 4 digits (or turning it back on)
    // is compared, so an old duplicate can still be edited in other ways.
    const identityChanged = account.isModified("name") || account.isModified("branchId") || account.isModified("last4");
    const turnedOn = account.isModified("isActive") && account.isActive === true;
    if (identityChanged || turnedOn) {
        await assertUniqueMoneyAccount(
            organizationId,
            { name: account.name, moneyKind: account.moneyKind, branchId: account.branchId, last4: account.last4 },
            { excludeId: account._id, activeOnly: !identityChanged },
        );
    }

    await account.save();
    return shapeAccount(account.toObject());
}

/** DELETE /money-accounts/:id (owner): turn off (soft). System accounts never. */
export async function deactivateAccount({ organizationId, id }) {
    const account = await findAccount(organizationId, id);
    if (account.isSystem === true) {
        throw new AppError(409, stayActiveMessage(account), { code: "BUSINESS_RULE", field: "isActive" });
    }
    if (account.isActive === false) throw new AppError(400, "This money account is already turned off");
    account.isActive = false;
    await account.save();
    return shapeAccount(account.toObject());
}

/**
 * Check the money account chosen for a record of branch `branchId`.
 *
 * Valid: an active money account of this organization whose branchId is
 * `branchId` or null (Head office).
 *
 * Returns { moneyAccountId, fallback, branchId }. branchId is the branch
 * partition of the money line in the ledger: the record's branch for the
 * drawer (and for a fallback), the account's own branch (null = Head
 * office) for another account.
 *
 *   - no account given, or the branch's own drawer → moneyAccountId null
 *     (store nothing: absent = drawer);
 *   - another valid account → its _id;
 *   - invalid and offline → moneyAccountId null, fallback true (an offline
 *     sale is NEVER refused for this: a 4xx would park it for attention
 *     and a 5xx would stop the sync queue);
 *   - invalid and online → 400 BUSINESS_RULE with errors[field].
 * Reads in `session` (call it inside the record's transaction).
 */
export async function resolveMoneyAccount({
    organizationId, branchId, accountId, offline = false, session = null, field = "moneyAccountId",
}) {
    if (accountId === undefined || accountId === null || accountId === "") {
        return { moneyAccountId: null, fallback: false, branchId: branchId ?? null };
    }

    let problem = null;
    let account = null;
    if (!mongoose.isValidObjectId(accountId) || !/^[a-f0-9]{24}$/i.test(String(accountId))) {
        problem = "Money account not found";
    } else {
        account = await Account.findOne({ _id: accountId, organizationId, isMoney: true })
            .select("branchId isActive systemKey")
            .session(session)
            .lean();
        if (!account) problem = "Money account not found";
        else if (account.isActive === false) problem = "This money account is turned off";
        else if (account.branchId != null && !sameId(account.branchId, branchId)) {
            problem = "This money account belongs to another branch";
        }
    }

    if (problem) {
        if (offline) return { moneyAccountId: null, fallback: true, branchId: branchId ?? null };
        throw new AppError(400, problem, { code: "BUSINESS_RULE", field });
    }
    if (account.systemKey === drawerSystemKey(branchId)) {
        return { moneyAccountId: null, fallback: false, branchId: branchId ?? null };
    }
    return { moneyAccountId: account._id, fallback: false, branchId: account.branchId ?? null };
}

/**
 * An account an owner money move (capital, drawings, transfer) may use:
 * an active money account of this organization, at ANY branch or Head
 * office, drawers included. Returns { accountId, branchId (null = Head
 * office), isDrawer, name }. 400 BUSINESS_RULE on errors[field] otherwise.
 * Pass `session` inside a transaction.
 */
export async function resolveMoveAccount({ organizationId, accountId, field, session = null }) {
    const bad = (message) => new AppError(400, message, { code: "BUSINESS_RULE", field });
    if (!/^[a-f0-9]{24}$/i.test(String(accountId ?? ""))) throw bad("Money account not found");
    const account = await Account.findOne({ _id: accountId, organizationId, isMoney: true })
        .select("branchId isActive systemKey name").session(session).lean();
    if (!account) throw bad("Money account not found");
    if (account.isActive === false) throw bad("This money account is turned off");
    return { accountId: account._id, branchId: account.branchId ?? null, isDrawer: isDrawerKey(account.systemKey), name: account.name };
}

/**
 * Check the account the closing cash is handed to (day close, General ledger 2c).
 * Valid: an active money account of this organization at Head office
 * (branchId null) or at THIS branch, and never a cash drawer. "Cash with
 * owner" is the default, so it resolves to null (nothing is stored).
 * Returns the account _id, or null for the default. 400 BUSINESS_RULE on
 * errors.handedToAccountId otherwise. Pass `session` inside a transaction.
 */
export async function resolveHandoverAccount({ organizationId, branchId, accountId, session = null }) {
    if (accountId === undefined || accountId === null || accountId === "") return null;
    const bad = (message) => new AppError(400, message, { code: "BUSINESS_RULE", field: "handedToAccountId" });
    if (!/^[a-f0-9]{24}$/i.test(String(accountId))) throw bad("Money account not found");
    const account = await Account.findOne({ _id: accountId, organizationId, isMoney: true })
        .select("branchId isActive systemKey").session(session).lean();
    if (!account) throw bad("Money account not found");
    if (account.isActive === false) throw bad("This money account is turned off");
    if (isDrawerKey(account.systemKey)) throw bad("Cash cannot be handed over to a cash drawer");
    if (account.branchId != null && !sameId(account.branchId, branchId)) throw bad("This money account belongs to another branch");
    return account.systemKey === CASH_WITH_OWNER_KEY ? null : account._id;
}

/**
 * Branch partition of a stored money account id (null = Head office), or
 * `branchId` itself when no account is stored (absent = the drawer).
 */
export async function moneyBranchOf({ organizationId, branchId, accountId, session = null }) {
    if (!accountId) return branchId ?? null;
    const account = await Account.findOne({ _id: accountId, organizationId }).select("branchId").session(session).lean();
    return account ? (account.branchId ?? null) : (branchId ?? null);
}

/**
 * Ids (strings) of branch B's drawer account(s), for readers that must treat
 * a stored drawer id as "the drawer". One indexed read
 * ({ organizationId, isMoney, branchId }).
 */
export async function drawerIdsOf(organizationId, branchId) {
    const rows = await Account.find({ organizationId, isMoney: true, branchId })
        .select("systemKey").lean();
    const key = drawerSystemKey(branchId);
    return new Set(rows.filter((a) => a.systemKey === key).map((a) => String(a._id)));
}

/**
 * ObjectIds of the drawer accounts of one branch (branchId given) or of
 * every branch of the organization (branchId null), for aggregations.
 * One read on { organizationId, isMoney, branchId }.
 */
export async function drawerAccountIds(organizationId, branchId = null) {
    const rows = await Account.find({ organizationId, isMoney: true, ...(branchId ? { branchId } : {}) })
        .select("systemKey branchId").lean();
    return rows.filter((a) => a.branchId && a.systemKey === drawerSystemKey(a.branchId)).map((a) => a._id);
}

/** A record's money is in the drawer when it has no account or the drawer's. */
export const inDrawer = (drawerIds, accountId) => accountId == null || drawerIds.has(String(accountId));
