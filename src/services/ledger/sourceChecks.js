import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Customer from "../../Schemas/customer.js";
import DayClose from "../../Schemas/dayClose.js";
import Expense from "../../Schemas/expense.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import LedgerEntry from "../../Schemas/ledgerEntry.js";
import ManualJournal from "../../Schemas/manualJournal.js";
import CustomerWriteOff from "../../Schemas/customerWriteOff.js";
import MoneyMovement from "../../Schemas/moneyMovement.js";
import Organization from "../../Schemas/organization.js";
import Sale from "../../Schemas/sale.js";
import SaleReturn from "../../Schemas/saleReturn.js";
import SalaryPayment from "../../Schemas/salaryPayment.js";
import StockAdjustment from "../../Schemas/stockAdjustment.js";
import StockBatch from "../../Schemas/stockBatch.js";
import StockCount from "../../Schemas/stockCount.js";
import StockTransfer from "../../Schemas/stockTransfer.js";
import Supplier from "../../Schemas/supplier.js";
import SupplierLedger from "../../Schemas/supplierLedger.js";
import { buildCheck } from "./consistency.js";
import { LedgerRuleError } from "./errors.js";
import { scopeOf } from "./periodChecks.js";
import { withHoAccountLines } from "./postingService.js";
import { collectDrafts } from "./repost.js";

/**
 * Checks, section `sources` (plans/general-ledger-phase3.md section 5.4).
 * Read only: nothing is written, not even a missing system account (the
 * posting service would create one; here an unknown account is just reported).
 *
 *   missingEntries  error  sources of the window with no entry (what
 *                          ledger:repost-missing would post)
 *   drift           warn   entries whose net lines differ from the document now
 *   orphanEntries   error  entries whose source document is gone and that have
 *                          no reversal (a deleted expense has one: not an orphan)
 *   ruleErrors      warn   sources the rules could not post
 *
 * Every check returns a total (`missing`, `drift`, `orphans`, `ruleErrors`)
 * and `items`, at most ITEMS_MAX of them.
 *
 * Day closes are not part of missingEntries (their entries depend on the
 * drawer at the time; `ledger:repost-missing` handles them with its sweep).
 */

export const ITEMS_MAX = 50;
export const KEY_BATCH = 1000;
export const ID_BATCH = 500;
export const ORPHAN_ENTRY_CAP = 20000;

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const paisa = (v) => Math.round((Number(v) || 0) * 100);
const bk = (b) => (b ? String(b) : "head");

export const SOURCE_DEFS = {
    missingEntries: { key: "missingEntries", label: "Every sale, payment, expense, stock and transfer has its entry in the books", severity: "error", hint: "repost" },
    drift: { key: "drift", label: "Every entry still matches its document", severity: "warn", hint: "support" },
    orphanEntries: { key: "orphanEntries", label: "Every entry still has its document (or a reversal)", severity: "error", hint: "support" },
    ruleErrors: { key: "ruleErrors", label: "Every document can be posted by the rules", severity: "warn", hint: "support" },
};

function netOf(lines) {
    const m = new Map();
    for (const l of lines) {
        const k = `${String(l.accountId)}|${bk(l.branchId)}`;
        m.set(k, (m.get(k) ?? 0) + paisa(l.debit) - paisa(l.credit));
    }
    for (const [k, v] of m) if (v === 0) m.delete(k);
    return m;
}
const sameNet = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
const show = (m) => [...m].map(([k, v]) => `${k} ${v / 100}`).sort();

/** The lines of a draft with real account ids, read only (a missing account becomes a "?key" placeholder). */
function resolve(draft, ids) {
    const idOf = (ref) => {
        if (typeof ref === "string") return ids.get(ref) ?? `?${ref}`;
        if (ref?.moneyAccountId) return String(ref.moneyAccountId);
        if (ref?.accountId) return String(ref.accountId);
        if (ref?.drawerOf) return ids.get(`drawer:${String(ref.drawerOf)}`) ?? `?drawer:${String(ref.drawerOf)}`;
        throw new LedgerRuleError("a line has no usable account");
    };
    return withHoAccountLines(draft.lines ?? []).map((l) => ({ accountId: idOf(l.account), branchId: l.branchId ?? null, debit: l.debit, credit: l.credit }));
}

