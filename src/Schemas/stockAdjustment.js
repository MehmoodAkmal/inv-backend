import mongoose from "mongoose";

export const ADJUSTMENT_REASONS = [
    "damaged", "expired", "theft", "lost", "found", "count_correction", "other",
];

const stockAdjustmentSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    itemId:         { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    itemName:       { type: String, required: true, trim: true }, // snapshot

    quantityChange: {
        type: Number,
        required: true,
        // + adds stock, − removes stock. Never 0.
    },
    reason: { type: String, required: true, enum: ADJUSTMENT_REASONS },
    note:   { type: String, trim: true, default: null },

    status: {
        type: String,
        enum: ["pending", "applied", "rejected"],
        default: "applied",
        // pending  — waiting for the owner's approval; stock not changed yet
        // applied  — stock changed
        // rejected — owner refused; stock never changed
    },

    unitCost: { type: Number, required: true, min: 0 }, // item cost price when requested
    value:    { type: Number, required: true, min: 0 }, // |quantityChange| × unitCost (approval basis)

    // Filled when applied:
    costValue:        { type: Number, default: null }, // actual cost of the stock moved (FIFO for removals)
    previousQuantity: { type: Number, default: null },
    newQuantity:      { type: Number, default: null },
    batchAllocations: [{
        _id: false,
        batchId:     { type: mongoose.Schema.Types.ObjectId, ref: "StockBatch" },
        batchNumber: { type: String },
        quantity:    { type: Number, required: true },
        costPrice:   { type: Number, required: true },
    }],
    appliedAt: { type: Date, default: null },

    stockCountId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "StockCount",
        default: null, // set when created by an approved stock count
    },

    createdBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, trim: true, default: null },

    // Idempotency-Key of POST /stock/adjustments and a fingerprint of what was asked for
    // (utils/requestKey.js). Optional, no default, no backfill.
    clientRequestId:   { type: String, trim: true },
    clientRequestHash: { type: String, select: false },
}, { timestamps: true });

stockAdjustmentSchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });
stockAdjustmentSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
// Legacy P&L stock lost / found: applied adjustments of a branch by appliedAt.
stockAdjustmentSchema.index({ organizationId: 1, branchId: 1, status: 1, appliedAt: 1 });

// One correction per Idempotency-Key per organization (partial: most have none).
stockAdjustmentSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

const StockAdjustment = mongoose.model("StockAdjustment", stockAdjustmentSchema);
export default StockAdjustment;
