import joi from "joi";
import Expense, { EXPENSE_CATEGORIES } from "../Schemas/expense.js";
import { createExpenseSchema, updateExpenseSchema, deleteExpenseSchema } from "../validation/expense.js";
import { assertId, fail, failValidation, dateFilter, queryDate } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { assertFeature } from "../utils/features.js";
import { AppError, getIdempotencyKey, round2, runInTransaction, sendError } from "../utils/transaction.js";
import { assertSameDetails, byKey, fingerprint, idKey, maySee, saveOnce, textKey, viewerOf } from "../utils/requestKey.js";
import { todayLocal } from "../utils/period.js";
import { checkDayLock, dayOf, logLateChange } from "../services/dayLockService.js";
import { resolveMoneyAccount } from "../services/moneyAccountService.js";
import { postExpenseCreate, postExpenseDelete, postExpenseEdit } from "../services/ledger/expenseHooks.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const getQuerySchema = joi.object({
    branchId:  joi.string().hex().length(24).optional(),
    category:  joi.string().valid(...EXPENSE_CATEGORIES).optional(),
    startDate: queryDate().optional(),
    endDate:   queryDate().optional(),
    page:      joi.number().integer().min(1).default(1),
    limit:     joi.number().integer().min(1).max(200).default(20),
});

/**
 * Lock closed days (see services/dayLockService.js). A day is closed for a
 * branch when it has a pending or approved close (a sent-back one is open).
 *   - create dated TODAY while today is closed: allowed for everyone, the
 *     expense gets afterDayClose: true and a change-log row (no reason);
 *   - create in a past closed day, or an edit of amount/date (Karachi day)
 *     whose old or new day is closed, or a delete in a closed day:
 *     manager/cashier → 409 DAY_CLOSED; owner → 409 with canOverride: true,
 *     or allowed with closedDayReason (stored on the expense + logged).
 *   - category / description edits are never locked.
 * Log rows: one per affected closed day, cashEffect = the effect on that
 * day's drawer (expense created −amount, deleted +amount; 0 for an expense
 * paid from another money account). Changing the money account counts as a
 * money change (it moves the amount in or out of the drawer).
 */
const KIND = "expense";

/** The drawer effect of an expense on closed day `date`: −amount when paid from the drawer on that day. */
const drawerEffect = ({ day, amount, fromDrawer }, date) => (fromDrawer && day === date ? -amount : 0);
const signed = (n) => round2(n) || 0; // no −0

/** Base of a DayCloseChange row for closed day `day`. */
const logRow = ({ expense, day, userId, override, reason }) => ({
    organizationId: expense.organizationId,
    branchId:       expense.branchId,
    date:           day.date,
    closeId:        day.closeId,
    closeStatus:    day.status,
    kind:           KIND,
    refId:          expense._id,
    override,
    reason:         override ? reason : null,
    createdBy:      userId,
});

/** The fields set on an expense changed in a closed day. */
const lockFlags = ({ override, reason, userId }) => (
    override
        ? { afterDayClose: true, closedDayReason: reason, closedDayBy: userId }
        : { afterDayClose: true }
);