/** The drafts of the window and what the journal has for them, once per run: { missing, drift, ruleErrors, scanned }. */
const sourcesOf = (ctx) => ctx.once("sources", async () => {
    const w = await scopeOf(ctx);
    const { jobs, ruleErrors, scanned } = await collectDrafts({
        organizationId: ctx.organizationId, ledger: ctx.ledger, since: w.from, until: w.to,
        salesBy: "createdAt", expensesBy: "date", branchIds: [...(await ctx.branches()).keys()].map(oid),
        maxTimeMS: (name) => ctx.query(`sources.${name}`),
    });

    const accounts = await Account.find({ organizationId: ctx.organizationId, systemKey: { $exists: true } })
        .select("systemKey").maxTimeMS(await ctx.query("sources.accounts")).lean();
    const ids = new Map(accounts.map((a) => [a.systemKey, String(a._id)]));

    // What the journal has: by posting key in batches, and for expenses (an edit makes new keys) by source.
    const byKey = new Map();
    const bySource = new Map();
    const keyed = jobs.filter((j) => j.type !== "expense").map((j) => j.draft.postingKey);
    for (let i = 0; i < keyed.length; i += KEY_BATCH) {
        const rows = await JournalEntry.find({ organizationId: oid(ctx.organizationId), postingKey: { $in: keyed.slice(i, i + KEY_BATCH) } })
            .select("postingKey lines").maxTimeMS(await ctx.query("sources.keys")).lean();
        for (const r of rows) byKey.set(r.postingKey, r.lines);
    }
    const expenseIds = jobs.filter((j) => j.type === "expense").map((j) => j.draft.sourceId);
    for (let i = 0; i < expenseIds.length; i += KEY_BATCH) {
        const rows = await JournalEntry.find({ organizationId: oid(ctx.organizationId), sourceId: { $in: expenseIds.slice(i, i + KEY_BATCH) } })
            .select("sourceId lines").maxTimeMS(await ctx.query("sources.expenseEntries")).lean();
        for (const r of rows) {
            const k = String(r.sourceId);
            bySource.set(k, [...(bySource.get(k) ?? []), ...r.lines]);
        }
    }

    const missing = [];
    const drift = [];
    const errors = [...ruleErrors];
    for (const { type, draft } of jobs) {
        const sourceId = String(draft.sourceId);
        let built;
        try {
            built = resolve(draft, ids);
        } catch (err) {
            if (!(err instanceof LedgerRuleError)) throw err;
            errors.push({ type, sourceId, message: err.message });
            continue;
        }
        const have = type === "expense" ? bySource.get(sourceId) : byKey.get(draft.postingKey);
        if (!have) {
            const eventDate = new Date(draft.date);
            missing.push({ type, sourceId, postingKey: draft.postingKey, date: eventDate < ctx.ledger.startedAt ? ctx.ledger.startedAt : eventDate, memo: draft.memo ?? null });
        } else if (!sameNet(netOf(have), netOf(built))) {
            drift.push({ type, sourceId, postingKey: draft.postingKey, books: show(netOf(have)), document: show(netOf(built)) });
        }
    }
    return { missing, drift, ruleErrors: errors, scanned };
});

const byType = (list) => {
    const m = {};
    for (const x of list) m[x.type] = (m[x.type] ?? 0) + 1;
    return Object.entries(m).map(([t, n]) => `${t} ${n}`).join(", ");
};

async function missingEntries(ctx) {
    const { missing } = await sourcesOf(ctx);
    const problems = missing.length === 0 ? [] : [
        `${missing.length} source(s) have no entry in the books (${byType(missing)})`,
        ...missing.slice(0, 10).map((m) => `${m.type} ${m.sourceId} (${m.postingKey})`),
    ];
    return buildCheck(SOURCE_DEFS.missingEntries, { problems, extra: { missing: missing.length, items: missing.slice(0, ITEMS_MAX) } });
}

async function drift(ctx) {
    const { drift: list } = await sourcesOf(ctx);
    const problems = list.length === 0 ? [] : [
        `${list.length} entr${list.length === 1 ? "y differs" : "ies differ"} from the document now (${byType(list)})`,
        ...list.slice(0, 10).map((d) => `${d.type} ${d.sourceId} (${d.postingKey}): books ${d.books.join("; ")} | document ${d.document.join("; ")}`),
    ];
    return buildCheck(SOURCE_DEFS.drift, { problems, extra: { drift: list.length, items: list.slice(0, ITEMS_MAX) } });
}

