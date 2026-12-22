import joi from "joi";
import { AppError, round2 } from "./transaction.js";

/**
 * Quantities. Units "kg" and "litre" accept up to 3 decimals, "piece", "bag"
 * and "box" are whole numbers. A quantity is a plain Number rounded to 3
 * decimals (roundQty) after every arithmetic step, and compared with a
 * tolerance (QTY_EPS), so 0.1 + 0.2 never leaves a 0.30000000000000004.
 * Money stays in 2 decimals: use lineAmount() for quantity x price.
 */

export const QTY_DECIMALS = 3;
export const QTY_MIN = 0.001;
/** Half of the smallest step: absorbs float noise, never a real unit. */
export const QTY_EPS = 0.0005;
/** Units that may be sold and counted in fractions. */
export const UNIT_DECIMALS = { kg: true, litre: true };

/** Round to 3 decimals (and turn -0 into 0). */
export const roundQty = (n) => (Math.round((Number(n) || 0) * 1000) / 1000) || 0;

export const unitAllowsDecimals = (unit) => UNIT_DECIMALS[unit] === true;

/** True when `n` has at most 3 decimals (float noise ignored). */
export function hasValidDecimals(n) {
    const milli = Number(n) * 1000;
    return Number.isFinite(milli) && Math.abs(milli - Math.round(milli)) < 0.01;
}

/** a >= b, ignoring float noise. */
export const qtyGte = (a, b) => Number(a) - Number(b) > -QTY_EPS;

/**
 * quantity x price in money (2 decimals). Whole quantities keep the plain
 * round2 maths; fractional ones drop float noise first, so 2.5 x 19.99 is
 * 49.98 and not 49.97.
 */
export function lineAmount(qty, price) {
    const q = Number(qty) || 0;
    const p = Number(price) || 0;
    if (Number.isInteger(q)) return round2(q * p);
    const cents = Number((roundQty(q) * p * 100).toPrecision(12));
    return Math.round(cents) / 100;
}

const DECIMALS_MESSAGE = "Quantity can have at most 3 decimal places";

function decimalsCheck(value, helpers) {
    if (!hasValidDecimals(value)) return helpers.error("qty.decimals");
    return value;
}

const messages = { "qty.decimals": DECIMALS_MESSAGE };

/** Positive quantity, at most 3 decimals. */
export const qty = () => joi.number().min(QTY_MIN).custom(decimalsCheck).messages(messages);

/** Quantity that may be 0 (received or counted quantity), at most 3 decimals. */
export const qtyOrZero = () => joi.number().min(0).custom(decimalsCheck).messages(messages);

/** Signed, non-zero change (stock correction), at most 3 decimals. */
export const qtySigned = () => joi.number().custom(decimalsCheck)
    .custom((value, helpers) => (Math.abs(value) < QTY_MIN ? helpers.error("any.invalid") : value))
    .messages({ ...messages, "any.invalid": "quantityChange must not be zero" });

/**
 * The unit rule (the item is only known in the service): a whole-unit item
 * (piece, bag, box) takes whole quantities only. 400 VALIDATION_ERROR with
 * errors[field].
 */
export function assertQtyForUnit(unit, value, { field = "quantity", itemName = null } = {}) {
    const n = Number(value);
    if (!hasValidDecimals(n)) {
        throw new AppError(400, DECIMALS_MESSAGE, { code: "VALIDATION_ERROR", field });
    }
    if (!unitAllowsDecimals(unit) && Math.abs(n - Math.round(n)) > 1e-9) {
        throw new AppError(
            400,
            `${itemName ? `"${itemName}" is counted` : "This item is counted"} in whole ${unit || "units"}: enter a whole number`,
            { code: "VALIDATION_ERROR", field }
        );
    }
}
