import crypto from "node:crypto";
import mongoose from "mongoose";
import Account, { drawerSystemKey } from "../../Schemas/account.js";
import Branch from "../../Schemas/branch.js";
import Customer from "../../Schemas/customer.js";
import DayClose from "../../Schemas/dayClose.js";
import Item from "../../Schemas/item.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import Organization from "../../Schemas/organization.js";
import Sale from "../../Schemas/sale.js";
import Stock from "../../Schemas/stock.js";
import StockBatch from "../../Schemas/stockBatch.js";
import StockTransfer from "../../Schemas/stockTransfer.js";
import Supplier from "../../Schemas/supplier.js";
import { fillBatchGaps } from "../../db/backfillOpeningBatches.js";
import { localDateString, localMidnight, addDays, todayLocal } from "../../utils/period.js";
import { AppError, round2, runInTransaction } from "../../utils/transaction.js";
import { CASH_WITH_OWNER_KEY } from "../moneyAccountService.js";
import { PRESET_CHART, accountIdFor, ensureChart } from "./chart.js";
import { checkLedger } from "./consistency.js";
import { insertEntry } from "./postingService.js";
import { openingDraft } from "./rules.js";

/**
 * Go-live (plans/general-ledger-phase2.md section 7): the opening proposal
 * and Start.
 *
 * The app PROPOSES the opening balances from the business documents; the
 * owner types what only the owner knows (cash in each drawer, bank and
 * wallet balances, cash kept at home) and confirms. Opening balance equity
 * is the balancing figure, shown as "Owner's capital at start".
 *
 * THE GO-LIVE RACE, and why Start has two phases.
 * A transaction reads a snapshot taken when it begins. A sale that began
 * before Start committed does not see the ledger, so it posts nothing, yet
 * its stock removal can commit after Start read the stock: the opening has
 * the stock the sale took, and no entry takes it out again. With ONE big
 * Start transaction the window is the whole duration of Start (seconds on a
 * big shop), not milliseconds. So:
 *
 *   phase 1   a tiny transaction sets Organization.ledger (startedAt = now,
 *             openingPending = true). From its commit on, every new event
 *             sees the ledger and posts its own entry.
 *   drain     wait a moment (LEDGER_START_DRAIN_MS, default 2000) so that
 *             transactions that began before the commit can finish.
 *   phase 2   ONE transaction, on ONE snapshot: fillBatchGaps, read the real
 *             balances, read what the ledger already holds for them (events
 *             that posted since phase 1), and write the opening entry as
 *             real balance MINUS what is already posted. A straggler that
 *             committed during the drain is in the real balance and not in
 *             the books, so the opening takes it in; an event that posted
 *             itself is in both and cancels out. Then openingPending is
 *             removed.
 *
 * What is left: a transaction that began before phase 1 AND commits after
 * phase 2 read its snapshot (the drain makes that rare; ledger:check shows
 * it and ledger:repost-missing posts such an event).
 * If the process dies between the phases the ledger is on without an
 * opening (openingPending stays true, GET /ledger/status says so); posting
 * Start again finishes it. The day-close sweep waits while it is pending.
 */

export const drainMs = () => {
    const n = Number(process.env.LEDGER_START_DRAIN_MS);
    return Number.isFinite(n) && n >= 0 ? n : 2000;
};

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const toPaisa = (v) => Math.round(round2(v) * 100);
const key = (b) => (b ? String(b) : "head");
const keyToBranch = (k) => (k === "head" ? null : k);
const GAP_EPSILON = 1e-6;

export async function getStatus(organizationId) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").lean();
    const l = org?.ledger;
    if (!l?.startedAt) return { started: false, startedAt: null, startDate: null, openingPending: false };
    return { started: true, startedAt: l.startedAt, startDate: l.startDate ?? localDateString(l.startedAt), openingPending: l.openingPending === true };
}

// ── Real balances (the derived lines) ─────────────────────────────────────

