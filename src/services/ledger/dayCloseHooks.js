import mongoose from "mongoose";
import DayClose from "../../Schemas/dayClose.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import { drawerSystemKey } from "../../Schemas/account.js";
import { round2 } from "../../utils/transaction.js";
import { moneyBranchOf } from "../moneyAccountService.js";
import { accountIdFor } from "./chart.js";
import { getLedger, ledgerEnabled, post } from "./postingService.js";
import { dayCloseDraft } from "./rules.js";

/**
 * Ledger side of day close (#16, plan section 8).
 *
 * A close is posted when it is APPROVED: at once for the owner's own close,
 * at `decide(approve)` for a manager's or cashier's. Pending and rejected
 * closes post nothing. A close whose closedAt is before go-live is never
 * posted. The true-up of a close assumes every earlier close of the branch
 * is already posted, so posting always goes through postApprovedCloses,
 * which walks the branch's closes in closedAt order.
 */

const oid = (v) => new mongoose.Types.ObjectId(String(v));

/**
 * Ledger balance (debit - credit) of branch B's cash drawer over entries
 * dated in [from, asOf] (both inclusive). One aggregate served by the
 * { organizationId, "lines.accountId", date, _id } index.
 */
export async function ledgerDrawerBalance(session, organizationId, branchId, { from, asOf, maxTimeMS = null }) {
    const drawerId = await accountIdFor(session, organizationId, drawerSystemKey(branchId));
    const [row] = await JournalEntry.aggregate([
        { $match: { organizationId: oid(organizationId), "lines.accountId": drawerId, date: { $gte: from, $lte: asOf } } },
        { $unwind: "$lines" },
        { $match: { "lines.accountId": drawerId } },
        { $group: { _id: null, debit: { $sum: "$lines.debit" }, credit: { $sum: "$lines.credit" } } },
    ]).option(maxTimeMS ? { maxTimeMS } : {}).session(session ?? null);
    return round2((row?.debit ?? 0) - (row?.credit ?? 0));
}

const stateOf = (close) => close.status ?? "approved"; // closes from before Step C have no status

/**
 * Post, in closedAt order, every approved close of the branch that has no
 * entry yet. Stops at the first PENDING close (the later ones wait for the
 * owner's decision, so the true-ups stay in sequence); a rejected close is
 * skipped (its re-close gets a newer closedAt).
 *
 *   options.dryRun   only list what would post
 *   options.catchUp  also consider unposted closes older than the newest
 *                    posted one (the repost script). By default those are
 *                    left alone: a close that had nothing to post (counted =
 *                    ledger and nothing handed over) never gets an entry, and
 *                    would otherwise be recalculated on every sweep.
 *
 * Does nothing when the ledger is off, not started, or between the two
 * phases of Start (no opening entry yet, so the drawer balance is wrong).
 * Returns { posted: n, ids: [closeId], waitingFor: closeId|null, reason? }.
 */
export async function postApprovedCloses(session, organizationId, branchId, options = {}) {
    const { dryRun = false, catchUp = false } = options;
    if (!ledgerEnabled()) return { posted: 0, ids: [], waitingFor: null, reason: "off" };
    const ledger = options.ledger ?? await getLedger(session, organizationId);
    if (!ledger) return { posted: 0, ids: [], waitingFor: null, reason: "not_started" };
    if (ledger.openingPending) return { posted: 0, ids: [], waitingFor: null, reason: "opening_pending" };

    const closes = (await DayClose.find({ organizationId, branchId, date: { $gte: ledger.startDate } }).session(session ?? null).lean())
        .filter((c) => new Date(c.closedAt) >= ledger.startedAt)
        .sort((a, b) => new Date(a.closedAt) - new Date(b.closedAt) || String(a._id).localeCompare(String(b._id)));
    if (closes.length === 0) return { posted: 0, ids: [], waitingFor: null };

    const keys = new Set((await JournalEntry.find({
        organizationId, postingKey: { $in: closes.map((c) => `dclose:${c._id}`) },
    }).select("postingKey").session(session ?? null).lean()).map((e) => e.postingKey));

    // Walk in order: collect the unposted approved ones until a pending close.
    const todo = [];
    let latestPostedAt = null;
    let waitingFor = null;
    for (const c of closes) {
        const state = stateOf(c);
        if (state === "rejected") continue;
        if (state === "pending") { waitingFor = c._id; break; }
        if (keys.has(`dclose:${c._id}`)) { latestPostedAt = c.closedAt; continue; }
        todo.push(c);
    }
    const queue = catchUp || !latestPostedAt ? todo : todo.filter((c) => new Date(c.closedAt) > new Date(latestPostedAt));

    const ids = [];
    for (const close of queue) {
        if (dryRun) { ids.push(close._id); continue; }
        const result = await post(session, organizationId, async ({ ledger: l }) => {
            const drawerBalance = await ledgerDrawerBalance(session, organizationId, close.branchId, {
                from: l.startedAt, asOf: new Date(close.closedAt),
            });
            const handedTo = close.handedToAccountId
                ? {
                    moneyAccountId: close.handedToAccountId,
                    branchId: await moneyBranchOf({ organizationId, branchId: null, accountId: close.handedToAccountId, session }),
                }
                : null;
            return dayCloseDraft({ close, drawerBalance, handedTo });
        }, { ledger });
        if (result.posted) ids.push(close._id);
    }
    return { posted: dryRun ? 0 : ids.length, ids, waitingFor };
}
