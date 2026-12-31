import mongoose from "mongoose";
import bcrypt from "bcrypt";
import { clearCacheOnWrite, userTokenCache } from "../utils/ttlCache.js";
import { MIN_PASSWORD_LENGTH } from "../utils/password.js";

const HASH_ROUNDS = 10;

const userSchema = new mongoose.Schema({
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true,
    },
    password: {
        type: String,
        required: true,
        minLength: MIN_PASSWORD_LENGTH, // of the plain password: the hash is made after validation
        select: false,
    },
    role: {
        type: String,
        enum: ["superAdmin", "admin", "manager", "cashier"],
        default: "admin",
    },
    phone: {
        type: String,
        trim: true,
        default: null,
    },
    isActive: {
        type: Boolean,
        default: true, // soft-delete flag for staff accounts
    },
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null,
    },
    branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        default: null,
    },
    mustChangePassword: {
        type: Boolean,
        default: false, // set when the Smart Counter POS team hands out a temporary password
    },
    tokenVersion: {
        type: Number,
        default: 0, // only ever raised, with $inc: ends every session issued before (see authentication)
    },
}, { timestamps: true });

/** For an update that does not go through save(), which hashes by itself. */
export const hashPassword = (plain) => bcrypt.hash(plain, HASH_ROUNDS);

userSchema.pre("save", async function () {
    if (!this.isModified("password")) return;
    this.password = await hashPassword(this.password);
});

userSchema.methods.comparePassword = function (candidatePassword) {
    return bcrypt.compare(candidatePassword, this.password);
};

// The hash of a random value nobody kept. Same cost as HASH_ROUNDS, so checking
// it takes as long as checking a real password (test/loginLimits.test.js).
export const FAKE_PASSWORD_HASH = "$2b$10$Lfn/L/UnhY0LhKKA/eANCebyZhFrAmuJwiDHbvqVfcYnFcSQCV7su";

/** For an unknown email: the same work as a real check, always false. */
export const fakePasswordCheck = async (candidatePassword) => {
    await bcrypt.compare(candidatePassword, FAKE_PASSWORD_HASH);
    return false;
};

// Keeps the per-instance session check in authentication fresh after a change
clearCacheOnWrite(userSchema, userTokenCache);

const User = mongoose.model("User", userSchema);
export default User;