/**
 * The balances the opening is built from, all read in `session`, in whole
 * paisa per branch (Map branchId -> paisa):
 *   inventory   the exact periodReportService.stockSnapshot formula, per
 *               (branch, item): lots cover the stock -> lot value, stock above
 *               the lots -> at the item's cost, lots above stock -> pro rata
 *   transit     sent transfers by sending branch
 *   ar          customers' currentBalance by home branch, net, inactive too
 *   ap          suppliers' currentBalance, net, inactive too (one number)
 * plus facts for the pre-flight list.
 */
export async function readBalances(organizationId, session = null) {
    const org = oid(organizationId);
    const s = session ?? null;
    // Sequential on purpose: operations of one transaction session must not run in parallel.
    const stocks = await Stock.find({ organizationId }).select("branchId itemId quantity").session(s).lean();
    const lots = await StockBatch.aggregate([
        { $match: { organizationId: org, status: "active", remainingQuantity: { $gt: 0 } } },
        { $group: {
            _id: { b: "$branchId", i: "$itemId" },
            units: { $sum: "$remainingQuantity" },
            value: { $sum: { $multiply: ["$remainingQuantity", "$costPrice"] } },
        } },
    ]).session(s);
    const items = await Item.find({ organizationId }).select("name costPrice").session(s).lean();
    const transfers = await StockTransfer.aggregate([
        { $match: { organizationId: org, status: "sent" } },
        { $group: { _id: "$fromBranchId", value: { $sum: "$totalValue" } } },
    ]).session(s);
    const customers = await Customer.aggregate([
        { $match: { organizationId: org } },
        { $group: { _id: "$branchId", sum: { $sum: "$currentBalance" }, negative: { $sum: { $cond: [{ $lt: ["$currentBalance", 0] }, 1, 0] } } } },
    ]).session(s);
    const [suppliers] = await Supplier.aggregate([
        { $match: { organizationId: org } },
        { $group: { _id: null, sum: { $sum: "$currentBalance" }, negative: { $sum: { $cond: [{ $lt: ["$currentBalance", 0] }, 1, 0] } } } },
    ]).session(s);

    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const lotMap = new Map(lots.map((l) => [`${l._id.b}:${l._id.i}`, l]));
    const inventoryRs = new Map(); // branch -> rupees (rounded per row like stockSnapshot)
    const gap = { rows: 0, value: 0, items: new Set() };
    const zeroCost = new Map(); // itemId -> name
    let excessRows = 0;
    for (const st of stocks) {
        const item = itemMap.get(String(st.itemId));
        if (!item) continue;
        const lot = lotMap.get(`${st.branchId}:${st.itemId}`);
        const lotUnits = lot?.units ?? 0;
        const lotValue = lot?.value ?? 0;
        const cost = item.costPrice ?? 0;
        let value;
        if (st.quantity >= lotUnits) value = lotValue + (st.quantity - lotUnits) * cost;
        else value = lotUnits ? (lotValue * st.quantity) / lotUnits : 0;
        inventoryRs.set(key(st.branchId), (inventoryRs.get(key(st.branchId)) ?? 0) + round2(value));
        if (st.quantity - lotUnits > GAP_EPSILON) { gap.rows += 1; gap.value += (st.quantity - lotUnits) * cost; gap.items.add(String(st.itemId)); }
        else if (lotUnits - st.quantity > GAP_EPSILON) excessRows += 1;
        if (st.quantity > 0 && !(cost > 0)) zeroCost.set(String(item._id), item.name);
    }
    const inventory = new Map([...inventoryRs].map(([k, v]) => [k, toPaisa(v)]));
    const transit = new Map(transfers.map((t) => [key(t._id), toPaisa(t.value)]));
    const ar = new Map(customers.map((c) => [key(c._id), toPaisa(c.sum)]));
    return {
        inventory, transit, ar,
        ap: toPaisa(suppliers?.sum ?? 0),
        facts: {
            unbatched: { rows: gap.rows, value: round2(gap.value), items: gap.items.size },
            zeroCostItems: [...zeroCost.values()].sort(),
            excessLotRows: excessRows,
            negativeCustomers: customers.reduce((n, c) => n + c.negative, 0),
            negativeSuppliers: suppliers?.negative ?? 0,
        },
    };
}

