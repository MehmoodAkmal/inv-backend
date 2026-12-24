import mongoose from "mongoose";
import Branch from "../Schemas/branch.js";
import Organization from "../Schemas/organization.js";
import Stock from "../Schemas/stock.js";
import StockTransfer from "../Schemas/stockTransfer.js";
import DayClose from "../Schemas/dayClose.js";
import Customer from "../Schemas/customer.js";
import Account from "../Schemas/account.js";
import { AppError } from "../utils/transaction.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { ledgerDrawerBalance } from "./ledger/dayCloseHooks.js";
import { sumLines } from "./ledger/reports.js";

/**
 * Branch rules (QA Phase 1 fixes, step A5; plans/qa-phase1-fixes.md).
 *   - a branch can be closed only when it holds nothing (checkCanClose)
 *   - branch names are unique per organization (assertUniqueBranchName)
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const QTY_EPSILON = 0.0005; // quantities are stored to 3 decimals
const paisa = (rupees) => Math.round((Number(rupees) || 0) * 100);
const rupees = (p) => (p === 0 ? 0 : p / 100);

/**
 * Every branch id of the organization, closed branches included. For "all
 * branches" lists: most indexes have the branch before the date, so a query
 * must name the branches to get its order from the index. Not cached: a new
 * branch's sales must never be missing.
 */
export const allBranchIds = (organizationId, session = null) =>
    Branch.find({ organizationId }).distinct("_id").session(session);

/** One whitespace-collapsed, trimmed copy of a branch name. */
export const cleanBranchName = (name) => String(name ?? "").trim().replace(/\s+/g, " ");

/**
 * Refuses a name another branch of the organization already uses: trimmed,
 * spaces collapsed, case-insensitive, closed branches included. The caller
 * runs it inside the create/update transaction (pass `session`).
 * 409 DUPLICATE on `name`, with `reason` "exists" or "exists_inactive".
 */
export async function assertUniqueBranchName(organizationId, name, { excludeId = null, activeOnly = false, session = null } = {}) {
    const clean = cleanBranchName(name);
    const pattern = `^\\s*${clean.split(" ").map(escapeRegex).join("\\s+")}\\s*$`;
    const filter = { organizationId, name: { $regex: pattern, $options: "i" } };
    if (activeOnly) filter.isActive = true;
    if (excludeId) filter._id = { $ne: excludeId };
    // Active branches first, so the message names the right case.
    const found = await Branch.find(filter).select("name isActive").sort({ isActive: -1 }).limit(1).session(session).lean();
    const hit = found[0];
    if (!hit) return;
    const closed = hit.isActive === false;
    throw new AppError(
        409,
        closed
            ? `A closed branch named "${hit.name}" already exists. Reopen it, or choose another name.`
            : `A branch named "${hit.name}" already exists. Choose another name.`,
        { code: "DUPLICATE", field: "name", details: { reason: closed ? "exists_inactive" : "exists" } },
    );
}

/**
 * What stops branch B from being closed, and what only deserves a warning.
 * Returns { canClose, blockers: [{ code, count?, amount?, text }], warnings: [...] }.
 *
 * Blockers (all must be clear):
 *   LAST_BRANCH         it is the only active branch
 *   STOCK               any Stock row above 0 (count = items, quantity = total)
 *   TRANSFERS_IN_TRANSIT a transfer with status "sent" to or from it
 *   CASH_IN_DRAWER      the cash drawer is not 0: the ledger balance when the
 *                       ledger has started, else the last non-rejected day
 *                       close's leftInDrawer
 *   MONEY_ACCOUNTS      active non-drawer money accounts of the branch with a
 *                       balance (only knowable once the ledger has started)
 *   PENDING_DAY_CLOSE   a day close waiting for the owner's approval
 * Warning: CUSTOMER_DUES (customers of the branch who owe money).
 */
