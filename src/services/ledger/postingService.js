import JournalEntry, { monthKeyOf } from "../../Schemas/journalEntry.js";
import Organization from "../../Schemas/organization.js";
import { LedgerRuleError } from "./errors.js";
import { accountIdFor } from "./chart.js";

/**
 * The posting service (plans/general-ledger-phase2.md section 4). Hooks call
 * `post(session, organizationId, draft)` inside the transaction of the
 * business event, AFTER its own documents are written. Everything uses the
 * caller's session.
 *
 * Skips silently (returns { posted: false, reason }):
 *   off            LEDGER_POSTING=off (kill switch, read on every call)
 *   not_started    the organization has no Organization.ledger
 *   predates_start the draft's source record was created before go-live
 *   no_draft       the rule returned null (nothing to post)
 *
 * Failure policy (owner decision, plan section 15 Q2):
 *   - a LOGIC error (rule bug, unknown account key, an entry that does not
 *     balance or breaks the JournalEntry validation) happens before any
 *     write: it is logged as LEDGER_POST_SKIPPED and the event succeeds.
 *     With LEDGER_STRICT=1 (tests) it is rethrown instead.
 *   - a DATABASE error propagates and rolls the whole event back.
 */

export const ledgerEnabled = () => process.env.LEDGER_POSTING !== "off";
const strict = () => process.env.LEDGER_STRICT === "1";

/**
 * The started ledger { startedAt, startDate } of an organization, or null. One read in `session`.
 * `openingPending: true` is added only between the two phases of Start (the
 * ledger is on, the opening entry is not written yet); it is absent otherwise.
 */
export async function getLedger(session, organizationId) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").session(session ?? null).lean();
    if (!org?.ledger?.startedAt) return null;
    return {
        startedAt: org.ledger.startedAt,
        startDate: org.ledger.startDate,
        ...(org.ledger.openingPending ? { openingPending: true } : {}),
    };
}

const toPaisaInt = (value) => {
    const n = Number(value ?? 0);
    if (!Number.isFinite(n) || n < 0) throw new LedgerRuleError(`bad amount ${value}`);
    return Math.round(n * 100);
};

/**
 * Pure. Normalizes draft lines to integer paisa and adds the Head office
 * account ("ho_account") lines: for every branch partition (null = Head
 * office) whose debits and credits differ, one ho_account line in that same
 * partition takes the difference (credit when debits are bigger). If the
 * whole entry balances, the added lines net to zero across partitions.
 * Throws a LedgerRuleError when the lines do not balance as a whole.
 * Returns [{ account, branchId, debit, credit }] in rupees, zero lines dropped.
 */
export function withHoAccountLines(lines) {
    const kept = [];
    const net = new Map(); // partition -> debit paisa - credit paisa
    const order = [];
    for (const l of lines) {
        const dr = toPaisaInt(l.debit);
        const cr = toPaisaInt(l.credit);
        if (dr > 0 && cr > 0) throw new LedgerRuleError("a line must be a debit or a credit, not both");
        if (dr === 0 && cr === 0) continue;
        if (l.account === undefined || l.account === null) throw new LedgerRuleError("a line has no account");
        const branchId = l.branchId ?? null;
        const key = branchId ? String(branchId) : "head";
        if (!net.has(key)) { net.set(key, 0); order.push([key, branchId]); }
        net.set(key, net.get(key) + dr - cr);
        kept.push({ account: l.account, branchId, dr, cr });
    }
    // A draft must balance as a whole BEFORE the ho_account lines: they only
    // move imbalance between partitions and must never hide a rule bug.
    let total = 0;
    for (const v of net.values()) total += v;
    if (total !== 0) throw new LedgerRuleError("draft debits and credits do not balance");
    for (const [key, branchId] of order) {
        const d = net.get(key);
        if (d === 0) continue;
        kept.push({ account: "ho_account", branchId, dr: d < 0 ? -d : 0, cr: d > 0 ? d : 0 });
    }
    return kept.map((l) => ({ account: l.account, branchId: l.branchId, debit: l.dr / 100, credit: l.cr / 100 }));
}