/** Short hash of the derived lines: the wizard sends it back to Start. */
function hashOf({ inventory, transit, ar, ap }) {
    const sorted = (m) => [...m].filter(([, v]) => v !== 0).sort(([a], [b]) => a.localeCompare(b));
    const text = JSON.stringify({ inventory: sorted(inventory), transit: sorted(transit), ar: sorted(ar), ap });
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, 20);
}

// ── Typed accounts ────────────────────────────────────────────────────────

/** Active money accounts, the ones the owner types an opening amount for. */
async function typedAccounts(organizationId, session) {
    const [accounts, branches] = [
        await Account.find({ organizationId, isMoney: true }).session(session).lean(),
        await Branch.find({ organizationId }).select("name isActive").session(session).lean(),
    ];
    const names = new Map(branches.map((b) => [String(b._id), b]));
    const rows = accounts.filter((a) => a.isActive !== false).map((a) => ({
        accountId: String(a._id),
        name: a.name,
        moneyKind: a.moneyKind,
        systemKey: a.systemKey ?? null,
        isDrawer: a.systemKey === drawerSystemKey(a.branchId),
        isCashWithOwner: a.systemKey === CASH_WITH_OWNER_KEY,
        branchId: a.branchId ? String(a.branchId) : null,
        branchName: a.branchId ? (names.get(String(a.branchId))?.name ?? null) : null,
        last4: a.last4 ?? null,
    }));
    const inactiveAccounts = accounts.filter((a) => a.isActive === false).slice(0, 10).map((a) => ({
        name: a.name,
        branchName: a.branchId ? (names.get(String(a.branchId))?.name ?? null) : null,
    }));
    return { rows, inactive: accounts.length - rows.length, inactiveAccounts, branches };
}

/** Make sure the chart, every active branch's drawer and Cash with owner exist (idempotent; cheap when they do). */
async function ensureChartIfNeeded(organizationId) {
    const [have, branches] = await Promise.all([
        Account.find({ organizationId, systemKey: { $exists: true } }).select("systemKey").lean(),
        Branch.find({ organizationId, isActive: { $ne: false } }).select("_id").lean(),
    ]);
    const keys = new Set(have.map((a) => a.systemKey));
    const missing = PRESET_CHART.some((p) => !keys.has(p.systemKey)) || branches.some((b) => !keys.has(drawerSystemKey(b._id)));
    if (missing) await ensureChart(organizationId);
}

const SOURCES = {
    inventory: "Stock value at lot cost, the same figure as the stock report (stock without a lot is valued at the item's cost price)",
    transit: "Transfers sent and not yet received, at cost, at the sending branch",
    ar: "Customer balances (udhaar) of the branch's customers, net, inactive customers included",
    ap: "Supplier balances, net, inactive suppliers included (Head office)",
};

/** The latest approved close of each branch (drawer prefill), by branch id. */
async function drawerPrefill(organizationId) {
    const closes = await DayClose.aggregate([
        { $match: { organizationId: oid(organizationId), status: { $nin: ["pending", "rejected"] } } },
        { $sort: { date: -1, closedAt: -1 } },
        { $group: { _id: "$branchId", date: { $first: "$date" }, leftInDrawer: { $first: "$leftInDrawer" } } },
    ]);
    return new Map(closes.map((c) => [String(c._id), c]));
}

// ── Proposal ──────────────────────────────────────────────────────────────

/**
 * GET /ledger/opening-proposal. Writes nothing except the idempotent chart
 * (Cash with owner and the drawers must exist to be listed).
 */