export async function checkCanClose({ organizationId, branchId }) {
    if (!mongoose.isValidObjectId(branchId)) throw new AppError(404, "Branch not found");
    const branch = await Branch.findOne({ _id: branchId, organizationId }).select("name isActive").lean();
    if (!branch) throw new AppError(404, "Branch not found");
    const blockers = [];
    const warnings = [];

    const [activeCount, stockRows, transitCount, pendingCount, org, dues] = await Promise.all([
        Branch.countDocuments({ organizationId, isActive: true }),
        Stock.aggregate([
            { $match: { organizationId: oid(String(organizationId)), branchId: oid(String(branchId)), quantity: { $gt: QTY_EPSILON } } },
            { $group: { _id: null, items: { $sum: 1 }, quantity: { $sum: "$quantity" } } },
        ]),
        StockTransfer.countDocuments({ organizationId, status: "sent", $or: [{ fromBranchId: branchId }, { toBranchId: branchId }] }),
        DayClose.countDocuments({ organizationId, branchId, status: "pending" }),
        Organization.findById(organizationId).select("ledger").lean(),
        Customer.aggregate([
            { $match: { organizationId: oid(String(organizationId)), branchId: oid(String(branchId)), currentBalance: { $gt: 0 } } },
            { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$currentBalance" } } },
        ]),
    ]);

    if (branch.isActive !== false && activeCount <= 1) {
        blockers.push({ code: "LAST_BRANCH", text: "This is your only active branch, so it cannot be closed." });
    }

    const stock = stockRows[0];
    if (stock?.items > 0) {
        const quantity = Math.round(stock.quantity * 1000) / 1000;
        blockers.push({
            code: "STOCK", count: stock.items, quantity,
            text: `${stock.items} product${stock.items === 1 ? "" : "s"} still in stock here. Move it to another branch or correct it to 0 first.`,
        });
    }

    if (transitCount > 0) {
        blockers.push({
            code: "TRANSFERS_IN_TRANSIT", count: transitCount,
            text: `${transitCount} transfer${transitCount === 1 ? " is" : "s are"} still on the way to or from this branch. Receive or cancel ${transitCount === 1 ? "it" : "them"} first.`,
        });
    }

    if (pendingCount > 0) {
        blockers.push({
            code: "PENDING_DAY_CLOSE", count: pendingCount,
            text: `${pendingCount} day close${pendingCount === 1 ? " is" : "s are"} waiting for the owner's approval. Approve or reject ${pendingCount === 1 ? "it" : "them"} first.`,
        });
    }

    const ledger = org?.ledger;
    let drawerPaisa = 0;
    if (ledger?.startedAt && !ledger.openingPending) {
        drawerPaisa = paisa(await ledgerDrawerBalance(null, organizationId, branchId, { from: ledger.startedAt, asOf: new Date() }));
    } else {
        const last = await DayClose.findOne({ organizationId, branchId, status: { $ne: "rejected" } })
            .sort({ date: -1, closedAt: -1 }).select("leftInDrawer countedCash").lean();
        drawerPaisa = paisa(last ? (last.leftInDrawer ?? last.countedCash ?? 0) : 0);
    }
    if (drawerPaisa !== 0) {
        blockers.push({
            code: "CASH_IN_DRAWER", amount: rupees(drawerPaisa),
            text: `The cash drawer is not empty (Rs ${rupees(drawerPaisa)}). Hand the cash over in Close the day, or move it to another account, first.`,
        });
    }

    if (ledger?.startedAt && !ledger.openingPending) {
        const accounts = await Account.find({
            organizationId, isMoney: true, isActive: { $ne: false }, branchId,
            systemKey: { $not: /^drawer:/ },
        }).select("name").lean();
        if (accounts.length) {
            const rows = await sumLines({
                organizationId, accountIds: accounts.map((a) => String(a._id)), buckets: [{ key: "all" }],
            });
            const net = new Map();
            for (const r of rows) net.set(r.accountId, (net.get(r.accountId) ?? 0) + r.allDr - r.allCr);
            const open = accounts.filter((a) => (net.get(String(a._id)) ?? 0) !== 0);
            if (open.length) {
                const total = open.reduce((s, a) => s + (net.get(String(a._id)) ?? 0), 0);
                blockers.push({
                    code: "MONEY_ACCOUNTS", count: open.length, amount: rupees(total),
                    accounts: open.map((a) => ({ id: a._id, name: a.name, amount: rupees(net.get(String(a._id))) })),
                    text: `${open.length} money account${open.length === 1 ? "" : "s"} of this branch still hold money (${open.map((a) => a.name).join(", ")}). Move it out first.`,
                });
            }
        }
    }

    const owing = dues[0];
    if (owing?.count > 0) {
        warnings.push({
            code: "CUSTOMER_DUES", count: owing.count, amount: Math.round(owing.amount * 100) / 100,
            text: `${owing.count} customer${owing.count === 1 ? "" : "s"} of this branch still owe Rs ${Math.round(owing.amount * 100) / 100}. They stay on the books and can still pay.`,
        });
    }

    return { canClose: blockers.length === 0, blockers, warnings };
}
