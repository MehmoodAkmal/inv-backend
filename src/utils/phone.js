import joi from "joi";
import { AppError } from "./transaction.js";

/**
 * Pakistani mobile numbers (QA Phase 1 fixes, step B1, item 19).
 *
 * Spaces, dashes, dots and brackets are removed, then a leading +92, 0092 or
 * 92 is turned into 0. What is left must be "03" plus 9 digits (11 digits),
 * and that is what is stored: 03XXXXXXXXX. Landlines are not accepted, except
 * for a branch (BRANCH_PHONE below): that number is only printed on receipts.
 * An empty value is allowed (the field is optional everywhere).
 */

export const PHONE_MESSAGE = "Enter a valid mobile number, like 0300 1234567";

const NOISE = /[\s\-().[\]]/g;
const PK_MOBILE = /^03\d{9}$/;
// 0, area code (never starts with 1 or 3) and number: 10 or 11 digits.
// Karachi (021) and Lahore (042) numbers always have 8 digits, so 11.
const PK_LANDLINE = /^0(?:(?:21|42)\d{8}|(?!21|42)[24-9]\d{8,9})$/;
// 111 and 6 digits, with or without an area code in front.
const PK_UAN = /^(?:0[24-9]\d{1,2})?111\d{6}$/;

/** No spaces or dashes, and a leading +92, 0092 or 92 written as 0. */
const nationalForm = (raw) => String(raw ?? "").replace(NOISE, "").replace(/^(?:\+92|0092|92)/, "0");

/** "03XXXXXXXXX" for a valid number, otherwise null. Empty input gives null. */
export function normalizePkMobile(raw) {
    const s = nationalForm(raw);
    return PK_MOBILE.test(s) ? s : null;
}

/**
 * A mobile, landline or UAN number as its digits, otherwise null:
 * 03001234567, 04235761234, 021111222333, 111222333.
 */
export function normalizePkPhone(raw) {
    const s = nationalForm(raw).replace(/^0(?=111\d{6}$)/, ""); // +92 111 222 333
    return [PK_MOBILE, PK_LANDLINE, PK_UAN].some((form) => form.test(s)) ? s : null;
}

/** What a phone field accepts: customers, suppliers and staff, or a branch. */
const MOBILE = { normalize: normalizePkMobile, message: PHONE_MESSAGE };
export const BRANCH_PHONE = {
    normalize: normalizePkPhone,
    message: "Enter a valid mobile, landline or UAN number, like 0300 1234567, 042 35761234 or 111 222 333",
};

/** True when the value is empty (undefined, null, "" or only noise). */
export const isEmptyPhone = (raw) => raw === undefined || raw === null || String(raw).trim() === "";

/**
 * Joi rule for a CREATE body: empty is allowed, anything else must be a valid
 * number (`accept`) and is replaced by its normalized form. `max` limits the raw
 * text (its message stays the usual joi one, and comes first).
 */
export function phone({ max = 20, accept = MOBILE } = {}) {
    return joi.string().max(max).trim().allow("", null).optional().custom((value, helpers) => {
        if (isEmptyPhone(value)) return value;
        return accept.normalize(value) ?? helpers.message({ custom: accept.message });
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
 *   "03..."    a new valid number, normalized (`accept`: which numbers are valid)
 * Throws 400 VALIDATION_ERROR on `phone` for a changed, invalid number.
 */
export function resolvePhoneUpdate(oldPhone, sent, field = "phone", accept = MOBILE) {
    if (sent === undefined) return undefined;
    if (isEmptyPhone(sent)) return isEmptyPhone(oldPhone) ? undefined : null;
    const text = String(sent).trim();
    if (!isEmptyPhone(oldPhone) && text === String(oldPhone).trim()) return undefined;
    const normalized = accept.normalize(text);
    if (!normalized) throw new AppError(400, accept.message, { code: "VALIDATION_ERROR", field });
    return normalized === oldPhone ? undefined : normalized;
}

/** Digits only, for comparing numbers that may be stored in different styles. */
export function phoneKey(raw) {
    if (isEmptyPhone(raw)) return "";
    return normalizePkMobile(raw) ?? String(raw).replace(/\D/g, "");
}
