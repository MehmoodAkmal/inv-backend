import { generateTemporaryPassword } from "../utils/password.js";
import { clearLoginTries } from "./loginLimitService.js";

/**
 * Give `user` (a loaded document) a new temporary password that must be
 * changed at the next sign-in, end every session they have open (tokenVersion
 * is part of each token; see middleware/authentication.js) and forget their
 * wrong sign-in tries. Returns the plain password: show it once, never log it.
 */
export async function giveTemporaryPassword(user) {
    const temporaryPassword = generateTemporaryPassword();
    user.password = temporaryPassword; // plain — pre-save hook hashes it
    user.mustChangePassword = true;
    // $inc, not a number worked out here: a password or branch change at the same
    // moment raises it too, and its new token must not survive this reset
    user.$inc("tokenVersion", 1);
    await user.save();
    await clearLoginTries(user.email);
    return temporaryPassword;
}
