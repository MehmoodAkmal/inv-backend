import joi from "joi";
import { toPaisa } from "../Schemas/journalEntry.js";
import { MONEY_MOVE_KINDS, MONEY_MOVE_MAX_AMOUNT, MONEY_MOVE_STATUSES } from "../Schemas/moneyMovement.js";
import { parseDateString, todayLocal } from "../utils/period.js";

/**
 * Owner money moves (plans/general-ledger-phase5.md section 4.2). Unknown
 * keys are rejected. Amounts are rupees in whole paisa.
 */

const objectId = () => joi.string().hex().length(24);

/** A real "YYYY-MM-DD" calendar day (parseDateString throws on an impossible date). */
const realDay = (value, helpers) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return helpers.error("string.pattern.base");
    try { parseDateString(value); } catch { return helpers.error("day.invalid"); }
    return value;
};
const dayField = () => joi.string().trim().custom(realDay)
    .messages({
        "string.pattern.base": "Use the date format YYYY-MM-DD",
        "day.invalid": "This is not a real date",
    });

export const createMoveSchema = joi.object({
    kind: joi.string().valid(...MONEY_MOVE_KINDS).required()
        .messages({ "any.only": "Choose capital, drawings or transfer", "any.required": "Choose the kind of money move" }),
    day: dayField().required()
        .custom((value, helpers) => (value <= todayLocal() ? value : helpers.error("day.future")))
        .messages({ "day.future": "The date cannot be after today", "any.required": "Choose the date" }),
    amount: joi.number().min(0.01).max(MONEY_MOVE_MAX_AMOUNT).required()
        .custom((value, helpers) => (toPaisa(value) === null ? helpers.error("amount.paisa") : value))
        .messages({
            "number.min": "The amount must be more than zero",
            "number.max": "The amount is too large",
            "amount.paisa": "The amount can have at most 2 decimals",
            "any.required": "Enter the amount",
            "number.base": "Enter the amount",
        }),
    fromAccountId: objectId().when("kind", {
        switch: [
            { is: "capital", then: joi.any().forbidden().messages({ "any.unknown": "Capital has no from account" }) },
            { is: joi.valid("drawings", "transfer"), then: joi.required().messages({ "any.required": "Choose the account the money comes from" }) },
        ],
        otherwise: joi.optional(),
    }),
    toAccountId: objectId().when("kind", {
        switch: [
            { is: "drawings", then: joi.any().forbidden().messages({ "any.unknown": "Drawings has no to account" }) },
            { is: "capital", then: joi.required().messages({ "any.required": "Choose the account the money goes to" }) },
            { is: "transfer", then: joi.required().invalid(joi.ref("fromAccountId")).messages({ "any.required": "Choose the account the money goes to", "any.invalid": "Choose two different accounts" }) },
        ],
        otherwise: joi.optional(),
    }),
    note: joi.string().trim().max(200).allow("").optional(),
});

export const reverseMoveSchema = joi.object({
    reason: joi.string().trim().min(3).max(300).required()
        .messages({ "any.required": "Give a reason (at least 3 letters)", "string.empty": "Give a reason (at least 3 letters)", "string.min": "Give a reason (at least 3 letters)" }),
});

export const listMovesSchema = joi.object({
    from: dayField().optional(),
    to: dayField().optional().custom((value, helpers) => {
        const from = helpers.state.ancestors[0]?.from;
        return from && value < from ? helpers.error("range.order") : value;
    }).messages({ "range.order": "The end date is before the start date" }),
    kind: joi.string().valid(...MONEY_MOVE_KINDS).optional(),
    accountId: objectId().optional(),
    status: joi.string().valid(...MONEY_MOVE_STATUSES).optional(),
    page: joi.number().integer().min(1).max(100000).default(1),
    limit: joi.number().integer().min(1).max(100).default(50),
});
