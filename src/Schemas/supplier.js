import mongoose from "mongoose";

/**
 * A supplier the business buys stock from. Suppliers belong to the
 * organization (not to a branch): every branch can buy from them.
 *
 * currentBalance = what the business owes the supplier right now
 * (positive = we owe them, negative = we paid in advance). Changed only with
 * $inc by stock in (purchase) and supplier payments, always together with a
 * SupplierLedger entry in the same transaction.
 */
const supplierSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name:           { type: String, required: true, trim: true },
    phone:          { type: String, trim: true, default: null },
    address:        { type: String, trim: true, default: null },
    openingBalance: { type: Number, default: 0, min: 0 }, // owed when the supplier was added; never changed
    currentBalance: { type: Number, default: 0 },
    isActive:       { type: Boolean, default: true },
}, { timestamps: true });

supplierSchema.index({ organizationId: 1, name: 1 });
supplierSchema.index({ organizationId: 1, currentBalance: -1 });

const Supplier = mongoose.model("Supplier", supplierSchema);
export default Supplier;
