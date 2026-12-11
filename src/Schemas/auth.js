import mongoose from "mongoose";
import bcrypt from "bcrypt";
import { clearCacheOnWrite, userTokenCache } from "../utils/ttlCache.js";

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
        minLength: 6,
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
        default: false, // set when the Dukaan Plus team hands out a temporary password
    },
    tokenVersion: {
        type: Number,
        default: 0, // bumped to end every session issued before (see authentication)
    },
}, { timestamps: true });

userSchema.pre("save", async function () {
    if (!this.isModified("password")) return;
    this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = function (candidatePassword) {
    return bcrypt.compare(candidatePassword, this.password);
};

// Keeps the per-instance session check in authentication fresh after a reset
clearCacheOnWrite(userSchema, userTokenCache);

const User = mongoose.model("User", userSchema);
export default User;