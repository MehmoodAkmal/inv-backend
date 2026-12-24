import mongoose from "mongoose";

const returnLineSchema = new mongoose.Schema({
    itemId:     { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    itemName:   { type: String, required: true, trim: true },
    saleLineId: { type: mongoose.Schema.Types.ObjectId, required: true }, // Sale.items[]._id
    quantity:   { type: Number, required: true, min: 0.001 },
    sellingPrice:  { type: Number, required: true, min: 0 },  // from the sale line
    grossAmount:   { type: Number, required: true },          // quantity × sellingPrice
    discountShare: { type: Number, default: 0 },              // proportional share of the sale discount
    refundAmount:  { type: Number, required: true },          // grossAmount − discountShare
    costValue:     { type: Number, required: true, min: 0 },  // cost of the returned units
    // New batches the returned units were booked into, at the sale's cost.
    batchAllocations: [{
        _id: false,
        batchId:     { type: mongoose.Schema.Types.ObjectId, ref: "StockBatch" },
        batchNumber: { type: String },
        quantity:    { type: Number, required: true },
        costPrice:   { type: Number, required: true },
    }],
}, { _id: true });

const saleReturnSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    saleId:         { type: mongoose.Schema.Types.ObjectId, ref: "Sale", required: true },
    customerId:     { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
    paymentType:    { type: String, enum: ["cash", "credit"], required: true }, // of the sale

    items: {
        type: [returnLineSchema],
        validate: {
            validator: (arr) => Array.isArray(arr) && arr.length > 0,
            message: "A return must contain at least one item",
        },
    },
    subtotal:      { type: Number, required: true }, // sum of grossAmount
    discountShare: { type: Number, default: 0 },
    totalRefund:   { type: Number, required: true }, // subtotal − discountShare
    totalCost:     { type: Number, required: true }, // cost of goods returned

    // How the refund was settled:
    creditApplied: { type: Number, default: 0 }, // taken off the customer's balance (credit sales)
    cashRefund:    { type: Number, default: 0 }, // paid back in cash (record only)

    reason:    { type: String, trim: true, default: null },
    // Machine code of the reason (damaged, wrongItem, notNeeded, expired, other). Optional, no default.
    reasonCode: { type: String, trim: true },
    // false = the goods did NOT go back on the shelf (damaged or expired): no stock lot, no
    // sale_return movement, the cost is a stock loss (writtenOffCost = totalCost). No default:
    // old returns have no field and count as restocked.
    restocked:      { type: Boolean },
    writtenOffCost: { type: Number, min: 0 },
    note:      { type: String, trim: true, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

    clientRequestId: { type: String, trim: true },
    // Fingerprint of the details sent with the key (utils/requestKey.js). Older records have none.
    clientRequestHash: { type: String, select: false },
    // true when saved after the branch's day was already closed (see
    // DayCloseChange). No default: old and normal returns stay without it.
    afterDayClose: { type: Boolean },
    // The money account cashRefund was paid from. Absent = the branch's cash
    // drawer. No default.
    refundAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
}, { timestamps: true });

saleReturnSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);
saleReturnSchema.index({ organizationId: 1, saleId: 1, createdAt: 1 });
saleReturnSchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });

const SaleReturn = mongoose.model("SaleReturn", saleReturnSchema);
export default SaleReturn;