// ── 1. createExpense ───────────────────────────────────────────────────────
// POST /expenses — admin, manager (cashier with permission). Idempotency-Key
// optional: one expense per key (utils/requestKey.js).
export const createExpense = async (req, res) => {
    try {
        const { error, value } = validateInput(createExpenseSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;

        // Manager and cashier are always locked to their own branch
        let branchId = value.branchId;
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = req.allowedBranchId.toString();
        }

        const reason = value.closedDayReason ?? null;
        const day = dayOf(value.date);
        const mode = day === todayLocal() ? "now" : "backdate";

        const key = getIdempotencyKey(req);
        const viewer = viewerOf(req, "expenses", "view");
        // The day, not the time, and "not sent" stays "not sent": the default
        // date is another moment on every request. closedDayReason is not a
        // detail of the expense.
        const hash = fingerprint({
            branchId: idKey(branchId), category: value.category, amount: round2(value.amount),
            description: textKey(value.description), day: req.body.date === undefined ? null : day,
            moneyAccountId: idKey(value.moneyAccountId),
        });

        const { expense, replayed } = await saveOnce({
            key,
            find: async (session) => {
                const doc = await Expense.findOne({ organizationId, clientRequestId: byKey(key) })
                    .select("+clientRequestHash").session(session);
                if (!doc) return null;
                assertSameDetails({
                    hash, viewer, label: "expense",
                    saved: {
                        _id: doc._id, amount: doc.amount, createdAt: doc.createdAt,
                        createdBy: doc.createdBy, branchId: doc.branchId, hash: doc.clientRequestHash,
                    },
                });
                return { expense: doc, replayed: true };
            },
            before: () => {
                if (value.moneyAccountId) assertFeature(req.disabledFeatures, "moneyAccounts", "moneyAccountId");
            },
            run: async (session) => {
                const lock = await checkDayLock({
                    organizationId, branchId, dates: [day], role, reason, mode, session, requestDay: day,
                });
                const flags = lock.closed.length ? lockFlags({ override: lock.override, reason, userId }) : {};
                const money = await resolveMoneyAccount({
                    organizationId, branchId, accountId: value.moneyAccountId || null, session,
                });

                const [doc] = await Expense.create([{
                    organizationId,
                    branchId,
                    category:    value.category,
                    amount:      value.amount,
                    description: value.description || null,
                    date:        value.date,
                    createdBy:   userId,
                    ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
                    ...(key ? { clientRequestId: key, clientRequestHash: hash } : {}),
                    ...flags,
                }], { session });

                await logLateChange(lock.closed.map((d) => ({
                    ...logRow({ expense: doc, day: d, userId, override: lock.override, reason }),
                    action:     "create",
                    amount:     doc.amount,
                    cashEffect: money.moneyAccountId ? 0 : round2(-doc.amount),
                })), session);
                // General ledger #14 (create): Dr category account, Cr money.
                await postExpenseCreate(session, doc, userId);
                return { expense: doc };
            },
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Expense already recorded" : "Expense recorded successfully",
            data:    replayed && !maySee(viewer, expense) ? { _id: expense._id } : expense,
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "createExpense");
    }
};

/** Totals of every expense that matches `filter`, not only one page. */
async function expenseSummary(filter) {
    const rows = await Expense.aggregate([
        // aggregate() does not cast: the ids must be ObjectIds
        { $match: Expense.find(filter).cast() },
        { $group: { _id: "$category", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
        { $sort: { amount: -1, _id: 1 } },
    ]);
    return {
        totalAmount: round2(rows.reduce((sum, r) => sum + r.amount, 0)),
        count:       rows.reduce((sum, r) => sum + r.count, 0),
        byCategory:  rows.map((r) => ({ category: r._id, amount: round2(r.amount), count: r.count })),
    };
}

// ── 2. getExpenses ─────────────────────────────────────────────────────────
// GET /expenses — admin, manager
export const getExpenses = async (req, res) => {
    try {
        const { organizationId, role } = req.user;

        const { error, value } = getQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { category, startDate, endDate, page, limit } = value;
        const skip = (page - 1) * limit;

        const filter = { organizationId };

        // Branch scoping: manager and cashier always see their own branch only
        // (a branchId in the query is ignored for them)
        if (role !== "admin") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (value.branchId) {
            // Admin can optionally filter by a specific branch
            filter.branchId = value.branchId;
        }

        if (category) filter.category = category;

        const dates = dateFilter(startDate, endDate);
        if (dates) filter.date = dates;

        const [expenses, summary] = await Promise.all([
            Expense.find(filter)
                .populate("createdBy", "firstName lastName")
                .populate("branchId", "name")
                .sort({ date: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            expenseSummary(filter),
        ]);
        const total = summary.count;

        return res.status(200).json({
            success: true,
            message: "Expenses fetched successfully",
            data:    expenses,
            summary,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        console.error("getExpenses error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. updateExpense ───────────────────────────────────────────────────────
// PUT /expenses/:id — admin, manager (cashier with permission)
export const updateExpense = async (req, res) => {
    try {
        const { error, value } = validateInput(updateExpenseSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;
        const { id } = req.params;
        assertId(id, "Expense");

        // Build ownership filter based on role
        let filter;
        if (role !== "admin") {
            // Manager and cashier can only edit expenses they personally created in their own branch.
            // Using 404 (not 403) to avoid leaking that the expense exists in another branch.
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter = { _id: id, organizationId, branchId: locked, createdBy: userId };
        } else {
            // Admin can edit any expense in their org
            filter = { _id: id, organizationId };
        }

        const { closedDayReason, moneyAccountId: newAccount, ...changes } = value;
        const reason = closedDayReason ?? null;

        const updated = await runInTransaction(async (session) => {
            const expense = await Expense.findOne(filter).session(session);
            if (!expense) throw new AppError(404, "Expense not found");

            const oldAmount = expense.amount;
            const oldDate = expense.date;
            const oldDay = dayOf(oldDate);
            const newAmount = changes.amount !== undefined ? changes.amount : oldAmount;
            const newDate = changes.date !== undefined ? changes.date : oldDate;
            const newDay = dayOf(newDate);
            // Money account: undefined = unchanged; null/"" = the drawer.
            const oldAccountId = expense.moneyAccountId ?? null;
            let newAccountId = oldAccountId;
            // Sending the stored account again, or moving to the drawer, is fine.
            if (newAccount && String(newAccount) !== String(oldAccountId ?? "")) {
                assertFeature(req.disabledFeatures, "moneyAccounts", "moneyAccountId");
            }
            if (newAccount !== undefined) {
                ({ moneyAccountId: newAccountId } = await resolveMoneyAccount({
                    organizationId, branchId: expense.branchId, accountId: newAccount || null, session,
                }));
            }
            const accountChange = String(oldAccountId ?? "") !== String(newAccountId ?? "");
            // Only money, day and account changes touch a close; the same date
            // sent again (any time on the same Karachi day) is not a change.
            const moneyChange = round2(newAmount) !== round2(oldAmount) || newDay !== oldDay || accountChange;

            let lock = { closed: [], override: false };
            if (moneyChange) {
                lock = await checkDayLock({
                    organizationId, branchId: expense.branchId, dates: [newDay, oldDay], role, reason,
                    mode: "edit", session, requestDay: changes.date !== undefined ? newDay : null,
                });
            }
            const set = { ...changes };
            if (lock.closed.length) Object.assign(set, lockFlags({ override: lock.override, reason, userId }));
            const update = { $set: set };
            if (accountChange) {
                if (newAccountId) set.moneyAccountId = newAccountId;
                else update.$unset = { moneyAccountId: 1 };
            }

            const doc = await Expense.findOneAndUpdate(
                { _id: expense._id, organizationId },
                update,
                { returnDocument: "after", runValidators: true, session }
            );
            if (!doc) throw new AppError(404, "Expense not found");

            if (lock.closed.length) {
                const before = { amount: oldAmount, date: oldDate };
                const after = { amount: doc.amount, date: doc.date };
                const base = (d) => ({
                    ...logRow({ expense: doc, day: d, userId, override: lock.override, reason }),
                    action: "edit", before, after,
                });
                const oldSide = { day: oldDay, amount: oldAmount, fromDrawer: oldAccountId == null };
                const newSide = { day: newDay, amount: doc.amount, fromDrawer: newAccountId == null };
                const rows = [];
                for (const d of lock.closed) {
                    // cashEffect = new drawer effect on that day − old drawer effect.
                    const cashEffect = signed(drawerEffect(newSide, d.date) - drawerEffect(oldSide, d.date));
                    if (oldDay === newDay) {
                        // Same day: one row with the difference.
                        rows.push({ ...base(d), amount: doc.amount, cashEffect });
                    } else if (d.date === oldDay) {
                        // Moved out of (or changed in) the old day: its expense is gone.
                        rows.push({ ...base(d), amount: oldAmount, cashEffect });
                    } else {
                        // Moved into the new day.
                        rows.push({ ...base(d), amount: doc.amount, cashEffect });
                    }
                }
                await logLateChange(rows, session);
            }
            // General ledger #14 (edit): reverse the live entry and post the new state.
            await postExpenseEdit(session, { before: expense, after: doc, userId });
            return doc;
        });

        return res.status(200).json({
            success: true,
            message: "Expense updated successfully",
            data:    updated,
        });
    } catch (err) {
        return sendError(res, err, "updateExpense");
    }
};

// ── 4. deleteExpense ───────────────────────────────────────────────────────
// DELETE /expenses/:id — admin only. Body (optional): { closedDayReason }
// Hard delete is safe here — expenses are not referenced by other collections
// (a change-log row keeps the id and amount when the day was closed).
export const deleteExpense = async (req, res) => {
    try {
        const { error, value } = validateInput(deleteExpenseSchema, req.body ?? {});
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;
        const { id } = req.params;
        assertId(id, "Expense");
        const reason = value?.closedDayReason ?? null;

        await runInTransaction(async (session) => {
            // Org ownership check prevents deleting another tenant's expenses
            const expense = await Expense.findOne({ _id: id, organizationId }).session(session);
            if (!expense) throw new AppError(404, "Expense not found");

            const day = dayOf(expense.date);
            const lock = await checkDayLock({
                organizationId, branchId: expense.branchId, dates: [day], role, reason, mode: "edit", session,
            });

            const gone = await Expense.findOneAndDelete({ _id: expense._id, organizationId }, { session });
            if (!gone) throw new AppError(404, "Expense not found");

            await logLateChange(lock.closed.map((d) => ({
                ...logRow({ expense, day: d, userId, override: lock.override, reason }),
                action:     "delete",
                amount:     expense.amount,
                cashEffect: expense.moneyAccountId ? 0 : round2(expense.amount),
                before:     { amount: expense.amount, date: expense.date },
            })), session);
            // General ledger #14 (delete): reverse the live entry.
            await postExpenseDelete(session, { expense, userId });
        });

        return res.status(200).json({
            success: true,
            message: "Expense deleted successfully",
            data:    null,
        });
    } catch (err) {
        return sendError(res, err, "deleteExpense");
    }
};
