import mongoose from "mongoose";

// Batches the sent stock was taken from (FIFO), with their cost. The
// receiving branch gets new batches at these same costs.
const allocationSchema = new mongoose.Schema({
    batchId:     { type: mongoose.Schema.Types.ObjectId, ref: "StockBatch" },
    batchNumber: { type: String },
    quantity:    { type: Number, required: true },
    costPrice:   { type: Number, required: true },
    // Exact cost taken from the lot, in rupees, as on Sale. The lot made on
    // receive or cancel is worth this much. Absent on older transfers.
    value:       { type: Number, min: 0 },
}, { _id: false });

const transferLineSchema = new mongoose.Schema({
    itemId:   { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    itemName: { type: String, required: true, trim: true }, // snapshot
    quantity: { type: Number, required: true, min: 0.001 }, // sent
    costValue: { type: Number, required: true, min: 0 },    // FIFO cost of the sent units
    batchAllocations: [allocationSchema],
    // Set on receive:
    receivedQuantity:  { type: Number, default: null, min: 0 },
    shortfallQuantity: { type: Number, default: 0, min: 0 },  // sent − received
    shortfallValue:    { type: Number, default: 0, min: 0 },  // cost of the missing units
}, { _id: true });

const stockTransferSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    transferNumber: { type: String, required: true, trim: true },
    fromBranchId:   { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    toBranchId:     { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    status: {
        type: String,
        enum: ["sent", "received", "cancelled"],
        default: "sent",
        // sent      — stock has left the sending branch and is in transit
        //             (it belongs to no branch while in transit)
        // received  — the receiving branch has booked it in
        // cancelled — stock returned to the sending branch
    },
    items: {
        type: [transferLineSchema],
        validate: {
            validator: (arr) => Array.isArray(arr) && arr.length > 0,
            message: "A transfer must contain at least one item",
        },
    },
    totalQuantity:          { type: Number, required: true },
    totalValue:             { type: Number, required: true }, // cost value sent
    totalReceivedQuantity:  { type: Number, default: null },
    totalShortfallQuantity: { type: Number, default: 0 },
    totalShortfallValue:    { type: Number, default: 0 },

    note:        { type: String, trim: true, default: null },
    sentBy:      { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    sentAt:      { type: Date, default: Date.now },
    receivedBy:  { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    receivedAt:  { type: Date, default: null },
    receiveNote: { type: String, trim: true, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, trim: true, default: null },

    clientRequestId: {
        type: String,
        trim: true,
        // From the Idempotency-Key header: a retried send returns the original transfer.
    },
    // Fingerprint of the details sent with the key (utils/requestKey.js). Older records have none.
    clientRequestHash: { type: String, select: false },
}, { timestamps: true });

stockTransferSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);
stockTransferSchema.index({ organizationId: 1, fromBranchId: 1, createdAt: -1 });
stockTransferSchema.index({ organizationId: 1, toBranchId: 1, createdAt: -1 });
stockTransferSchema.index({ organizationId: 1, status: 1, createdAt: -1 });
// Legacy P&L transfer shortfall: received transfers by receivedAt.
stockTransferSchema.index({ organizationId: 1, status: 1, receivedAt: 1 });

const StockTransfer = mongoose.model("StockTransfer", stockTransferSchema);
export default StockTransfer;
