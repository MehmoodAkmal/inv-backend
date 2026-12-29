import mongoose from "mongoose";

const itemSchema = new mongoose.Schema({
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
    },
    categoryId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Category",
        required: true,
    },
    name: {
        type: String,
        required: true,
        trim: true,
    },
    sku: {
        type: String,
        trim: true,
        uppercase: true, // stored in uppercase, e.g. "SEED-001"
    },
    barcode: {
        type: String,
        trim: true,
    },
    unit: {
        type: String,
        required: true,
        enum: ["kg", "bag", "piece", "litre", "box"],
        default: "piece",
    },
    costPrice: {
        type: Number,
        required: true,
        min: 0,
    },
    sellingPrice: {
        type: Number,
        required: true,
        min: 0,
        // NOTE — business rule hook point:
        // No schema-level constraint forces sellingPrice > costPrice because
        // a business may intentionally sell at a loss (clearance, spoilage, etc.).
        // A future "warn if selling below cost" rule should live in the controller
        // or a dedicated validation layer, not here, so it can be bypassed by
        // privileged roles (e.g. superAdmin) without touching the schema.
    },
    // "Rate changes daily" (tomatoes, chicken). Absent = fixed price, so no default.
    dailyRate: { type: Boolean },
    // "YYYY-MM-DD" in Pakistan: the day this rate was last set or kept.
    // Daily products only; the past rates are in RateSheet.
    rateDay: { type: String },
    // "Agreed with the customer": the seller types the price at the Counter.
    // Absent = not an open-price product, so no default. Never together with
    // dailyRate. sellingPrice is then the usual price; 0 = no usual price.
    openPrice: { type: Boolean },
    // Lowest price for staff. Open products only; absent = none.
    minPrice: { type: Number, min: 0 },
    reorderLevel: {
        type: Number,
        default: 0,
        min: 0, // used later for low-stock alerts: alert when stock <= reorderLevel
    },
    isActive: {
        type: Boolean,
        default: true, // soft-delete flag instead of hard delete
    },
    clientRequestId: {
        type: String,
        trim: true,
        select: false,
        // From the Idempotency-Key header on POST /items: a double click or a
        // retry returns the first product instead of creating it (and its
        // opening stock) twice.
    },
}, { timestamps: true });

// Compound index — primary access pattern is listing items by org + category
itemSchema.index({ organizationId: 1, categoryId: 1 });

// SKU and barcode are unique within an organization, but only when set.
// These must be partial indexes: a compound *sparse* index still indexes
// every item (organizationId is always present), so two items without a
// barcode collided and the second could not be saved.
// Existing databases: run `npm run migrate:indexes` once to replace the old indexes.
itemSchema.index(
    { organizationId: 1, sku: 1 },
    { unique: true, partialFilterExpression: { sku: { $type: "string" } } }
);
itemSchema.index(
    { organizationId: 1, barcode: 1 },
    { unique: true, partialFilterExpression: { barcode: { $type: "string" } } }
);
itemSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);
// The daily products of a shop, by name (GET /rates). Fixed products stay outside
// the index. A query must filter on dailyRate: true to use it.
itemSchema.index(
    { organizationId: 1, name: 1 },
    { partialFilterExpression: { dailyRate: true } }
);

// Pre-save hook — intentionally left with no sellingPrice > costPrice enforcement.
// If you want to emit a warning (not an error) in application logs when an item
// is saved below cost, add that logic here:
//
//   itemSchema.pre("save", function () {
//       if (this.sellingPrice < this.costPrice) {
//           console.warn(
//               `[Item] Selling below cost — item: ${this.name}, ` +
//               `cost: ${this.costPrice}, selling: ${this.sellingPrice}`
//           );
//       }
//   });
//
// To hard-block it instead, throw an error inside the hook.

const Item = mongoose.model("Item", itemSchema);
export default Item;
