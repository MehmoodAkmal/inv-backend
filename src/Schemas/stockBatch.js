import mongoose from "mongoose";

const stockBatchSchema = new mongoose.Schema({
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
    },
    branchId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Branch",
        required: true,
    },
    itemId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Item",
        required: true,
    },
    batchNumber: {
        type: String,
        required: true,
        trim: true,
        uppercase: true,
    },
    costPrice: {
        type: Number,
        required: true,
        min: 0,
    },
    value: {
        type: Number,
        min: 0,
        // What the whole lot came in for, in rupees: the amount on the bill, in
        // the supplier's account and in the books, or what a transfer sent. Cost,
        // so hidden like costPrice. Absent on older and other lots: quantity x cost.
    },
    initialQuantity: {
        type: Number,
        required: true,
        min: 0.001,
    },
    remainingQuantity: {
        type: Number,
        required: true,
        min: 0,
    },
    status: {
        type: String,
        enum: ["active", "depleted"],
        default: "active",
    },
    supplierId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Supplier",
        default: null, // stock in (purchase) from a supplier
    },
    note: {
        type: String,
        trim: true,
        default: null,
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
    },
    paidFromAccountId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Account",
        // Stock in: the money account the paid part came from. Absent = the
        // branch's cash drawer (or nothing paid). No default.
    },
    purchaseId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Purchase",
        // The bill this lot came in on. Absent = not on a bill. No default, no
        // index: the bill holds the batchId of each of its lines.
    },
    clientRequestId: {
        type: String,
        trim: true,
        // Idempotency-Key of POST /stock/add. Optional, no default, no backfill.
    },
    clientRequestHash: {
        type: String,
        // Fingerprint of the request body saved with the key: the same key with
        // another body is refused (IDEMPOTENCY_KEY_REUSED).
    },
    // How much a wrong stock in took back, all undos together: received =
    // remaining + reversed + what went out. Absent = nothing.
    reversedQuantity: { type: Number, min: 0 },
    // What was taken back from a wrong stock in (services/stockReversalService.js),
    // oldest first. _id = its purchase_reversal movement. Absent when nothing was.
    // The Idempotency-Key is kept here: it is looked up inside its own lot.
    reversals: {
        type: [new mongoose.Schema({
            _id:       { type: mongoose.Schema.Types.ObjectId, required: true },
            quantity:  { type: Number, required: true, min: 0.001 },
            value:     { type: Number, required: true, min: 0 },
            reason:    { type: String, required: true, trim: true },
            createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
            createdAt: { type: Date, required: true },
            clientRequestId:   { type: String, trim: true },
            clientRequestHash: { type: String },
        })],
        default: undefined,
    },
}, { timestamps: true });

// Compound index for ultra-fast FIFO retrieval (oldest active batches first)
stockBatchSchema.index({
    organizationId: 1,
    branchId: 1,
    itemId: 1,
    status: 1,
    createdAt: 1,
});

// Index on batch number for quick lookups
stockBatchSchema.index({ organizationId: 1, batchNumber: 1 });

// One batch per Idempotency-Key per organization (partial: old batches have none).
stockBatchSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

const StockBatch = mongoose.model("StockBatch", stockBatchSchema);
export default StockBatch;
