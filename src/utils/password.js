import crypto from "node:crypto";

/** For every password that is SET. Signing in still accepts old ones of 6. */
export const MIN_PASSWORD_LENGTH = 8;

// Letters and digits without the ones that are easy to misread when the
// password is typed from a WhatsApp message (0/O, 1/l/I).
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const ALPHABET = LETTERS + DIGITS;

/**
 * A random temporary password (12 characters by default) with at least one
 * letter and one digit. Uses crypto.randomInt, so it is not guessable.
 */
export function generateTemporaryPassword(length = 12) {
    for (;;) {
        let password = "";
        for (let i = 0; i < length; i += 1) {
            password += ALPHABET[crypto.randomInt(ALPHABET.length)];
        }
        if (/[A-Za-z]/.test(password) && /[0-9]/.test(password)) return password;
    }
}
