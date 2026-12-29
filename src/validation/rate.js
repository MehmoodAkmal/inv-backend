import joi from "joi";
import { RATE_SHEET_MAX_LINES } from "../Schemas/rateSheet.js";
import { objectId } from "../utils/controllerHelpers.js";
import { round2 } from "../utils/transaction.js";

const ABOVE_ZERO = "Rate must be more than 0";

/** Above 0, at most 2 decimals (float noise ignored). */
const rate = () => joi.number().greater(0).custom((value, helpers) => (
    Math.abs(value - round2(value)) > 1e-6 ? helpers.error("rate.decimals") : round2(value)
)).messages({ "number.greater": ABOVE_ZERO, "rate.decimals": "Rate can have at most 2 decimal places" });

/** PUT /rates (plans/daily-rates.md section 3). */
export const saveRatesSchema = joi.object({
    rates: joi.array().min(1).max(RATE_SHEET_MAX_LINES).required().items(joi.object({
        itemId:   objectId().lowercase().required(),
        rate:     rate().required(),
        lastRate: joi.number().min(0).required(), // 0: an old product without a price
    })).unique("itemId").messages({
        "array.min": "Add at least one rate",
        "array.max": `At most ${RATE_SHEET_MAX_LINES} rates can be saved at once`,
        "array.unique": "Each product can be listed only once",
    }),
});

/** GET /rates/history */
export const rateHistorySchema = joi.object({
    itemId: objectId().lowercase(),
    before: joi.date().iso(),
    limit:  joi.number().integer().min(1).max(100).default(20),
});
