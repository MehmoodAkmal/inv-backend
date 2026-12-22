import joi from "joi";
import { AppError } from "./transaction.js";

/**
 * Pakistani mobile numbers (QA Phase 1 fixes, step B1, item 19).
 *
 * Spaces, dashes, dots and brackets are removed, then a leading +92, 0092 or
 * 92 is turned into 0. What is left must be "03" plus 9 digits (11 digits),
 * and that is what is stored: 03XXXXXXXXX. Landlines are not accepted.
 * An empty value is allowed (the field is optional everywhere).
 */

export const PHONE_MESSAGE = "Enter a valid mobile number, like 0300 1234567";

const NOISE = /[\s\-().[\]]/g;
const PK_MOBILE = /^03\d{9}$/;

/** "03XXXXXXXXX" for a valid number, otherwise null. Empty input gives null. */
export function normalizePkMobile(raw) {
    if (raw === undefined || raw === null) return null;
    let s = String(raw).replace(NOISE, "");
    if (!s) return null;
    if (s.startsWith("+")) {
        // + is only allowed as the very first character, followed by 92.
        if (!s.startsWith("+92")) return null;
        s = `0${s.slice(3)}`;
    } else if (s.startsWith("0092")) {
        s = `0${s.slice(4)}`;
    } else if (s.startsWith("92") && s.length === 12) {
        s = `0${s.slice(2)}`;
    }
    return PK_MOBILE.test(s) ? s : null;
}

/** True when the value is empty (undefined, null, "" or only noise). */
export const isEmptyPhone = (raw) => raw === undefined || raw === null || String(raw).trim() === "";

/**
 * Joi rule for a CREATE body: empty is allowed, anything else must be a valid
 * mobile number and is replaced by its normalized form. `max` limits the raw
 * text (its message stays the usual joi one, and comes first).
 */
export function phone({ max = 20 } = {}) {
    return joi.string().max(max).trim().allow("", null).optional().custom((value, helpers) => {
        if (isEmptyPhone(value)) return value;
        const normalized = normalizePkMobile(value);
        return normalized ?? helpers.message({ custom: PHONE_MESSAGE });
    });
}

/** Joi rule for an UPDATE body: only the length is checked here, the service
 *  calls `resolvePhoneUpdate` because only it knows the stored value. */
export const phoneOnUpdate = ({ max = 20 } = {}) => joi.string().max(max).trim().allow("", null).optional();

/**
 * Update rule: the number is checked only when it changed, so an old, badly
 * typed number never blocks another edit. Returns what to store:
 *   undefined  field not sent, or unchanged       (leave the stored value)
 *   null       cleared
 *   "03..."    a new valid number, normalized
 * Throws 400 VALIDATION_ERROR on `phone` for a changed, invalid number.
 */
export function resolvePhoneUpdate(oldPhone, sent, field = "phone") {
    if (sent === undefined) return undefined;
    if (isEmptyPhone(sent)) return isEmptyPhone(oldPhone) ? undefined : null;
    const text = String(sent).trim();
    if (!isEmptyPhone(oldPhone) && text === String(oldPhone).trim()) return undefined;
    const normalized = normalizePkMobile(text);
    if (!normalized) throw new AppError(400, PHONE_MESSAGE, { code: "VALIDATION_ERROR", field });
    return normalized === oldPhone ? undefined : normalized;
}

/** Digits only, for comparing numbers that may be stored in different styles. */
export function phoneKey(raw) {
    if (isEmptyPhone(raw)) return "";
    return normalizePkMobile(raw) ?? String(raw).replace(/\D/g, "");
}