export async function buildProposal(organizationId) {
    const status = await getStatus(organizationId);
    if (status.started && !status.openingPending) {
        throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });
    }
    await ensureChartIfNeeded(organizationId);
    const bal = await readBalances(organizationId);
    const { rows: accounts, inactive, inactiveAccounts, branches } = await typedAccounts(organizationId, null);
    const branchName = new Map(branches.map((b) => [String(b._id), b.name]));
    const nameOf = (k) => (k === "head" ? "Head office" : (branchName.get(k) ?? "Unknown branch"));

    // Drawer prefill: the latest approved close of each branch (status approved, or none for old closes).
    const prefill = await drawerPrefill(organizationId);
    const typed = accounts.map((a) => {
        // A blank is null, never 0: the owner must type every amount (0 if none).
        let amount = null;
        let source = "Type the balance";
        let prefilled = false;
        if (a.isDrawer) {
            const c = prefill.get(a.branchId);
            if (c && c.leftInDrawer != null) { amount = round2(c.leftInDrawer); prefilled = true; source = `Cash left in the drawer at the close of ${c.date}`; }
            else if (c) source = `The close of ${c.date} did not record the cash left in the drawer: type the cash you counted`;
            else source = "No day close yet: type the cash you counted";
        } else if (a.isCashWithOwner) source = "Cash the owner holds outside the shops: type the amount";
        return { ...a, amount, prefilled, required: !prefilled, source };
    }).sort((a, b) => (a.branchName ?? "~").localeCompare(b.branchName ?? "~") || Number(b.isDrawer) - Number(a.isDrawer) || a.name.localeCompare(b.name));

    const lines = [];
    const add = (account, accountName, k, paisa, source) => {
        if (paisa === 0) return;
        lines.push({
            account, accountName, branchId: keyToBranch(k), branchName: nameOf(k),
            side: paisa > 0 ? "debit" : "credit", amount: Math.abs(paisa) / 100, source,
        });
    };
    for (const [k, v] of bal.inventory) add("inventory", "Stock (Inventory)", k, v, SOURCES.inventory);
    for (const [k, v] of bal.transit) add("stock_in_transit", "Stock in transit", k, v, SOURCES.transit);
    for (const [k, v] of bal.ar) add("ar", "Customer dues (Udhaar)", k, v, SOURCES.ar);
    add("ap", "Supplier dues", "head", -bal.ap, SOURCES.ap); // a credit when we owe

    const sum = (m) => [...m.values()].reduce((s, v) => s + v, 0);
    const derivedAssets = sum(bal.inventory) + sum(bal.transit) + sum(bal.ar);
    const typedTotal = typed.reduce((s, t) => s + toPaisa(t.amount ?? 0), 0);
    const capital = (derivedAssets + typedTotal - bal.ap) / 100;

    // Pre-flight.
    const [pending, pendingTotal] = [
        await DayClose.find({ organizationId, status: "pending" }).select("branchId date").sort({ date: 1 }).limit(10).lean(),
        await DayClose.countDocuments({ organizationId, status: "pending" }),
    ];
    const today = todayLocal();
    const salesToday = await Sale.aggregate([
        { $match: { organizationId: oid(organizationId), createdAt: { $gte: localMidnight(today), $lt: localMidnight(addDays(today, 1)) } } },
        { $group: { _id: "$branchId", count: { $sum: 1 } } },
    ]);
    const closedToday = new Set((await DayClose.find({ organizationId, date: today, status: { $ne: "rejected" } }).select("branchId").lean()).map((c) => String(c.branchId)));
    const unclosed = salesToday.filter((r) => !closedToday.has(String(r._id)));

    const blocks = [];
    if (pendingTotal > 0) {
        blocks.push({
            code: "LEDGER_PENDING_CLOSES",
            message: `${pendingTotal} day close(s) are waiting for your OK. Approve or send them back before starting the ledger.`,
            count: pendingTotal,
            closes: pending.map((c) => ({ id: String(c._id), branchId: String(c.branchId), branchName: nameOf(String(c.branchId)), date: c.date })),
        });
    }
    const warnings = [];
    if (unclosed.length) {
        warnings.push({
            code: "BRANCH_NOT_CLOSED_TODAY",
            message: "These branches have sales today but no day close yet. Close them first so the drawer cash is up to date.",
            branches: unclosed.map((r) => ({ branchId: String(r._id), branchName: nameOf(String(r._id)), sales: r.count })),
        });
    }
    if (bal.facts.zeroCostItems.length) {
        warnings.push({
            code: "ZERO_COST_ITEMS",
            message: "These items in stock have a cost price of 0, so they are valued at Rs 0. Set their cost price first.",
            count: bal.facts.zeroCostItems.length, items: bal.facts.zeroCostItems.slice(0, 20),
        });
    }
    if (bal.facts.unbatched.rows) {
        warnings.push({
            code: "UNBATCHED_STOCK",
            message: "Some stock has no stock lot. Start gives it an opening lot at the item's cost price (the value is already in the figures above).",
            rows: bal.facts.unbatched.rows, items: bal.facts.unbatched.items, value: bal.facts.unbatched.value,
        });
    }
    if (bal.facts.excessLotRows) {
        warnings.push({ code: "EXCESS_LOTS", message: "Some items have more lot units than stock. Nothing is changed, but the books and the lots will differ for them.", rows: bal.facts.excessLotRows });
    }
    if (bal.facts.negativeCustomers || bal.facts.negativeSuppliers) {
        warnings.push({
            code: "NEGATIVE_BALANCES",
            message: "Some customers or suppliers have a balance on the other side (advance or overpayment). It is included, net.",
            customers: bal.facts.negativeCustomers, suppliers: bal.facts.negativeSuppliers,
        });
    }
    if (inactive) warnings.push({ code: "INACTIVE_MONEY_ACCOUNTS", message: "Turned-off money accounts get no opening amount.", count: inactive, accounts: inactiveAccounts });

    return {
        started: status.started,
        openingPending: status.openingPending,
        asOf: new Date(),
        lines,
        typedAccounts: typed,
        ownerCapital: {
            amount: capital,
            note: "Computed: stock + transit + customer dues + the typed cash and accounts - supplier dues. Typed amounts shown here are the prefilled ones; an account with no prefill has amount null until the owner types it.",
            derivedAssets: derivedAssets / 100,
            supplierDues: bal.ap / 100,
        },
        proposalHash: hashOf(bal),
        preflight: { canStart: blocks.length === 0, blocks, warnings },
    };
}

