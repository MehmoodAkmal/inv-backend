import joi from "joi";
import Expense from "../Schemas/expense.js";
import { createExpenseSchema, updateExpenseSchema, deleteExpenseSchema } from "../validation/expense.js";
import { assertId, fail, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { AppError, round2, runInTransaction, sendError } from "../utils/transaction.js";
import { todayLocal } from "../utils/period.js";
import { checkDayLock, dayOf, logLateChange } from "../services/dayLockService.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const getQuerySchema = joi.object({
    branchId:  joi.string().hex().length(24).optional(),
    category:  joi.string().valid("rent","utilities","transport","maintenance","supplies","misc").optional(),
    startDate: joi.date().iso().optional(),
    endDate:   joi.date().iso().optional(),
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
 * day's drawer (expense created −amount, deleted +amount).
 */
const KIND = "expense";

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
// POST /expenses — admin, manager (cashier with permission)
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

        const expense = await runInTransaction(async (session) => {
            const lock = await checkDayLock({
                organizationId, branchId, dates: [day], role, reason, mode, session, requestDay: day,
            });
            const flags = lock.closed.length ? lockFlags({ override: lock.override, reason, userId }) : {};

            const [doc] = await Expense.create([{
                organizationId,
                branchId,
                category:    value.category,
                amount:      value.amount,
                description: value.description || null,
                date:        value.date,
                createdBy:   userId,
                ...flags,
            }], { session });

            await logLateChange(lock.closed.map((d) => ({
                ...logRow({ expense: doc, day: d, userId, override: lock.override, reason }),
                action:     "create",
                amount:     doc.amount,
                cashEffect: round2(-doc.amount),
            })), session);
            return doc;
        });

        return res.status(201).json({
            success: true,
            message: "Expense recorded successfully",
            data:    expense,
        });
    } catch (err) {
        return sendError(res, err, "createExpense");
    }
};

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

        if (startDate || endDate) {
            filter.date = {};
            if (startDate) filter.date.$gte = new Date(startDate);
            if (endDate)   filter.date.$lte = new Date(new Date(endDate).setHours(23, 59, 59, 999));
        }

        const [expenses, total] = await Promise.all([
            Expense.find(filter)
                .populate("createdBy", "firstName lastName")
                .populate("branchId", "name")
                .sort({ date: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Expense.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Expenses fetched successfully",
            data:    expenses,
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

        const { closedDayReason, ...changes } = value;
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
            // Only money and day changes touch a close; the same date sent
            // again (any time on the same Karachi day) is not a change.
            const moneyChange = round2(newAmount) !== round2(oldAmount) || newDay !== oldDay;

            let lock = { closed: [], override: false };
            if (moneyChange) {
                lock = await checkDayLock({
                    organizationId, branchId: expense.branchId, dates: [newDay, oldDay], role, reason,
                    mode: "edit", session, requestDay: changes.date !== undefined ? newDay : null,
                });
            }
            const set = { ...changes };
            if (lock.closed.length) Object.assign(set, lockFlags({ override: lock.override, reason, userId }));

            const doc = await Expense.findOneAndUpdate(
                { _id: expense._id, organizationId },
                { $set: set },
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
                const rows = [];
                for (const d of lock.closed) {
                    if (oldDay === newDay) {
                        // Same day: one row with the difference.
                        rows.push({ ...base(d), amount: doc.amount, cashEffect: round2(oldAmount - doc.amount) });
                    } else if (d.date === oldDay) {
                        // Moved out of (or changed in) the old day: its expense is gone.
                        rows.push({ ...base(d), amount: oldAmount, cashEffect: round2(oldAmount) });
                    } else {
                        // Moved into the new day.
                        rows.push({ ...base(d), amount: doc.amount, cashEffect: round2(-doc.amount) });
                    }
                }
                await logLateChange(rows, session);
            }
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
                cashEffect: round2(expense.amount),
                before:     { amount: expense.amount, date: expense.date },
            })), session);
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
