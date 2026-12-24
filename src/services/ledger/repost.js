import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Customer from "../../Schemas/customer.js";
import Expense from "../../Schemas/expense.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import LedgerEntry from "../../Schemas/ledgerEntry.js";
import ManualJournal from "../../Schemas/manualJournal.js";
import MoneyMovement from "../../Schemas/moneyMovement.js";
import Organization from "../../Schemas/organization.js";
import Sale from "../../Schemas/sale.js";
import CustomerWriteOff from "../../Schemas/customerWriteOff.js";
import SaleReturn from "../../Schemas/saleReturn.js";
import SalaryPayment from "../../Schemas/salaryPayment.js";
import StockAdjustment from "../../Schemas/stockAdjustment.js";
import StockBatch from "../../Schemas/stockBatch.js";
import StockCount from "../../Schemas/stockCount.js";
import StockMovement from "../../Schemas/stockMovement.js";
import StockTransfer from "../../Schemas/stockTransfer.js";
import Supplier from "../../Schemas/supplier.js";
import SupplierLedger from "../../Schemas/supplierLedger.js";
import DayClose from "../../Schemas/dayClose.js";
import { localDateString, localMidnight } from "../../utils/period.js";
import { round2 } from "../../utils/transaction.js";
import { postApprovedCloses } from "./dayCloseHooks.js";
import { LedgerRuleError } from "./errors.js";
import { buildEntry } from "./postingService.js";
import * as rules from "./rules.js";

/**
 * ledger:repost-missing (plan section 11). Finds the business events from
 * go-live on that have no journal entry (a bug skipped them, or the kill
 * switch LEDGER_POSTING=off was on) and posts them.
 *
 * It re-derives every draft with the SAME rules.js the hooks use, from the
 * saved documents, so a reposted entry has the lines the live hook would have
 * written. Idempotent: the unique postingKey stops a double post, and
 * existing keys are loaded first. Day closes go through the same sweep
 * (postApprovedCloses) the live code uses, after everything else, because a
 * true-up depends on the drawer balance.
 *
 * Limits (documented, not hidden):
 *   - an expense edited while posting was off is posted in its CURRENT
 *     state (one entry, version 1); the edit history is not replayed
 *   - a document deleted while posting was off leaves no entry
 *   - "drift" = a source that HAS entries whose net lines differ from what
 *     its document says now. Reported only; it is never changed here.
 *   - a sale is recognised as new by when its record was CREATED (the time in
 *     its _id), not by its sale time, so an offline sale made before go-live
 *     and synced after it is included, as the live hook does
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const paisa = (v) => Math.round((Number(v) || 0) * 100);
const idOf = (v) => String(v?._id ?? v);
const bk = (b) => (b ? String(b) : "head");

/** Smallest ObjectId created at or after `date` (ObjectIds carry whole seconds: round UP, so a record made before go-live is never taken in). */
const objectIdFrom = (date) => mongoose.Types.ObjectId.createFromTime(Math.ceil(date.getTime() / 1000));

/** Net debit per "account|branch" of a list of lines, in paisa, zero entries removed. */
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

/** insertMany(ordered:false) in chunks; a duplicate key (already posted) is ignored. Returns how many were inserted. */
export async function insertEntries(docs, size = 200) {
    let inserted = 0;
    for (let i = 0; i < docs.length; i += size) {
        const chunk = docs.slice(i, i + size);
        try {
            await JournalEntry.insertMany(chunk, { ordered: false });
            inserted += chunk.length;
        } catch (err) {
            // A duplicate key means someone posted it in the meantime: fine. Anything else is real.
            const writeErrors = err?.writeErrors ?? err?.cause?.writeErrors ?? [];
            const onlyDuplicates = err?.code === 11000
                || (writeErrors.length > 0 && writeErrors.every((e) => (e.code ?? e.err?.code) === 11000));
            if (!onlyDuplicates) throw err;
            const failed = writeErrors.length || 1;
            inserted += Math.max(0, chunk.length - failed);
        }
    }
    return inserted;
}

/** A find/aggregate time limit: a number, a (name) => number function (the Checks deadline), or null (no limit, the script). */
const limitOf = async (maxTimeMS, name) => (typeof maxTimeMS === "function" ? maxTimeMS(name) : (maxTimeMS ?? null));
const withLimit = (q, ms) => (ms ? q.maxTimeMS(ms) : q);

