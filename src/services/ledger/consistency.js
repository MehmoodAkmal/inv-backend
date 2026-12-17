import mongoose from "mongoose";
import Account from "../../Schemas/account.js";
import Customer from "../../Schemas/customer.js";
import DayClose from "../../Schemas/dayClose.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import Organization from "../../Schemas/organization.js";
import StockBatch from "../../Schemas/stockBatch.js";
import StockTransfer from "../../Schemas/stockTransfer.js";
import Supplier from "../../Schemas/supplier.js";
import { ledgerDrawerBalance } from "./dayCloseHooks.js";

/**
 * The books against the business documents (plan section 11, `ledger:check`).
 * A library: the `ledger:check` script, the Start response and the Phase 3
 * Checks page all call checkLedger(). Reads only.
 *
 * Checks (key, severity):
 *   balanced   error  every entry balances, in total and in every branch
 *                     partition; total debits = total credits
 *   hoAccount  error  the Head office account nets to 0 business-wide
 *   ar         error  Customer dues per branch = the customers' balances
 *   ap         error  Supplier dues = the suppliers' balances
 *   inventory  error  Stock per branch within toleranceRs (default Rs 1) of
 *                     the stock lots' value; none at Head office
 *   transit    error  Stock in transit = the transfers still sent
 *   drawer     warn   each branch's drawer as of its last posted close =
 *                     what was left in it (late items make this differ; it
 *                     is information, not a failure of the books)
 * `ok` is true when every "error" check passes.
 *
 * Money is compared in whole paisa.
 */

export const CHECK_KEYS = Object.freeze(["balanced", "hoAccount", "ar", "ap", "inventory", "transit", "drawer"]);

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const paisa = (v) => Math.round((Number(v) || 0) * 100);
const rs = (p) => p / 100;
const headKey = (b) => (b ? String(b) : "head");

const check = (key, label, severity, problems, extra = {}) => ({
    key, label, severity, ok: problems.length === 0, problems, ...extra,
});

/** Net debit per (account, branch partition) over the whole journal, in paisa. */
async function accountNets(organizationId, session) {
    const rows = await JournalEntry.aggregate([
        { $match: { organizationId: oid(organizationId) } },
        { $unwind: "$lines" },
        { $group: {
            _id: { a: "$lines.accountId", b: "$lines.branchId" },
            dr: { $sum: { $round: [{ $multiply: ["$lines.debit", 100] }, 0] } },
            cr: { $sum: { $round: [{ $multiply: ["$lines.credit", 100] }, 0] } },
        } },
    ]).allowDiskUse(true).session(session ?? null);
    return rows.map((r) => ({ accountId: String(r._id.a), branch: headKey(r._id.b), dr: r.dr, cr: r.cr, net: r.dr - r.cr }));
}

