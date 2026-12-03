import mongoose from "mongoose";

const countLineSchema = new mongoose.Schema({
    itemId:   { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    itemName: { type: String, required: true, trim: true }, // snapshot
    countedQuantity:  { type: Number, default: null, min: 0 }, // null = not counted
    expectedQuantity: { type: Number, default: null },          // snapshot of stock at submit
    difference:       { type: Number, default: null },          // counted − expected (at submit)
    // Filled on approval:
    appliedChange: { type: Number, default: null },  // change actually applied (may be clamped)
    adjustmentId:  { type: mongoose.Schema.Types.ObjectId, ref: "StockAdjustment", default: null },
    resultNote:    { type: String, trim: true, default: null },
}, { _id: false });

const stockCountSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    categoryId:     { type: mongoose.Schema.Types.ObjectId, ref: "Category", default: null },
    status: {
        type: String,
        enum: ["draft", "submitted", "approved", "rejected"],
        default: "draft",
    },
    lines: [countLineSchema],
    note: { type: String, trim: true, default: null },

    createdBy:   { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    submittedAt: { type: Date, default: null },
    approvedBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt:  { type: Date, default: null },
    rejectedBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedAt:  { type: Date, default: null },
    rejectionReason: { type: String, trim: true, default: null },
}, { timestamps: true });

stockCountSchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });
stockCountSchema.index({ organizationId: 1, status: 1, createdAt: -1 });

const StockCount = mongoose.model("StockCount", stockCountSchema);
export default StockCount;
