import mongoose from "mongoose";

// ── Sale line item (subdocument, not a separate collection) ───────────────
// Price and name fields are snapshots taken at the time of sale so that
// historical reports remain accurate even if the item is later renamed,
// repriced, or soft-deleted.
const saleItemSchema = new mongoose.Schema({
    itemId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Item",
        required: true,
    },
    itemName: {
        type: String,
        required: true,
        trim: true,
        // Snapshot — do not populate itemId for display; use this field instead.
    },
    quantity: {
        type: Number,
        required: true,
        min: 0.001, // kg and litre items can be sold in fractions (3 decimals)
    },
    sellingPrice: {
        type: Number,
        required: true,
        min: 0,
        // Actual price charged — may differ from Item.sellingPrice if a
        // per-sale discount or override was applied.
    },
    costPriceAtSale: {
        type: Number,
        required: true,
        min: 0,
        // Snapshot of Item.costPrice at time of sale.
        // Required for accurate gross-profit reporting; if only the current
        // Item.costPrice were used, historical reports would silently drift
        // whenever an item's cost is updated.
    },
    lineTotal: {
        type: Number,
        required: true,
        // quantity * sellingPrice — pre-computed and stored so aggregation
        // queries don't need to multiply on every read.
    },
    returnedQuantity: {
        type: Number,
        default: 0,
        min: 0,
        // Units of this line already returned (SaleReturn). Never above quantity.
    },
    listPrice: {
        type: Number,
        default: null,
        // Offline sales only: the product's price on the server when the sale
        // synced, stored when the counter charged a different price and the
        // seller had no right to change prices (sale flagged for review).
    },
    // Open-price products only (Item.openPrice). No defaults: other lines and
    // old sales store neither field.
    usualPrice:  { type: Number },  // the usual price when saved; absent = none
    lowestPrice: { type: Number },  // only when the line was sold below it
    // Sold by amount ("Rs 50 of sugar"): what was typed, and the line total.
    // Absent on every other line, so no default.
    amount: { type: Number, min: 0 },
    // Sold as whole bags at the bag price. packName and packSize are copies, so
    // an old sale never changes. quantity stays in the product's unit
    // (packs x packSize). Absent on every other line, so no defaults.
    packs:     { type: Number, min: 1, validate: { validator: Number.isInteger, message: "packs must be a whole number" } },
    packName:  { type: String, trim: true },
    packSize:  { type: Number, min: 0.001 },
    packPrice: { type: Number, min: 0 },
    shortQuantity: {
        type: Number,
        default: 0,
        min: 0,
        // Offline sales only: units sold at the counter while the branch had
        // no stock for them on the server. No stock or batch was taken for
        // these units (stock never goes below zero); they are costed at the
        // item's cost price and the sale is flagged for review.
    },
    batchAllocations: [{
        batchId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "StockBatch",
        },
        batchNumber: {
            type: String,
        },
        quantity: {
            type: Number,
            required: true,
        },
        costPrice: {
            type: Number,
            required: true,
        },
        // Exact cost taken from the lot, in rupees (its value before minus after).
        // Hidden like costPrice. Absent on older sales: quantity x costPrice.
        value: { type: Number, min: 0 },
    }],
}, { _id: true }); // keep _id on subdocs so line items can be referenced individually