// ── Start ─────────────────────────────────────────────────────────────────

/** Validate the typed amounts: existing, active money accounts, each once, >= 0, whole paisa. */
async function resolveAmounts(organizationId, amounts, session = null) {
    const bad = (message) => new AppError(400, message, { code: "BUSINESS_RULE", field: "amounts" });
    const seen = new Set();
    const out = [];
    for (const a of amounts ?? []) {
        const id = String(a.accountId);
        if (seen.has(id)) throw bad("An account appears twice in the amounts");
        seen.add(id);
        const amount = Number(a.amount);
        if (!Number.isFinite(amount) || amount < 0) throw bad("Opening amounts cannot be negative");
        if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) throw bad("Amounts can have at most 2 decimals");
        out.push({ accountId: id, amount: round2(amount) });
    }
    if (out.length) {
        const found = await Account.find({ _id: { $in: out.map((o) => o.accountId) }, organizationId, isMoney: true })
            .select("branchId isActive").session(session).lean();
        const map = new Map(found.map((f) => [String(f._id), f]));
        for (const o of out) {
            const acc = map.get(o.accountId);
            if (!acc) throw bad("Money account not found");
            if (acc.isActive === false) throw bad("This money account is turned off");
            o.branchId = acc.branchId ?? null;
        }
    }
    return out;
}

/**
 * Every active money account the proposal left blank (not prefilled from a
 * day close) needs a typed amount, 0 included. A blank must never become 0
 * silently. Throws 400 BUSINESS_RULE (field amounts) listing what is missing.
 */
