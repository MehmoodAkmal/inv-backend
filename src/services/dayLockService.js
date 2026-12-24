import DayClose from "../Schemas/dayClose.js";
import DayCloseChange from "../Schemas/dayCloseChange.js";
import Branch from "../Schemas/branch.js";
import { AppError } from "../utils/transaction.js";
import { fmtDay, localDateString } from "../utils/period.js";

/**
 * Lock closed days.
 *
 * A day of a branch is CLOSED when it has a DayClose that is pending, approved
 * or has no status (old closes count as approved). A rejected (sent back)
 * close does not close the day.
 *
 * Modes:
 *   "now"       a record made now in a closed TODAY (e.g. an expense dated
 *               today after today's close): never blocked; the caller flags
 *               the record (afterDayClose) and logs a DayCloseChange row.
 *   "backdate"  a record dated in a past closed day, and
 *   "edit"      an edit/delete whose old or new day is closed:
 *               manager / cashier → 409 DAY_CLOSED (canOverride false);
 *               owner (admin) without a reason → 409 DAY_CLOSED (canOverride true);
 *               owner with a reason → allowed (override), the caller logs it.
 *
 * Kept apart from dayCloseService so record services can import it without
 * an import cycle. Every read takes the caller's transaction session.
 */

export const DAY_CLOSED = "DAY_CLOSED";

/** The Karachi (business) day "YYYY-MM-DD" of a Date. */
export const dayOf = (date) => localDateString(date);

/** "<D Mon YYYY> is already closed for this branch. Only the owner can change it." */
export const dayClosedMessage = (date) =>
    `${fmtDay(date)} is already closed for this branch. Only the owner can change it.`;

/** null when `date` of `branchId` is open, else { date, status, closeId, closedAt }. */
export async function closedDay({ organizationId, branchId, date, session = null }) {
    const close = await DayClose.findOne({ organizationId, branchId, date, status: { $ne: "rejected" } })
        .select("date status closedAt")
        .session(session)
        .lean();
    if (!close) return null;
    return { date: close.date, status: close.status ?? "approved", closeId: String(close._id), closedAt: close.closedAt };
}

/**
 * The 409 for a closed day. `field` "date" only when the request's own date
 * is the closed day (then errors.date carries the message too).
 */
export function dayClosedError(day, { canOverride, field } = {}) {
    return new AppError(409, dayClosedMessage(day.date), {
        code: DAY_CLOSED,
        ...(field ? { field } : {}),
        details: {
            day: { date: day.date, status: day.status, closeId: day.closeId },
            canOverride: Boolean(canOverride),
        },
    });
}

/**
 * Check the closed days among `dates` ("YYYY-MM-DD", duplicates ignored),
 * read one by one in `session`.
 *
 * Returns { closed: [{ date, status, closeId, closedAt }], override }:
 *   closed    the closed days among `dates` (empty = nothing to lock or log)
 *   override  true when the owner changes a locked day with a reason
 * Throws 409 DAY_CLOSED when blocked (see the modes above). `requestDay`
 * is the day the request itself asks for (create / new edit date), so the
 * error can point at the date field; the reported day is that one when it is
 * closed, else the first closed day.
 */
export async function checkDayLock({ organizationId, branchId, dates, role, reason, mode, session = null, requestDay = null }) {
    const closed = [];
    for (const date of [...new Set(dates.filter(Boolean))]) {
        const day = await closedDay({ organizationId, branchId, date, session });
        if (day) closed.push(day);
    }
    if (closed.length === 0) return { closed, override: false };
    if (mode === "now") return { closed, override: false };

    const isOwner = role === "admin";
    if (isOwner && reason) return { closed, override: true };

    const shown = closed.find((d) => d.date === requestDay) ?? closed[0];
    throw dayClosedError(shown, {
        canOverride: isOwner,
        field: requestDay && shown.date === requestDay ? "date" : undefined,
    });
}

/**
 * Append change-log rows (immutable) in the caller's session.
 * Each row: { organizationId, branchId, date, closeId, closeStatus, kind,
 * action, refId, amount, cashEffect, before?, after?, override, reason, createdBy }.
 */
export async function logLateChange(rows, session = null) {
    if (!rows.length) return [];
    return DayCloseChange.create(rows, { session, ordered: true });
}

/**
 * "Now" records (Step 2): customer payment, supplier payment, the paid part
 * of a stock in, salary payout, sale return. They are always made on the
 * current Karachi day, so they can only land in an already-closed TODAY:
 * never blocked, for every role. The caller flags the record
 * (afterDayClose: true) and logs one row with logNowChange.
 *
 * Returns today's close of the branch ({ date, status, closeId, closedAt })
 * or null when today is open (no close, or sent back).
 */
export async function closedToday({ organizationId, branchId, session = null, now = new Date() }) {
    return closedDay({ organizationId, branchId, date: dayOf(now), session });
}

/**
 * Let cash reversals and day closes of one branch happen one after the other.
 * Both write the branch inside their transaction, so when they meet MongoDB
 * runs the second one again, with what the first one saved in view. Without it
 * a reversal could miss a close of the same moment and be in neither the close
 * nor its late changes.
 */
export async function lockBranchCash({ organizationId, branchId, session }) {
    await Branch.updateOne({ _id: branchId, organizationId }, { $inc: { cashLock: 1 } }, { session, timestamps: false });
}

/**
 * One "create" row for a "now" record made after `day` (from closedToday)
 * was closed. amount is positive; cashEffect is the signed drawer effect
 * (+ cash in, − cash out). No reason, never an override.
 */
export async function logNowChange(day, change, session = null) {
    return logLateChange([nowChange(day, change)], session);
}

/** logNowChange for all the records of one document, in one insert. */
export async function logNowChanges(day, changes, session = null) {
    return DayCloseChange.insertMany(changes.map((change) => nowChange(day, change)), { session, ordered: true });
}

const nowChange = (day, { organizationId, branchId, kind, refId, amount, cashEffect, userId }) => ({
    organizationId,
    branchId,
    date:        day.date,
    closeId:     day.closeId,
    closeStatus: day.status,
    kind,
    action:      "create",
    refId,
    amount,
    cashEffect,
    override:    false,
    reason:      null,
    createdBy:   userId,
});