/**
 * Everything the repost does BEFORE it builds entries: reads the source
 * documents created in [since, until) and turns each into a draft with the
 * same rules.js the live hooks use. Reads only.
 *
 *   organizationId, ledger { startedAt, startDate }
 *   since     lower bound (Date)
 *   until     optional upper bound (Date, exclusive); the script has none
 *   salesBy   "id"        sales found by _id >= the ObjectId of `since` (the
 *                         script: a sale is new by when its RECORD was made,
 *                         so an offline sale made before go-live and synced
 *                         after it is included, as the live hook does)
 *             "createdAt" sales found by Sale.createdAt in the window (the
 *                         Checks page, which always has a window)
 *   maxTimeMS a number, a (queryName) => number (the Checks deadline), or null
 *   branchIds (Checks) the organization's branch ids: sales, returns, payments and
 *             expenses all carry a branchId, and naming the branches lets
 *             Mongo use the { organizationId, branchId, createdAt|date } indexes
 *             instead of reading every document of the organization
 *   expensesBy "createdAt" (the script) or "date" (Checks: the day the expense
 *             is for, as the entry is dated; an expense made before go-live
 *             never had an entry and stays out)
 *
 * Returns { jobs: [{ type, draft }], ruleErrors: [{ type, sourceId, message }], scanned }.
 * Day closes are not here: they go through the postApprovedCloses sweep.
 */