async function resolveLines(session, organizationId, lines) {
    const out = [];
    for (const l of lines) {
        let accountId;
        const ref = l.account;
        if (typeof ref === "string") accountId = await accountIdFor(session, organizationId, ref);
        else if (ref?.moneyAccountId) accountId = ref.moneyAccountId;
        else if (ref?.accountId) accountId = ref.accountId;
        else if (ref?.drawerOf) accountId = await accountIdFor(session, organizationId, `drawer:${String(ref.drawerOf)}`);
        else throw new LedgerRuleError("a line has no usable account");
        out.push({ accountId, branchId: l.branchId, debit: l.debit, credit: l.credit });
    }
    return out;
}

/**
 * Build and VALIDATE the JournalEntry of a draft (no write). Entry date =
 * max(draft.date, startedAt). Anything that goes wrong here is a logic
 * error. Returns the unsaved document.
 */
export async function buildEntry(session, organizationId, draft, ledger) {
    if (!draft.sourceType || !draft.sourceId || !draft.postingKey) throw new LedgerRuleError("draft is missing its source or key");
    const eventDate = new Date(draft.date);
    if (Number.isNaN(eventDate.getTime())) throw new LedgerRuleError("draft has no valid date");
    const date = eventDate < ledger.startedAt ? new Date(ledger.startedAt) : eventDate;
    const lines = await resolveLines(session, organizationId, withHoAccountLines(draft.lines ?? []));
    // The entry this one reverses, when it was posted (the repost script links the rest).
    const reversed = draft.reversesKey
        ? await JournalEntry.findOne({ organizationId, postingKey: draft.reversesKey }).select("_id").session(session ?? null).lean()
        : null;
    const entry = new JournalEntry({
        organizationId,
        date,
        monthKey: monthKeyOf(date),
        sourceType: draft.sourceType,
        sourceId: draft.sourceId,
        postingKey: draft.postingKey,
        ...(reversed ? { reversalOf: reversed._id } : {}),
        ...(draft.memo ? { memo: String(draft.memo).slice(0, 200) } : {}),
        ...(draft.createdBy ? { createdBy: draft.createdBy } : {}),
        lines,
    });
    await entry.validate();
    return entry;
}

function skipped(err, organizationId, draft) {
    console.error("LEDGER_POST_SKIPPED", JSON.stringify({
        organizationId: String(organizationId),
        sourceType: draft?.sourceType ?? null,
        sourceId: draft?.sourceId ? String(draft.sourceId) : null,
        message: err.message,
    }));
    if (strict()) throw err;
    return { posted: false, reason: "rule_error" };
}

// A validation failure (JournalEntry hook, Mongoose schema) is a logic
// error: nothing was written. Anything else is a database problem.
const isLogicError = (err) => err instanceof LedgerRuleError
    || err?.name === "ValidationError"
    || (err instanceof Error && err.message.startsWith("JournalEntry:"));

/**
 * Insert the entry of `draft` WITHOUT the off / not-started / predates
 * checks (used by startLedger for the opening entry; `post` calls it after
 * its checks). Date is clamped to ledger.startedAt.
 */
export async function insertEntry(session, organizationId, draft, ledger) {
    const entry = await buildEntry(session, organizationId, draft, ledger);
    // Already validated above, so a failure from here on is a database one.
    await entry.save({ session, validateBeforeSave: false });
    return entry;
}

/**
 * Post a draft. `draftOrBuilder` is a draft, or a (possibly async) function
 * that builds it from saved documents (it gets `{ ledger }`, the started
 * ledger { startedAt, startDate }); the function only runs when the
 * ledger is on and started, and a rule bug inside it counts as a logic error.
 * Returns { posted, reason?, entryId? }.
 */
