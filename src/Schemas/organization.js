import { clearCacheOnWrite, orgStatusCache } from "../utils/ttlCache.js";
import mongoose from "mongoose";

const organizationSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
    },
    isActive: {
        type: Boolean,
        default: true, // super admin can flip this to suspend a tenant
    },
    subscriptionPlan: {
        type: String,
        enum: ["free", "basic", "pro"],
        default: "free",
    },
    subscriptionStatus: {
        type: String,
        enum: ["trial", "active", "expired", "cancelled"],
        default: "trial",
    },
    maxBranches: {
        type: Number,
        default: 1, // free tier limit, for example
    },
    paidUntil: {
        type: Date,
        default: null,
        // Paid up to this date. Billing is handled by hand for now; nothing
        // is suspended automatically when it passes.
    },
    adjustmentApprovalLimit: {
        type: Number,
        default: 10000,
        min: 0,
        // Stock adjustments by non-owners whose value (|qty| × cost) is above
        // this amount wait for the owner's approval before stock changes.
    },
    setupSkippedSteps: {
        type: [{ type: String, enum: ["team", "firstSale"] }],
        default: [],
        // Optional setup steps the owner chose to skip for now
        // (see services/setupService.js). Required steps can't be skipped.
    },
    currency: {
        code: {
            type: String,
            default: "PKR",
            uppercase: true,
            trim: true,
        },
        symbol: {
            type: String,
            default: "Rs.",
            trim: true,
        },
    },
}, { timestamps: true });

clearCacheOnWrite(organizationSchema, orgStatusCache);

const Organization = mongoose.model("Organization", organizationSchema);
export default Organization;