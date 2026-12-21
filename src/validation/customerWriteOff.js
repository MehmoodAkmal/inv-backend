import joi from "joi";
import { toPaisa } from "../Schemas/journalEntry.js";
import { WRITEOFF_MAX_AMOUNT, WRITEOFF_STATUSES } from "../Schemas/customerWriteOff.js";
import { parseDateString } from "../utils/period.js";

/** Customer write-off (plans/customer-write-off.md section 5). Unknown keys are rejected. */

const objectId = () => joi.string().hex().length(24);

const realDay = (value, helpers) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return helpers.error("string.pattern.base");
    try { parseDateString(value); } catch { return helpers.error("day.invalid"); }
    return value;
};
const dayField = () => joi.string().trim().custom(realDay)
    .messages({ "string.pattern.base": "Use the date format YYYY-MM-DD", "day.invalid": "This is not a real date" });

const reasonMessages = {
    "any.required": "Give a reason (at least 3 letters)",
    "string.empty": "Give a reason (at least 3 letters)",
    "string.min": "Give a reason (at least 3 letters)",
    "string.base": "Give a reason (at least 3 letters)",
};

export const createWriteOffSchema = joi.object({
    amount: joi.number().min(0.01).max(WRITEOFF_MAX_AMOUNT).required()
        .custom((value, helpers) => (toPaisa(value) === null ? helpers.error("amount.paisa") : value))
        .messages({
            "number.min": "The amount must be more than zero",
            "number.max": "The amount is too large",
            "amount.paisa": "The amount can have at most 2 decimals",
            "any.required": "Enter the amount",
            "number.base": "Enter the amount",
        }),
    reason: joi.string().trim().min(3).max(200).required()
        .messages({ ...reasonMessages, "string.max": "The reason can be at most 200 letters" }),
});

export const reverseWriteOffSchema = joi.object({
    reason: joi.string().trim().min(3).max(300).required()
        .messages({ ...reasonMessages, "string.max": "The reason can be at most 300 letters" }),
});

export const listWriteOffsSchema = joi.object({
    from: dayField().optional(),
    to: dayField().optional().custom((value, helpers) => {
        const from = helpers.state.ancestors[0]?.from;
        return from && value < from ? helpers.error("range.order") : value;
    }).messages({ "range.order": "The end date is before the start date" }),
    status: joi.string().valid(...WRITEOFF_STATUSES).optional(),
    customerId: objectId().optional(),
    page: joi.number().integer().min(1).max(100000).default(1),
    limit: joi.number().integer().min(1).max(100).default(50),
});