export async function collectDrafts({
    organizationId, ledger, since, until = null, salesBy = "id", maxTimeMS = null, branchIds = null, expensesBy = "createdAt",
} = {}) {
    const O = oid(organizationId);
    const scope = { organizationId: O };
    const find = async (name, query) => withLimit(query, await limitOf(maxTimeMS, name));
    /** { $gte: since, $lt: until? } for one date field. */
    const range = (extra = {}) => ({ $gte: since, ...(until ? { $lt: until } : {}), ...extra });

    // ── What exists, and the lookups the rules need ───────────────────────
    const accounts = await find("accounts", Account.find({ organizationId: O }).select("branchId").lean());
    const accountBranch = new Map(accounts.map((a) => [String(a._id), a.branchId ?? null]));
    // Customers are looked up by id, in batches, once the documents that name them are loaded.
    const customerBranch = new Map();
    const loadCustomers = async (ids) => {
        const need = [...new Set(ids.filter(Boolean).map(String))].filter((c) => !customerBranch.has(c));
        for (let i = 0; i < need.length; i += 1000) {
            const rows = await find("customers", Customer.find({ ...scope, _id: { $in: need.slice(i, i + 1000) } }).select("branchId").lean());
            for (const c of rows) customerBranch.set(String(c._id), c.branchId);
        }
    };
    // Where the money line sits: the account's branch, or the record's own branch for the drawer.
    const moneyOf = (recordBranchId, accountId) => ({
        moneyAccountId: accountId ?? null,
        branchId: accountId ? (accountBranch.has(String(accountId)) ? accountBranch.get(String(accountId)) : (recordBranchId ?? null)) : (recordBranchId ?? null),
    });
    const customerOf = (customerId) => (customerId && customerBranch.has(String(customerId)) ? { _id: customerId, branchId: customerBranch.get(String(customerId)) } : null);

    // ── The drafts, per kind ───────────────────────────────────────────────
    const jobs = []; // { type, draft }
    const ruleErrors = [];
    const scanned = {};
    const wrap = (type, sourceId, fn) => {
        try {
            const draft = fn();
            if (draft) jobs.push({ type, draft });
        } catch (err) {
            if (!(err instanceof LedgerRuleError)) throw err;
            ruleErrors.push({ type, sourceId: String(sourceId), message: err.message });
        }
    };
    const count = (type, n) => { scanned[type] = (scanned[type] ?? 0) + n; };
    const createdSince = { createdAt: range() };
    const inBranches = branchIds ? { branchId: { $in: branchIds } } : {};

    // Sales (recognised by the time the record was created, see the header).
    const saleFilter = salesBy === "createdAt"
        ? { ...scope, ...inBranches, ...createdSince }
        : { ...scope, _id: { $gte: objectIdFrom(since), ...(until ? { $lt: objectIdFrom(until) } : {}) } };
    const sales = await find("sales", Sale.find(saleFilter).lean());
    count("sale", sales.length);

    // Returns.
    const returns = await find("returns", SaleReturn.find({ ...scope, ...inBranches, ...createdSince }).lean());
    count("return", returns.length);
    const needSale = returns.filter((r) => !r.customerId && r.creditApplied > 0).map((r) => r.saleId);
    const saleCustomer = new Map((needSale.length
        ? await find("returnSales", Sale.find({ organizationId: O, _id: { $in: needSale } }).select("customerId").lean())
        : []).map((s) => [String(s._id), s.customerId]));

    // Customer payments, and payments undone (the up-front payment of a credit sale is inside the sale entry).
    const payments = await find("payments", LedgerEntry.find({ ...scope, ...inBranches, ...createdSince, type: { $in: ["payment", "payment_reversal"] }, atSale: { $ne: true } }).lean());
    count("customer_payment", payments.length);

    await loadCustomers([...sales.map((s) => s.customerId), ...returns.map((r) => r.customerId ?? saleCustomer.get(String(r.saleId))), ...payments.map((e) => e.customerId)]);

    for (const s of sales) {
        // The saved balanceDue shrinks when a later return reduces it: the live hook saw the original.
        const original = { ...s, balanceDue: round2(s.totalAmount - s.amountPaid) };
        wrap("sale", s._id, () => rules.saleDraft({
            sale: original, customer: customerOf(s.customerId), ledger, money: moneyOf(s.branchId, s.moneyAccountId),
        }));
    }
    for (const r of returns) {
        wrap("return", r._id, () => rules.returnDraft({
            saleReturn: r, customer: customerOf(r.customerId ?? saleCustomer.get(String(r.saleId))), money: moneyOf(r.branchId, r.refundAccountId),
        }));
    }
    for (const e of payments) {
        wrap("customer_payment", e._id, () => rules.customerPaymentDraft({
            entry: e, customer: customerOf(e.customerId), money: moneyOf(e.branchId, e.moneyAccountId),
        }));
    }

    // Supplier payments (the part paid at stock in has refType StockBatch and is inside the stock-in entry).
    const supplierPays = await find("supplierPayments", SupplierLedger.find({ ...scope, ...createdSince, type: "payment", refType: { $ne: "StockBatch" } }).lean());
    count("supplier_payment", supplierPays.length);
    for (const e of supplierPays) {
        wrap("supplier_payment", e._id, () => rules.supplierPaymentDraft({ entry: e, money: moneyOf(e.branchId, e.moneyAccountId) }));
    }

    // Stock in (a "purchase" movement points at its batch), and stock in undone (one entry per "purchase_reversal").
    const stockIns = await find("purchases", StockMovement.find({ ...scope, ...createdSince, type: { $in: ["purchase", "purchase_reversal"] } })
        .select("type branchId batchId refId supplierId value createdBy createdAt").lean());
    const purchases = stockIns.filter((m) => m.type === "purchase");
    const undone = stockIns.filter((m) => m.type === "purchase_reversal");
    const batchIds = [...new Set(purchases.map((m) => String(m.batchId ?? m.refId)))];
    const batches = [];
    const paidRows = [];
    for (let i = 0; i < batchIds.length; i += 1000) {
        const chunk = batchIds.slice(i, i + 1000);
        batches.push(...await find("batches", StockBatch.find({ ...scope, _id: { $in: chunk } }).lean()));
        paidRows.push(...await find("batchPayments", SupplierLedger.find({ ...scope, type: "payment", refType: "StockBatch", refId: { $in: chunk } }).select("refId amount").lean()));
    }
    count("stock_in", batches.length);
    const paidOf = new Map(paidRows.map((p) => [String(p.refId), round2(p.amount)]));
    for (const b of batches) {
        const value = round2(b.initialQuantity * b.costPrice);
        wrap("stock_in", b._id, () => rules.stockInDraft({
            batch: b, supplier: b.supplierId ? { _id: b.supplierId } : null,
            paid: b.supplierId ? Math.min(paidOf.get(String(b._id)) ?? 0, value) : 0,
            money: moneyOf(b.branchId, b.paidFromAccountId),
        }));
    }

    count("stock_in_undone", undone.length);
    for (const m of undone) wrap("stock_in_undone", m._id, () => rules.stockInReversalDraft({ movement: m }));

    // Opening balances of customers and suppliers created after go-live.
    const newCustomers = await find("newCustomers", Customer.find({ ...scope, ...createdSince, openingBalance: { $gt: 0 } }).lean());
    count("customer_opening", newCustomers.length);
    for (const c of newCustomers) wrap("customer_opening", c._id, () => rules.customerOpeningDraft({ customer: c }));
    const newSuppliers = await find("newSuppliers", Supplier.find({ ...scope, ...createdSince, openingBalance: { $gt: 0 } }).lean());
    count("supplier_opening", newSuppliers.length);
    for (const s of newSuppliers) wrap("supplier_opening", s._id, () => rules.supplierOpeningDraft({ supplier: s }));

    // Adjustments (a count's corrections are ONE entry per count, below).
    const adjustments = await find("adjustments", StockAdjustment.find({ ...scope, status: "applied", stockCountId: null, appliedAt: range() }).lean());
    count("adjustment", adjustments.length);
    for (const a of adjustments) wrap("adjustment", a._id, () => rules.adjustmentDraft({ adj: a, ledger, userId: a.approvedBy ?? a.createdBy }));
    const counts = await find("counts", StockCount.find({ ...scope, status: "approved", approvedAt: range() }).lean());
    count("stock_count", counts.length);
    for (const c of counts) {
        const applied = await find("countAdjustments", StockAdjustment.find({ ...scope, stockCountId: c._id, status: "applied" }).lean());
        wrap("stock_count", c._id, () => rules.stockCountDraft({ count: c, adjustments: applied, ledger, userId: c.approvedBy }));
    }

    // Transfers: send, receive, cancel are separate events.
    const sent = await find("transfersSent", StockTransfer.find({ ...scope, sentAt: range() }).lean());
    count("transfer_send", sent.length);
    for (const t of sent) wrap("transfer_send", t._id, () => rules.transferSendDraft({ transfer: t, ledger }));
    const received = await find("transfersReceived", StockTransfer.find({ ...scope, status: "received", receivedAt: range() }).lean());
    count("transfer_receive", received.length);
    for (const t of received) wrap("transfer_receive", t._id, () => rules.transferReceiveDraft({ transfer: t }));
    const cancelled = await find("transfersCancelled", StockTransfer.find({ ...scope, status: "cancelled", cancelledAt: range() }).lean());
    count("transfer_cancel", cancelled.length);
    for (const t of cancelled) wrap("transfer_cancel", t._id, () => rules.transferCancelDraft({ transfer: t }));

    // Expenses: judged by the SOURCE (an edited one has a different key than version 1).
    const expenseFilter = expensesBy === "date"
        ? { ...scope, ...inBranches, date: range(), createdAt: { $gte: ledger.startedAt } }
        : { ...scope, ...createdSince };
    const expenses = await find("expenses", Expense.find(expenseFilter).lean());
    count("expense", expenses.length);
    for (const x of expenses) wrap("expense", x._id, () => rules.expenseDraft({ expense: x, money: moneyOf(x.branchId, x.moneyAccountId), version: 1 }));

    // Salary payouts: each payments[] entry, keyed by its index.
    const salaryDocs = await find("salary", SalaryPayment.find({ ...scope, "payments.paidAt": range() }).lean());
    for (const doc of salaryDocs) {
        (doc.payments ?? []).forEach((p, index) => {
            const paidAt = new Date(p.paidAt);
            if (p.legacy || !(paidAt >= since) || (until && !(paidAt < until))) return;
            count("salary", 1);
            const branchId = p.branchId ?? doc.branchId;
            wrap("salary", doc._id, () => rules.salaryDraft({ doc, index, money: moneyOf(branchId, p.moneyAccountId) }));
        });
    }
    // Owner money moves (capital, drawings, transfers), by the Karachi day they are for.
    // Reversed moves are included: the original entry keeps its key, so nothing is missing or drifted.
    const moves = await find("moneyMoves", MoneyMovement.find({
        ...scope, day: { $gte: localDateString(since), ...(until ? { $lt: localDateString(until) } : {}) },
    }).lean());
    count("money_move", moves.length);
    for (const m of moves) wrap("money_move", m._id, () => rules.moneyMoveDraft({ move: m }));
    // Customer write-offs (bad debt): reversed ones included, the original keeps its key. Branch is a snapshot, so no customer load.
    const writeOffs = await find("writeOffs", CustomerWriteOff.find({ ...scope, ...createdSince }).lean());
    count("customer_writeoff", writeOffs.length);
    for (const w of writeOffs) wrap("customer_writeoff", w._id, () => rules.customerWriteOffDraft({ writeOff: w }));
    // Owner manual journals, the same way (reversed ones included: the original keeps its key).
    const journals = await find("manualJournals", ManualJournal.find({
        ...scope, day: { $gte: localDateString(since), ...(until ? { $lt: localDateString(until) } : {}) },
    }).lean());
    count("manual_journal", journals.length);
    for (const j of journals) wrap("manual_journal", j._id, () => rules.manualJournalDraft({ journal: j }));

    return { jobs, ruleErrors, scanned };
}