async function assertRequiredAmounts(organizationId, typed) {
    const { rows } = await typedAccounts(organizationId, null);
    const prefill = await drawerPrefill(organizationId);
    const given = new Set(typed.map((t) => t.accountId));
    const missing = rows.filter((a) => {
        if (given.has(a.accountId)) return false;
        const c = a.isDrawer ? prefill.get(a.branchId) : null;
        return !(c && c.leftInDrawer != null); // a prefilled drawer is not required
    });
    if (!missing.length) return;
    const label = (a) => (a.branchName ? `${a.name} (${a.branchName})` : a.name);
    throw new AppError(400, `Type an amount for every account (0 if there is none). Missing: ${missing.map(label).join(", ")}`, {
        code: "BUSINESS_RULE", field: "amounts",
        details: { missing: missing.map((a) => ({ accountId: a.accountId, name: a.name, branchId: a.branchId, branchName: a.branchName })) },
    });
}

/** Net posted so far (Dr - Cr, paisa) per account key and partition, from entries dated >= startedAt. */
async function postedSoFar(session, organizationId, startedAt) {
    const keys = ["inventory", "stock_in_transit", "ar", "ap"];
    const ids = new Map();
    for (const k of keys) ids.set(String(await accountIdFor(session, organizationId, k)), k);
    const rows = await JournalEntry.aggregate([
        { $match: { organizationId: oid(organizationId), date: { $gte: startedAt } } },
        { $unwind: "$lines" },
        { $match: { "lines.accountId": { $in: [...ids.keys()].map(oid) } } },
        { $group: {
            _id: { a: "$lines.accountId", b: "$lines.branchId" },
            dr: { $sum: { $round: [{ $multiply: ["$lines.debit", 100] }, 0] } },
            cr: { $sum: { $round: [{ $multiply: ["$lines.credit", 100] }, 0] } },
        } },
    ]).session(session);
    const out = { inventory: new Map(), stock_in_transit: new Map(), ar: new Map(), ap: 0 };
    for (const r of rows) {
        const k = ids.get(String(r._id.a));
        const net = r.dr - r.cr;
        if (k === "ap") out.ap += net;
        else out[k].set(key(r._id.b), (out[k].get(key(r._id.b)) ?? 0) + net);
    }
    return out;
}

/** Phase 2: ONE transaction on ONE snapshot. See the header. */
async function writeOpening({ organizationId, userId, typed, now }) {
    return runInTransaction(async (session) => {
        const org = await Organization.findOne({ _id: organizationId }).select("ledger").session(session).lean();
        if (!org?.ledger?.startedAt || !org.ledger.openingPending) {
            throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });
        }
        const startedAt = org.ledger.startedAt;
        // The lots first: the gap becomes real lots at the item's cost, which is
        // exactly how stockSnapshot values it, so the figures do not move.
        const fill = await fillBatchGaps({ organizationId, session, userId, now });

        const real = await readBalances(organizationId, session);
        const posted = await postedSoFar(session, organizationId, startedAt);
        const minus = (realMap, postedMap) => {
            const out = [];
            for (const k of new Set([...realMap.keys(), ...postedMap.keys()])) out.push([k, (realMap.get(k) ?? 0) - (postedMap.get(k) ?? 0)]);
            return out;
        };
        const debitBalances = [
            ...minus(real.inventory, posted.inventory).map(([k, v]) => ({ account: "inventory", branchId: keyToBranch(k), amount: v / 100 })),
            ...minus(real.transit, posted.stock_in_transit).map(([k, v]) => ({ account: "stock_in_transit", branchId: keyToBranch(k), amount: v / 100 })),
            ...minus(real.ar, posted.ar).map(([k, v]) => ({ account: "ar", branchId: keyToBranch(k), amount: v / 100 })),
            ...typed.map((t) => ({ account: { moneyAccountId: t.accountId }, branchId: t.branchId, amount: t.amount })),
        ];
        // AP is credit-positive: real minus what the books already show as owed.
        const apBalance = (real.ap + posted.ap) / 100; // posted.ap is Dr - Cr (negative when owed)

        const { draft, capital } = openingDraft({ organizationId, startedAt, userId, debitBalances, apBalance });
        let openingEntryId = null;
        if (draft) {
            const entry = await insertEntry(session, organizationId, draft, { startedAt });
            openingEntryId = entry._id;
        }
        const res = await Organization.updateOne(
            { _id: organizationId, "ledger.openingPending": true },
            { $unset: { "ledger.openingPending": "" }, ...(openingEntryId ? { $set: { "ledger.openingEntryId": openingEntryId } } : {}) },
            { session },
        );
        if (res.matchedCount === 0) throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });
        return {
            startedAt, startDate: org.ledger.startDate ?? localDateString(startedAt), openingEntryId, capital,
            openingLots: { created: fill.totals.batches, value: fill.totals.value },
        };
    });
}