export async function checkLedger({ organizationId, session = null, toleranceRs = 1, only = null } = {}) {
    const org = await Organization.findOne({ _id: organizationId }).select("ledger").session(session).lean();
    if (!org?.ledger?.startedAt) return { ok: true, started: false, checks: [] };
    const wanted = new Set(only ?? CHECK_KEYS);

    const accounts = await Account.find({ organizationId }).select("systemKey name branchId").session(session).lean();
    const keyOf = new Map(accounts.map((a) => [String(a._id), a.systemKey ?? a.name]));
    const nets = await accountNets(organizationId, session);
    const net = (systemKey, branch = null) => nets
        .filter((n) => keyOf.get(n.accountId) === systemKey && (branch === undefined || n.branch === headKey(branch)))
        .reduce((s, n) => s + n.net, 0);
    const total = (systemKey) => nets.filter((n) => keyOf.get(n.accountId) === systemKey).reduce((s, n) => s + n.net, 0);
    const checks = [];

    if (wanted.has("balanced")) {
        const problems = [];
        const bad = await JournalEntry.aggregate([
            { $match: { organizationId: oid(organizationId) } },
            { $unwind: "$lines" },
            { $group: {
                _id: { e: "$_id", b: "$lines.branchId" },
                net: { $sum: { $subtract: [
                    { $round: [{ $multiply: ["$lines.debit", 100] }, 0] },
                    { $round: [{ $multiply: ["$lines.credit", 100] }, 0] },
                ] } },
            } },
            { $match: { net: { $ne: 0 } } },
            { $limit: 20 },
        ]).allowDiskUse(true).session(session ?? null);
        for (const r of bad) problems.push(`entry ${r._id.e} is out of balance by Rs ${rs(r.net)} in ${r._id.b ? `branch ${r._id.b}` : "Head office"}`);
        const dr = nets.reduce((s, n) => s + n.dr, 0);
        const cr = nets.reduce((s, n) => s + n.cr, 0);
        if (dr !== cr) problems.push(`total debits Rs ${rs(dr)} differ from total credits Rs ${rs(cr)}`);
        checks.push(check("balanced", "Every entry balances (total and per branch)", "error", problems, { debit: rs(dr), credit: rs(cr) }));
    }

    if (wanted.has("hoAccount")) {
        const n = total("ho_account");
        checks.push(check("hoAccount", "Head office account nets to 0", "error", n === 0 ? [] : [`Head office account is Rs ${rs(n)}, it should be 0`], { balance: rs(n) }));
    }

    if (wanted.has("ar")) {
        const rows = await Customer.aggregate([
            { $match: { organizationId: oid(organizationId) } },
            { $group: { _id: "$branchId", sum: { $sum: "$currentBalance" } } },
        ]).session(session ?? null);
        const customers = new Map(rows.map((r) => [headKey(r._id), paisa(r.sum)]));
        const branches = new Set([...customers.keys(), ...nets.filter((n) => keyOf.get(n.accountId) === "ar").map((n) => n.branch)]);
        const problems = [];
        for (const b of branches) {
            const books = net("ar", b === "head" ? null : b);
            if (books !== (customers.get(b) ?? 0)) problems.push(`Customer dues of ${b}: books Rs ${rs(books)}, customers Rs ${rs(customers.get(b) ?? 0)}`);
        }
        checks.push(check("ar", "Customer dues = customers' balances", "error", problems, { books: rs(total("ar")), documents: rs([...customers.values()].reduce((s, v) => s + v, 0)) }));
    }

    if (wanted.has("ap")) {
        const [row] = await Supplier.aggregate([
            { $match: { organizationId: oid(organizationId) } },
            { $group: { _id: null, sum: { $sum: "$currentBalance" } } },
        ]).session(session ?? null);
        const documents = paisa(row?.sum ?? 0);
        const books = -total("ap");
        checks.push(check("ap", "Supplier dues = suppliers' balances", "error",
            books === documents ? [] : [`Supplier dues: books Rs ${rs(books)}, suppliers Rs ${rs(documents)}`], { books: rs(books), documents: rs(documents) }));
    }

    if (wanted.has("inventory")) {
        const rows = await StockBatch.aggregate([
            { $match: { organizationId: oid(organizationId), remainingQuantity: { $gt: 0 } } },
            { $group: { _id: "$branchId", value: { $sum: { $multiply: ["$remainingQuantity", "$costPrice"] } } } },
        ]).session(session ?? null);
        const lots = new Map(rows.map((r) => [headKey(r._id), paisa(r.value)]));
        const branches = new Set([...lots.keys(), ...nets.filter((n) => keyOf.get(n.accountId) === "inventory").map((n) => n.branch)]);
        const tolerance = Math.round(toleranceRs * 100);
        const problems = [];
        const perBranch = [];
        for (const b of branches) {
            const books = net("inventory", b === "head" ? null : b);
            const real = lots.get(b) ?? 0;
            perBranch.push({ branchId: b === "head" ? null : b, books: rs(books), lots: rs(real) });
            if (Math.abs(books - real) > tolerance) problems.push(`Stock of ${b}: books Rs ${rs(books)}, stock lots Rs ${rs(real)}`);
        }
        checks.push(check("inventory", `Stock = stock lots' value (Rs ${toleranceRs} per branch)`, "error", problems, { branches: perBranch }));
    }

    if (wanted.has("transit")) {
        const [row] = await StockTransfer.aggregate([
            { $match: { organizationId: oid(organizationId), status: "sent" } },
            { $group: { _id: null, sum: { $sum: "$totalValue" } } },
        ]).session(session ?? null);
        const documents = paisa(row?.sum ?? 0);
        const books = total("stock_in_transit");
        checks.push(check("transit", "Stock in transit = transfers still sent", "error",
            books === documents ? [] : [`Stock in transit: books Rs ${rs(books)}, transfers Rs ${rs(documents)}`], { books: rs(books), documents: rs(documents) }));
    }

    if (wanted.has("drawer")) {
        const posted = await JournalEntry.find({ organizationId, sourceType: "day_close", reversalOf: { $exists: false } })
            .select("sourceId").session(session).lean();
        const closes = posted.length
            ? await DayClose.find({ _id: { $in: posted.map((p) => p.sourceId) }, organizationId }).select("branchId closedAt leftInDrawer countedCash").session(session).lean()
            : [];
        const latest = new Map();
        for (const c of closes) {
            const k = String(c.branchId);
            if (!latest.has(k) || new Date(c.closedAt) > new Date(latest.get(k).closedAt)) latest.set(k, c);
        }
        const problems = [];
        for (const [branchId, c] of latest) {
            const expected = paisa(c.leftInDrawer ?? c.countedCash);
            const books = paisa(await ledgerDrawerBalance(session, organizationId, branchId, { from: org.ledger.startedAt, asOf: new Date(c.closedAt) }));
            if (books !== expected) problems.push(`Cash drawer of ${branchId} at its last close: books Rs ${rs(books)}, left in the drawer Rs ${rs(expected)}`);
        }
        checks.push(check("drawer", "Cash drawer at the last close = cash left in it", "warn", problems, { branchesChecked: latest.size }));
    }

    return {
        ok: checks.every((c) => c.severity !== "error" || c.ok),
        started: true,
        startedAt: org.ledger.startedAt,
        checks,
    };
}