// ── Sale document ─────────────────────────────────────────────────────────
const saleSchema = new mongoose.Schema({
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
    customerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Customer",
        default: null,
        // null = anonymous cash sale (no customer record required).
        // For credit sales this must be set so the ledger and balance can
        // be linked back to the customer.
    },
    paymentType: {
        type: String,
        required: true,
        enum: ["cash", "credit"],
    },
    items: {
        type: [saleItemSchema],
        validate: {
            validator: (arr) => Array.isArray(arr) && arr.length > 0,
            message:   "A sale must contain at least one item",
        },
    },
    subtotal: {
        type: Number,
        required: true,
        // Sum of all line totals before discount.
    },
    discount: {
        type: Number,
        default: 0,
        min: 0,
    },
    totalAmount: {
        type: Number,
        required: true,
        // subtotal - discount. The canonical amount the customer is charged.
    },
    amountPaid: {
        type: Number,
        required: true,
        default: 0,
        min: 0,
        // Cash sales: should equal totalAmount (full payment at point of sale).
        // Credit sales: may be 0 (fully on credit) or a partial upfront payment.
        // Further payments are recorded as LedgerEntry documents, not here.
    },
    balanceDue: {
        type: Number,
        default: 0,
        min: 0,
        // totalAmount - amountPaid at the time of sale creation.
        // For cash sales this will always be 0.
        // For credit sales this seeds the customer's running balance; subsequent
        // LedgerEntry records track payments and reduce Customer.currentBalance.
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
    },
    note: {
        type: String,
        trim: true,
        default: null,
    },
    returnStatus: {
        type: String,
        enum: ["none", "partial", "full"],
        default: "none",
    },
    returnedAmount: {
        type: Number,
        default: 0,
        min: 0,
        // Total refund value of all returns against this sale.
    },
    clientRequestId: {
        type: String,
        trim: true,
        // From the Idempotency-Key header. A retried or offline-synced request
        // with the same key returns the original sale instead of selling twice.
    },
    // Fingerprint of the details of an ONLINE sale with a key: the same key
    // with other details is refused (utils/requestKey.js). Offline and older
    // sales have none.
    clientRequestHash: { type: String, select: false },

    // ── Offline sales (Counter synced later) ──────────────────────────────
    // createdAt is when the sale really happened (body.soldAt), unless that
    // falls inside a closed month: then createdAt is the sync time and the
    // real time is kept in soldAtOriginal (see offlineNote).
    offline:        { type: Boolean, default: false },
    syncedAt:       { type: Date, default: null },   // when the server received it
    soldAtOriginal: { type: Date, default: null },
    offlineNote:    { type: String, trim: true, default: null },

    // Offline sales to check: sold more than the branch had (short_stock),
    // charged a price the seller may not set (price_changed), landed on a
    // day that was already closed (day_closed, see afterDayClose), broke a
    // discount rule (discount_high, below_cost), sold an open-price product
    // below its lowest price or at 0 (price_low), arrived more than 7 days
    // late (late_sync), was sold in a branch that is not the seller's own
    // (other_branch) or in a branch that is closed now (branch_closed), gave
    // credit to another branch's customer while the shop does not share
    // customers (other_branch_customer), or was made before a stock count that was already approved when it arrived
    // (sold_before_count, see countedItems).
    needsReview:  { type: Boolean, default: false },
    reviewReasons: {
        type: [{
            type: String,
            enum: [
                "short_stock", "price_changed", "day_closed", "discount_high", "below_cost",
                "late_sync", "other_branch", "branch_closed", "sold_before_count",
                "other_branch_customer", "price_low",
            ],
        }],
        default: undefined,
    },
    // Only with "sold_before_count": what the sale took from stock (never the
    // short part) of products counted after it was made. Can be empty.
    countedItems: {
        type: [{
            _id: false,
            itemId:    { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
            itemName:  { type: String, required: true, trim: true },
            quantity:  { type: Number, required: true },
            countedAt: { type: Date, required: true },
        }],
        default: undefined,
    },
    // True when the sale's business day already had a (not rejected) day
    // close at the branch. No default: normal sales don't store the field.
    afterDayClose: { type: Boolean },
    reviewStatus: {
        type: String,
        enum: ["pending", "stock_corrected", "accepted", "stock_put_back", null],
        default: null,
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, default: null },

    // ── Money account (General ledger Phase 1) ────────────────────────────
    // Where amountPaid went (Account with isMoney). Absent = the branch's
    // cash drawer. No defaults: old and drawer sales store neither field.
    // moneyAccountFallback: true on an OFFLINE sale whose chosen account was
    // invalid at sync, so the money was booked to the drawer instead (an
    // offline sale is never refused for this).
    moneyAccountId:       { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    moneyAccountFallback: { type: Boolean },
}, { timestamps: true });

// One sale per idempotency key per organization. Partial (not sparse): a
// compound sparse index would still index every sale by organizationId and
// make all key-less sales collide.
saleSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);

// Daily/range sales reports and branch-level listing — most frequent query
saleSchema.index({ organizationId: 1, branchId: 1, createdAt: -1 });

// Review queue: "offline sales that sold more than the branch had"
saleSchema.index(
    { organizationId: 1, branchId: 1, reviewStatus: 1, createdAt: -1 },
    { partialFilterExpression: { needsReview: true } }
);

// Customer statement view — "show all sales for customer X in this org"
saleSchema.index({ organizationId: 1, customerId: 1 });

const Sale = mongoose.model("Sale", saleSchema);
export default Sale;