/**
 * Options: organizationId; from "YYYY-MM-DD" (Karachi, default = go-live);
 * dryRun; batchSize (200). Returns the report described in the header.
 */
export async function repostMissing({ organizationId, from = null, dryRun = false, batchSize = 200 } = {}) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").lean();
    if (!org?.ledger?.startedAt) throw new Error("The ledger of this organization has not started");
    if (org.ledger.openingPending) throw new Error("Start is not finished for this organization (openingPending). Finish Start first");
    const ledger = { startedAt: org.ledger.startedAt, startDate: org.ledger.startDate };
    const fromDate = from ? localMidnight(from) : null;
    const since = fromDate && fromDate > ledger.startedAt ? fromDate : ledger.startedAt;
    const O = oid(organizationId);

    const existing = await JournalEntry.find({ organizationId: O, date: { $gte: ledger.startedAt } })
        .select("postingKey sourceId lines").lean();
    const linesByKey = new Map(existing.map((e) => [e.postingKey, e.lines]));
    const netBySource = new Map(); // only judged for expenses: edits make several entries per source
    for (const e of existing) {
        const k = String(e.sourceId);
        if (!netBySource.has(k)) netBySource.set(k, []);
        netBySource.get(k).push(...e.lines);
    }

    const { jobs, ruleErrors, scanned } = await collectDrafts({ organizationId, ledger, since, salesBy: "id" });

    // ── Build, then sort into missing / present / drift ────────────────────
    const missing = [];
    const drift = [];
    const docs = [];
    const unlinked = []; // reversals whose original is missing too, or never had an entry
    for (const job of jobs) {
        const { draft, type } = job;
        const sourceKey = String(draft.sourceId);
        const hasEntry = type === "expense" ? netBySource.has(sourceKey) : linesByKey.has(draft.postingKey);
        let entry;
        try {
            entry = await buildEntry(null, organizationId, draft, ledger);
        } catch (err) {
            if (!(err instanceof LedgerRuleError) && err?.name !== "ValidationError" && !String(err?.message).startsWith("JournalEntry:")) throw err;
            ruleErrors.push({ type, sourceId: sourceKey, message: err.message });
            continue;
        }
        if (!hasEntry) {
            missing.push({ type, postingKey: draft.postingKey, sourceId: sourceKey, date: entry.date, memo: draft.memo ?? null });
            docs.push(entry);
            if (draft.reversesKey && !entry.reversalOf) unlinked.push({ entry, reversesKey: draft.reversesKey });
        } else {
            const books = netOf(type === "expense" ? netBySource.get(sourceKey) : linesByKey.get(draft.postingKey));
            const document = netOf(entry.lines);
            if (!sameNet(books, document)) drift.push({ type, postingKey: draft.postingKey, sourceId: sourceKey, books: show(books), document: show(document) });
        }
    }

    const newByKey = new Map(docs.map((d) => [d.postingKey, d]));
    for (const { entry, reversesKey } of unlinked) entry.reversalOf = newByKey.get(reversesKey)?._id;

    // ── Write ──────────────────────────────────────────────────────────────
    const posted = dryRun ? 0 : await insertEntries(docs, batchSize);

    // Day closes last: the sweep measures each against the drawer, which now includes the reposted events.
    const closeBranches = (await DayClose.distinct("branchId", { organizationId: O, date: { $gte: ledger.startDate } }));
    const dayCloses = { missing: [], posted: 0 };
    for (const branchId of closeBranches) {
        const r = await postApprovedCloses(null, organizationId, branchId, { dryRun, catchUp: true });
        dayCloses.missing.push(...r.ids.map(String));
        dayCloses.posted += r.posted;
    }

    const missingByType = {};
    for (const m of missing) missingByType[m.type] = (missingByType[m.type] ?? 0) + 1;
    return {
        startedAt: ledger.startedAt, since, dryRun, scanned,
        missing, missingByType, posted, ruleErrors, drift, dayCloses,
    };
}