export async function post(session, organizationId, draftOrBuilder, options = {}) {
    const { ledger, off } = await ledgerFor(session, organizationId, options);
    if (off) return off;
    const { entry, skip } = await prepare(session, organizationId, draftOrBuilder, ledger);
    if (skip) return skip;
    await entry.save({ session, validateBeforeSave: false });
    return { posted: true, entryId: entry._id };
}

/**
 * Post the drafts of one document with one ledger read and one insert, with the
 * rules of `post` for each: a rule bug in one skips that one only, a database
 * error rolls everything back. Returns what `post` returns, in the same order.
 */
export async function postMany(session, organizationId, draftsOrBuilders, options = {}) {
    if (!draftsOrBuilders.length) return [];
    const { ledger, off } = await ledgerFor(session, organizationId, options);
    if (off) return draftsOrBuilders.map(() => off);
    const prepared = [];
    for (const d of draftsOrBuilders) prepared.push(await prepare(session, organizationId, d, ledger));
    const entries = prepared.flatMap((p) => p.entry ?? []);
    if (entries.length) await JournalEntry.insertMany(entries, { session, ordered: true });
    return prepared.map(({ entry, skip }) => skip ?? { posted: true, entryId: entry._id });
}

/** { ledger } to post to, or { off } = why nothing is posted. */
async function ledgerFor(session, organizationId, options) {
    if (!ledgerEnabled()) return { off: { posted: false, reason: "off" } };
    // A caller that already read the ledger (stock count approval) passes it: no second read.
    const ledger = options.ledger !== undefined ? options.ledger : await getLedger(session, organizationId);
    return ledger ? { ledger } : { off: { posted: false, reason: "not_started" } };
}

/** { entry } validated and not saved yet, or { skip } = the answer when this draft is not posted. */
async function prepare(session, organizationId, draftOrBuilder, ledger) {
    let draft = null;
    try {
        draft = typeof draftOrBuilder === "function" ? await draftOrBuilder({ ledger }) : draftOrBuilder;
        if (!draft) return { skip: { posted: false, reason: "no_draft" } };
        if (draft.sourceCreatedAt && new Date(draft.sourceCreatedAt) < ledger.startedAt) {
            return { skip: { posted: false, reason: "predates_start" } };
        }
        return { entry: await buildEntry(session, organizationId, draft, ledger) };
    } catch (err) {
        if (!isLogicError(err)) throw err;
        return { skip: skipped(err, organizationId, draft) };
    }
}

/**
 * Reverse every live (not yet reversed) entry of one source: a new entry
 * with the same date, month, source and swapped lines, key rev:<originalId>,
 * reversalOf the original. Same skip rules as post (off / not started).
 * Nothing live means nothing to do. A reversal copies lines that already
 * balance, so it has no logic-error path: any error here is a DB error.
 * Returns { reversed: number, reason? }.
 */
export async function reverseBySource(session, organizationId, { sourceType, sourceId, userId = null, memo = null }) {
    if (!ledgerEnabled()) return { reversed: 0, reason: "off" };
    const ledger = await getLedger(session, organizationId);
    if (!ledger) return { reversed: 0, reason: "not_started" };

    const rows = await JournalEntry.find({ organizationId, sourceId }).session(session).lean();
    const reversedIds = new Set(rows.filter((r) => r.reversalOf).map((r) => String(r.reversalOf)));
    const live = rows.filter((r) => r.sourceType === sourceType && !r.reversalOf && !reversedIds.has(String(r._id)));

    for (const original of live) {
        const reversal = new JournalEntry({
            organizationId,
            date: original.date,
            monthKey: original.monthKey,
            sourceType: original.sourceType,
            sourceId: original.sourceId,
            postingKey: `rev:${original._id}`,
            reversalOf: original._id,
            memo: String(memo ?? `Reversal of ${original.postingKey}`).slice(0, 200),
            ...(userId ? { createdBy: userId } : {}),
            lines: original.lines.map((l) => ({
                accountId: l.accountId, branchId: l.branchId ?? null, debit: l.credit, credit: l.debit,
            })),
        });
        await reversal.save({ session });
    }
    return { reversed: live.length };
}
