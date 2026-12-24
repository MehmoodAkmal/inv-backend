import { escapeRegex } from "./escapeRegex.js";

/** Only digits and phone punctuation, e.g. "0300-123" or "+92 (300) 123". */
const LOOKS_LIKE_PHONE = /^[\d\s\-+().[\]]*$/;
const MAX_PHONE_DIGITS = 20;

/** The digits in order, with any spaces or dashes between them. */
const spaced = (digits) => digits.split("").join("\\D*");

/**
 * Pattern for a typed phone number, or null when the text is not one. The
 * digits match anywhere, however the stored number is spaced. A leading 0 or
 * 92 may also be written another way (0300 = +92 300 = 300), but then only at
 * the start of the stored number. "+92" and "0092" can only be the start.
 */
export function phonePattern(text) {
    const raw = String(text ?? "").trim();
    const digits = raw.replace(/\D/g, "");
    if (!digits || digits.length > MAX_PHONE_DIGITS || !LOOKS_LIKE_PHONE.test(raw)) return null;
    const national = digits.replace(/^(?:0092|92|0)/, "");
    const fromStart = `^\\D*(?:(?:0\\D*0\\D*)?9\\D*2\\D*|0\\D*)?${spaced(national)}`;
    if (/^(?:\+92|0092)/.test(raw.replace(/[^\d+]/g, ""))) return fromStart;
    const anywhere = spaced(digits);
    return !national || national === digits ? anywhere : `${anywhere}|${fromStart}`;
}

/** Mongo $or conditions: any part of the name, or the phone. Null for empty text. */
export function personSearch(search) {
    const text = String(search ?? "").trim();
    if (!text) return null;
    const or = [{ name: { $regex: escapeRegex(text), $options: "i" } }];
    const phone = phonePattern(text);
    if (phone) or.push({ phone: { $regex: phone } });
    return or;
}
