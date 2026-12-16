import joi from "joi";
import { localDateString, todayLocal } from "../utils/period.js";

const EXPENSE_CATEGORIES = ["rent", "utilities", "transport", "maintenance", "supplies", "misc"];

const FUTURE_DATE = "date cannot be after today";

/**
 * Expense date: not after today in the BUSINESS time zone (Asia/Karachi), not
 * the server's UTC clock. joi.date().iso() has already turned the value into a
 * Date (a "YYYY-MM-DD" string becomes UTC midnight, which is 05:00 the same day
 * in Karachi, so its local day is the day that was typed); compare local days.
 * With max("now") an expense for today was refused between 00:00 and 05:00
 * Karachi time, because UTC midnight of today was still in the future.
 * Future dates stay refused: they are a bookkeeping smell (e.g. 2205 for 2025).
 */
const expenseDate = () => joi.date().iso()
    .custom((value, helpers) => (
        localDateString(value) <= todayLocal() ? value : helpers.error("date.notAfterToday")
    ))
    .messages({ "date.notAfterToday": FUTURE_DATE });

/**
 * The owner's reason for changing a day that is already closed (pending or
 * approved). Optional: only needed (and only used) when the owner overrides
 * the lock of a closed day; see services/dayLockService.js.
 */
const closedDayReason = () => joi.string().trim().min(3).max(300);

export const createExpenseSchema = joi.object({
    branchId:    joi.string().hex().length(24).required(),
    category:    joi.string().valid(...EXPENSE_CATEGORIES).required(),
    amount:      joi.number().min(0.01).required(),
    description: joi.string().max(300).trim().optional().allow("", null),
    date:        expenseDate().default(() => new Date()),
    closedDayReason: closedDayReason().optional(),
    // Money account the expense was paid from (null/absent = the branch's drawer).
    moneyAccountId: joi.string().hex().length(24).optional().allow(null, ""),
});

/** The fields an edit can change (closedDayReason alone is not an edit). */
export const EXPENSE_EDIT_FIELDS = ["category", "amount", "description", "date", "moneyAccountId"];

export const updateExpenseSchema = joi.object({
    category:    joi.string().valid(...EXPENSE_CATEGORIES).optional(),
    amount:      joi.number().min(0.01).optional(),
    description: joi.string().max(300).trim().optional().allow("", null),
    date:        expenseDate().optional(),
    closedDayReason: closedDayReason().optional(),
    // null or "" = back to the branch's drawer.
    moneyAccountId: joi.string().hex().length(24).optional().allow(null, ""),
})
    .min(1) // at least one field required
    // ...and the reason alone does not count: same error as an empty body.
    .custom((value, helpers) => (
        EXPENSE_EDIT_FIELDS.some((k) => value[k] !== undefined) ? value : helpers.error("object.min", { limit: 1 })
    ));

/** DELETE /expenses/:id body (optional). Other keys are ignored, as before. */
export const deleteExpenseSchema = joi.object({
    closedDayReason: closedDayReason().optional(),
}).unknown(true);
