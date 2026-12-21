import joi from "joi";
import { toPaisa } from "../Schemas/journalEntry.js";
import {
    MANUAL_JOURNAL_MAX_AMOUNT, MANUAL_JOURNAL_MAX_LINES, MANUAL_JOURNAL_MIN_LINES, MANUAL_JOURNAL_STATUSES,
} from "../Schemas/manualJournal.js";
import { parseDateString, todayLocal } from "../utils/period.js";

/**
 * Owner manual journal (plans/general-ledger-phase6.md section 3). Unknown
 * keys are rejected. Amounts are rupees in whole paisa. Errors of a line are
 * keyed `lines.<index>.<field>` (like the other line lists). Balance (total
 * debit = total credit) is NOT checked here: the service answers it with the
 * JOURNAL_UNBALANCED code.
 */

const objectId = () => joi.string().hex().length(24);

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

const amount = (what) => joi.number().min(0).max(MANUAL_JOURNAL_MAX_AMOUNT).default(0)
    .custom((value, helpers) => (toPaisa(value) === null ? helpers.error("amount.paisa") : value))
    .messages({
        "number.min": `The ${what} cannot be negative`,
        "number.max": `The ${what} is too large`,
        "number.base": `Enter the ${what} as a number`,
        "amount.paisa": `The ${what} can have at most 2 decimals`,
    });

const lineSchema = joi.object({
    accountId: objectId().required().messages({
        "any.required": "Choose the account", "string.empty": "Choose the account",
        "string.hex": "Choose the account", "string.length": "Choose the account", "string.base": "Choose the account",
    }),
    branchId: objectId().allow(null, "").optional().messages({ "string.hex": "Choose a branch from the list", "string.length": "Choose a branch from the list" }),
    debit: amount("debit"),
    credit: amount("credit"),
}).custom((line, helpers) => {
    const d = toPaisa(line.debit ?? 0);
    const c = toPaisa(line.credit ?? 0);
    // Point the error at the amount field, so it shows under it (lines.<i>.credit / lines.<i>.debit).
    const at = (field) => ({ ...helpers.state, path: [...helpers.state.path, field] });
    if (d > 0 && c > 0) return helpers.error("line.both", {}, at("credit"));
    if (d === 0 && c === 0) return helpers.error("line.none", {}, at("debit"));
    return line;
}).messages({
    "line.both": "A line is either a debit or a credit, not both",
    "line.none": "Enter a debit or a credit amount",
});

export const createJournalSchema = joi.object({
    day: dayField().required()
        .custom((value, helpers) => (value <= todayLocal() ? value : helpers.error("day.future")))
        .messages({ "day.future": "The date cannot be after today", "any.required": "Choose the date", "string.empty": "Choose the date" }),
    reason: joi.string().trim().min(3).max(200).required()
        .messages({
            "any.required": "Give a reason (at least 3 letters)", "string.empty": "Give a reason (at least 3 letters)",
            "string.min": "Give a reason (at least 3 letters)", "string.max": "The reason can be at most 200 letters",
        }),
    reference: joi.string().trim().max(60).allow("", null).optional()
        .messages({ "string.max": "The reference can be at most 60 letters" }),
    lines: joi.array().items(lineSchema).min(MANUAL_JOURNAL_MIN_LINES).max(MANUAL_JOURNAL_MAX_LINES).required()
        .custom((lines, helpers) => (new Set(lines.map((l) => l.accountId)).size < 2 ? helpers.error("lines.accounts") : lines))
        .messages({
            "array.min": `Add at least ${MANUAL_JOURNAL_MIN_LINES} lines`,
            "array.max": `At most ${MANUAL_JOURNAL_MAX_LINES} lines are allowed`,
            "any.required": `Add at least ${MANUAL_JOURNAL_MIN_LINES} lines`,
            "array.base": `Add at least ${MANUAL_JOURNAL_MIN_LINES} lines`,
            "lines.accounts": "Use at least 2 different accounts",
        }),
});

export const reverseJournalSchema = joi.object({
    reason: joi.string().trim().min(3).max(300).required()
        .messages({ "any.required": "Give a reason (at least 3 letters)", "string.empty": "Give a reason (at least 3 letters)", "string.min": "Give a reason (at least 3 letters)" }),
});

export const listJournalsSchema = joi.object({
    from: dayField().optional(),
    to: dayField().optional().custom((value, helpers) => {
        const from = helpers.state.ancestors[0]?.from;
        return from && value < from ? helpers.error("range.order") : value;
    }).messages({ "range.order": "The end date is before the start date" }),
    accountId: objectId().optional(),
    status: joi.string().valid(...MANUAL_JOURNAL_STATUSES).optional(),
    page: joi.number().integer().min(1).max(100000).default(1),
    limit: joi.number().integer().min(1).max(100).default(50),
});
