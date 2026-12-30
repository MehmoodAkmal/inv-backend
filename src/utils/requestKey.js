import crypto from "node:crypto";
import { AppError, runInTransaction } from "./transaction.js";
import { roundQty } from "./quantity.js";

/**
 * One Idempotency-Key = one record, for the forms that send a key per open
 * form (sale, customer and supplier payment, expense, stock correction,
 * salary). Contract: plans/phase-6-contract.md.
 *
 *  - same key, same details: the first record again, nothing new is saved;
 *  - same key, other details: 409 IDEMPOTENCY_KEY_REUSED with what was saved;
 *  - no key: saved every time.
 *
 * The record keeps the key (clientRequestId) and a fingerprint of what was
 * asked for (clientRequestHash). Records saved before fingerprints existed
 * have none: for them the same key is always a replay.
 */

/** sha256 of the details, in the order given. Two equal requests must build equal `details`. */
export const fingerprint = (details) => crypto.createHash("sha256").update(JSON.stringify(details)).digest("hex");

/** Ids and texts written the same way every time: absent, null and "" are the same. */
export const idKey = (id) => (id ? String(id).toLowerCase() : null);
export const textKey = (text) => String(text ?? "").trim() || null;
/** Lines of { itemId, quantity, saleLineId? }, each once, in any order. saleLineId only when sent, so older keys still match. */
export const linesKey = (lines) => lines.map((l) => [
    idKey(l.itemId), roundQty(l.quantity), ...(l.saleLineId ? [idKey(l.saleLineId)] : []),
]).sort();

/**
 * The clientRequestId filter. $type looks redundant but is needed: the index is
 * partial ({ $type: "string" }) and MongoDB does not use it for a plain
 * equality; it would read every record of the shop instead.
 */
export const byKey = (key) => ({ $eq: key, $type: "string" });

/**
 * Save once. Returns what `run` returns plus replayed: false, or what `find`
 * returns for the record this key already saved.
 *
 *   find(session)  the first record as { ..., replayed: true }, null when there
 *                  is none, or a throw when its details differ
 *   before()       checks that must not refuse a replay (feature switches...)
 *   run(session)   saves the record, inside the transaction
 *   indexed        the unique key index is already on every database, so it
 *                  stops the second of two requests. Without it the key is
 *                  looked up again inside the transaction.
 */
export async function saveOnce({ key, find, run, before = null, indexed = false }) {
    const first = key ? await find(null) : null;
    if (first) return first;
    await before?.();

    try {
        return await runInTransaction(async (session) => {
            const saved = key && !indexed ? await find(session) : null;
            return saved ?? { ...(await run(session)), replayed: false };
        });
    } catch (err) {
        // Whatever the failure, this request may have lost a race to one with
        // the same key: on the unique index, or on a balance or stock check
        // after the driver ran the transaction again.
        const winner = key ? await find(null) : null;
        if (winner) return winner;
        throw err;
    }
}

/**
 * Who is asking, for maySee. The permission is the one that lets staff list
 * this kind of record; anyBranch = that list is not limited to their branch.
 */
export function viewerOf(req, module, action, { anyBranch = false } = {}) {
    if (req.user.role === "admin") return { userId: String(req.user.id), anyBranch: true, canView: true };
    return {
        userId: String(req.user.id),
        anyBranch,
        branchId: idKey(req.allowedBranchId),
        canView: Boolean(req.permissions?.[module]?.[action]),
    };
}

/** The viewer of a route only the owner can call. */
export const OWNER_VIEWER = Object.freeze({ anyBranch: true, canView: true });

/**
 * May this person see the saved record? The one who made it always may.
 * branchId can be a list: a transfer belongs to two branches.
 */
export function maySee(viewer, { createdBy, branchId }) {
    if (createdBy && String(createdBy) === viewer.userId) return true;
    return viewer.canView && (viewer.anyBranch || [].concat(branchId).some((b) => idKey(b) === viewer.branchId));
}

/**
 * Throw 409 when the saved record was made with other details.
 * saved: { _id, amount, createdAt, createdBy, branchId, hash }. Someone who may
 * not see the record gets its id only (amount and createdAt null).
 */
export function assertSameDetails({ hash, saved, label, viewer }) {
    if (!saved.hash || saved.hash === hash) return;
    const visible = maySee(viewer, saved);
    const amount = visible ? saved.amount : null;
    const shown = amount !== null ? ` (${Number(amount).toLocaleString("en-PK", { maximumFractionDigits: 3 })})` : "";
    throw new AppError(409, `This ${label} was already saved${shown}, with other details. Nothing was changed.`, {
        code: "IDEMPOTENCY_KEY_REUSED",
        details: { data: { saved: { _id: saved._id, amount, createdAt: visible ? saved.createdAt : null } } },
    });
}
