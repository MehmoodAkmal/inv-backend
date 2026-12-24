import mongoose from "mongoose";

const branchSchema = new mongoose.Schema({
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
    },
    name: {
        type: String,
        required: true,
        trim: true,
    },
    address: {
        type: String,
        trim: true,
    },
    // Printed on receipts: mobile, landline or UAN, digits only. Optional: older branches have none.
    phone: {
        type: String,
        trim: true,
    },
    isActive: {
        type: Boolean,
        default: true, // soft-delete flag instead of hard delete
    },
    // Counted up by dayLockService.lockBranchCash. Never shown; no default.
    cashLock: { type: Number, select: false },
}, { timestamps: true });

// Compound index — most queries filter by tenant + active status together
branchSchema.index({ organizationId: 1, isActive: 1 });

const Branch = mongoose.model("Branch", branchSchema);
export default Branch;