/** The result of a Start that finished earlier (a replay with the same key). */
async function finishedResult(organizationId, ledger) {
    let capital = 0;
    if (ledger.openingEntryId) {
        const entry = await JournalEntry.findById(ledger.openingEntryId).lean();
        const obe = await accountIdFor(null, organizationId, "opening_balance_equity");
        for (const l of entry?.lines ?? []) if (String(l.accountId) === String(obe)) capital += round2(l.credit - l.debit);
    }
    return { startedAt: ledger.startedAt, startDate: ledger.startDate, openingEntryId: ledger.openingEntryId ?? null, capital: round2(capital) };
}

/**
 * POST /ledger/start. Returns { replayed, ...result, consistency }.
 *   amounts          [{ accountId, amount }] typed opening amounts, >= 0
 *   proposalHash     from GET /ledger/opening-proposal
 *   idempotencyKey   required; a repeat of a finished Start returns its result
 *   drain            ms to wait between the phases (tests pass 0)
 *   beforeOpening    test hook, called after the wait and before phase 2
 */
export async function startForOwner({
    organizationId, userId, amounts, proposalHash, idempotencyKey, now = new Date(), drain = drainMs(), beforeOpening = null,
}) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").lean();
    if (!org) throw new AppError(404, "Organization not found");
    const existing = org.ledger?.startedAt ? org.ledger : null;

    if (existing && !existing.openingPending) {
        if (existing.startKey && existing.startKey === idempotencyKey) {
            return { replayed: true, ...(await finishedResult(organizationId, existing)) };
        }
        throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });
    }

    const typed = await resolveAmounts(organizationId, amounts);
    await assertRequiredAmounts(organizationId, typed);
    let resumed = false;
    if (existing) {
        resumed = true; // phase 1 is done, finish phase 2
    } else {
        await ensureChartIfNeeded(organizationId);
        const pending = await DayClose.countDocuments({ organizationId, status: "pending" });
        if (pending > 0) {
            throw new AppError(409, `${pending} day close(s) are waiting for your OK. Approve or send them back before starting the ledger.`,
                { code: "LEDGER_PENDING_CLOSES", details: { pending } });
        }
        const fresh = await readBalances(organizationId);
        if (!proposalHash || hashOf(fresh) !== proposalHash) {
            const proposal = await buildProposal(organizationId);
            throw new AppError(409, "The figures changed since you reviewed them. Please review the new figures.",
                { code: "PROPOSAL_CHANGED", details: { proposal } });
        }
        // Phase 1: the marker. Compare-and-set: a second Start matches nothing.
        const ledger = { startedAt: now, startDate: localDateString(now), startedBy: userId, openingPending: true, startKey: idempotencyKey };
        const res = await Organization.updateOne(
            { _id: organizationId, "ledger.startedAt": { $exists: false } },
            { $set: { ledger } },
        );
        if (res.matchedCount === 0) throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });
    }

    if (drain > 0) await new Promise((resolve) => { setTimeout(resolve, drain); });
    if (beforeOpening) await beforeOpening();

    const result = await writeOpening({ organizationId, userId, typed, now: new Date() });
    const consistency = await checkLedger({ organizationId, only: ["ar", "ap", "inventory"] });
    return { replayed: false, resumed, ...result, consistency };
}