async function ruleErrors(ctx) {
    const { ruleErrors: list } = await sourcesOf(ctx);
    const problems = list.length === 0 ? [] : [
        `${list.length} source(s) cannot be posted by the rules (${byType(list)})`,
        ...list.slice(0, 10).map((e) => `${e.type} ${e.sourceId}: ${e.message}`),
    ];
    return buildCheck(SOURCE_DEFS.ruleErrors, { problems, extra: { ruleErrors: list.length, items: list.slice(0, ITEMS_MAX) } });
}

// ── orphanEntries ─────────────────────────────────────────────────────────

/** The collection a source of an entry lives in, from its sourceType and key. */
function modelOf(entry) {
    switch (entry.sourceType) {
        case "sale": return Sale;
        case "return": return SaleReturn;
        case "customer_payment": return LedgerEntry;
        case "supplier_payment": return SupplierLedger;
        case "stock_in": return StockBatch;
        case "supplier_opening": return Supplier;
        case "customer_opening": return Customer;
        case "adjustment": return String(entry.postingKey).startsWith("count:") ? StockCount : StockAdjustment;
        case "transfer_send": case "transfer_receive": case "transfer_cancel": return StockTransfer;
        case "expense": return Expense;
        case "salary": return SalaryPayment;
        case "day_close": return DayClose;
        case "opening": return Organization;
        case "money_move": return MoneyMovement;
        case "customer_writeoff": return CustomerWriteOff;
        case "manual_journal": return ManualJournal;
        default: return null;
    }
}

async function orphanEntries(ctx) {
    const w = await scopeOf(ctx);
    const O = oid(ctx.organizationId);
    const found = await JournalEntry.find({ organizationId: O, date: { $gte: w.from, $lt: w.to } })
        .sort({ date: -1 }).limit(ORPHAN_ENTRY_CAP + 1)
        .select("sourceType sourceId postingKey reversalOf date memo")
        .maxTimeMS(await ctx.query("orphans.entries")).lean();
    const capped = found.length > ORPHAN_ENTRY_CAP;
    const entries = capped ? found.slice(0, ORPHAN_ENTRY_CAP) : found;

    // An entry that was reversed, and the reversals themselves, are settled.
    const reversed = new Set(entries.filter((e) => e.reversalOf).map((e) => String(e.reversalOf)));
    const live = entries.filter((e) => !e.reversalOf && !reversed.has(String(e._id)));

    const groups = new Map(); // model -> { model, ids:Set }
    for (const e of live) {
        const model = modelOf(e);
        if (!model) continue;
        if (!groups.has(model)) groups.set(model, new Set());
        groups.get(model).add(String(e.sourceId));
    }
    const exists = new Map(); // model -> Set of ids that exist
    for (const [model, idSet] of groups) {
        const present = new Set();
        const list = [...idSet];
        for (let i = 0; i < list.length; i += ID_BATCH) {
            // By _id only: an ObjectId is unique across organizations, and adding the organization made Mongo walk another index.
            const rows = await model.find({ _id: { $in: list.slice(i, i + ID_BATCH) } }).select("_id").maxTimeMS(await ctx.query("orphans.sources")).lean();
            for (const r of rows) present.add(String(r._id));
        }
        exists.set(model, present);
    }
    const orphans = [];
    for (const e of live) {
        const model = modelOf(e);
        if (!model || exists.get(model)?.has(String(e.sourceId))) continue;
        orphans.push({ type: e.sourceType, sourceId: String(e.sourceId), postingKey: e.postingKey, date: e.date, memo: e.memo ?? null });
    }
    const problems = orphans.length === 0 ? [] : [
        `${orphans.length} entr${orphans.length === 1 ? "y has" : "ies have"} no document and no reversal (${byType(orphans)})`,
        ...orphans.slice(0, 10).map((o) => `${o.type} ${o.sourceId} (${o.postingKey})`),
    ];
    return buildCheck(SOURCE_DEFS.orphanEntries, {
        problems, extra: { orphans: orphans.length, items: orphans.slice(0, ITEMS_MAX), checked: entries.length, ...(capped ? { capped: true } : {}) },
    });
}

export const SOURCE_RUNNERS = Object.freeze({ missingEntries, drift, orphanEntries, ruleErrors });
export const SOURCE_KEYS = Object.freeze(["missingEntries", "drift", "orphanEntries", "ruleErrors"]);
