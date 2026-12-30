import mongoose from "mongoose";
import { parseDateString } from "../utils/period.js";

/**
 * Purchase: one supplier bill, saved with all its lines at once
 * (plans/purchase-bills.md section 2). The stock itself lives in StockBatch
 * and what is owed in SupplierLedger; both keep this bill's _id as purchaseId.
 *
 * - Money is rupees. `total` is the sum of the lines' amounts and `paidAmount`
 *   the sum of their paid parts, checked to the paisa.
 * - `billDate` is the date printed on the bill, as text "YYYY-MM-DD". Stock,
 *   books and reports use createdAt.
 * - Never edited or deleted. Only an undo may change it, see guardUndo.
 * - createdAt only, no updatedAt.
 */

export const PURCHASE_MAX_LINES = 100;
export const BILL_NUMBER_MAX = 50;
export const PURCHASE_NOTE_MAX = 500;

/**
 * How two bill numbers are compared: letters and digits only, of any script, in
 * upper case. "INV 4521", "INV-4521" and "inv4521" are one bill. null when
 * nothing is left ("", "---").
 */
export const billNumberKeyOf = (billNumber) => String(billNumber ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toUpperCase() || null;

const { ObjectId } = mongoose.Schema.Types;
const paisa = (rupees) => Math.round(Number(rupees) * 100);

const isRealDate = (text) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    try {
        return Boolean(parseDateString(text));
    } catch {
        return false;
    }
};

const lineSchema = new mongoose.Schema({
    itemId: { type: ObjectId, ref: "Item", required: true },
    // Copies of the product's name and unit, so an old bill never changes.
    name: { type: String, required: true, trim: true },
    unit: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 0.001 },
    costPrice: { type: Number, required: true, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    // Bought in bags: what was typed, with copies of the product's pack.
    // quantity and costPrice stay per unit. Absent on a line typed in units.
    packs: { type: Number, min: 1, validate: { validator: Number.isInteger, message: "packs must be a whole number" } },
    packName: { type: String, trim: true },
    packSize: { type: Number, min: 0.001 },
    packCost: { type: Number, min: 0 },
    // This line's share of paidAmount.
    paid: { type: Number, default: 0, min: 0 },
    batchId: { type: ObjectId, ref: "StockBatch", required: true },
}, { _id: false });

const undoSchema = new mongoose.Schema({
    at: { type: Date, required: true },
    by: { type: ObjectId, ref: "User", required: true },
    reason: { type: String, required: true, trim: true },
    value: { type: Number, required: true, min: 0 },
    // The Idempotency-Key of the undo: looked up inside its own bill, so it needs no index.
    clientRequestId: { type: String, trim: true, maxlength: 100 },
    clientRequestHash: { type: String, select: false },
}, { _id: false });

const purchaseSchema = new mongoose.Schema({
    organizationId: { type: ObjectId, ref: "Organization", required: true },
    branchId: { type: ObjectId, ref: "Branch", required: true },
    supplierId: { type: ObjectId, ref: "Supplier", default: null }, // null = bought without a supplier
    billNumber: { type: String, trim: true, maxlength: BILL_NUMBER_MAX }, // as typed
    // Made from billNumber on save, never set by hand. Absent when it has no letter or digit.
    billNumberKey: { type: String },
    billDate: {
        type: String,
        default: null,
        validate: { validator: (v) => v === null || isRealDate(v), message: "billDate must be a real date, YYYY-MM-DD" },
    },
    note: { type: String, trim: true, maxlength: PURCHASE_NOTE_MAX, default: null },
    lines: {
        type: [lineSchema],
        validate: {
            validator: (lines) => lines.length >= 1 && lines.length <= PURCHASE_MAX_LINES,
            message: `lines: a bill has 1 to ${PURCHASE_MAX_LINES} lines`,
        },
    },
    total: { type: Number, required: true, min: 0 },
    paidAmount: { type: Number, default: 0, min: 0 },
    // As on StockBatch: absent = the branch's cash drawer (or nothing paid).
    paidFromAccountId: { type: ObjectId, ref: "Account" },
    // Value taken back so far by every undo, of one line or of the whole bill.
    reversedValue: { type: Number, default: 0, min: 0 },
    // Set once, by the undo of the whole bill. Absent = never undone as a whole.
    undo: { type: undoSchema },
    createdBy: { type: ObjectId, ref: "User", required: true },
    // Idempotency-Key of POST /purchases and a fingerprint of what was asked for (utils/requestKey.js).
    clientRequestId: { type: String, trim: true, maxlength: 100 },
    clientRequestHash: { type: String, select: false },
}, { timestamps: { createdAt: true, updatedAt: false } });

// One bill per Idempotency-Key per organization. Query it with byKey().
purchaseSchema.index(
    { organizationId: 1, clientRequestId: 1 },
    { unique: true, partialFilterExpression: { clientRequestId: { $type: "string" } } }
);
// "Already entered" and search by number. Query it with utils/purchaseQueries.js.
purchaseSchema.index(
    { organizationId: 1, billNumberKey: 1, supplierId: 1 },
    { partialFilterExpression: { billNumberKey: { $type: "string" } } }
);
// Bills of the shop and of one supplier, newest first. Sort by createdAt alone (BILL_SORT).
// branchId comes last, so a branch with few bills is found without loading those of the others.
purchaseSchema.index({ organizationId: 1, createdAt: -1, branchId: 1 });
purchaseSchema.index({ organizationId: 1, supplierId: 1, createdAt: -1 });

const IMMUTABLE_ERROR = "Purchase records are immutable except for an undo, and cannot be deleted.";

purchaseSchema.pre("validate", function checkBill() {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    this.billNumber = this.billNumber || undefined;
    this.billNumberKey = billNumberKeyOf(this.billNumber) ?? undefined;

    const sum = (field) => this.lines.reduce((s, l) => s + paisa(l[field]), 0);
    if (sum("amount") !== paisa(this.total)) throw new Error("Purchase: total is not the sum of the lines");
    if (sum("paid") !== paisa(this.paidAmount)) throw new Error("Purchase: paidAmount is not the sum of the lines");
    if (this.lines.some((l) => paisa(l.paid) > paisa(l.amount))) throw new Error("Purchase: a line is paid more than its amount");
    if (this.paidAmount > 0 && !this.supplierId) throw new Error("Purchase: paidAmount needs a supplier");
    if (new Set(this.lines.map((l) => String(l.itemId))).size !== this.lines.length) {
        throw new Error("Purchase: each product once per bill");
    }
});
purchaseSchema.pre("save", function () {
    if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
});

/**
 * The only allowed updates, both by an undo:
 *   $inc: { reversedValue }
 *   $set: { undo }, only with undo: null in the filter, so it is set once
 */
function guardUndo() {
    const update = this.getUpdate() ?? {};
    const only = (operator, field) => Object.keys(update[operator] ?? {}).every((k) => k === field);
    const ok = !Array.isArray(update)
        && Object.keys(update).every((k) => k === "$inc" || k === "$set")
        && only("$inc", "reversedValue") && only("$set", "undo")
        && (!update.$set || this.getFilter().undo === null)
        && !this.getOptions().upsert;
    if (!ok) throw new Error(IMMUTABLE_ERROR);
}
for (const hook of ["updateOne", "findOneAndUpdate"]) purchaseSchema.pre(hook, guardUndo);
for (const hook of ["updateMany", "replaceOne", "findOneAndReplace", "deleteOne", "findOneAndDelete", "deleteMany"]) {
    purchaseSchema.pre(hook, function () { throw new Error(IMMUTABLE_ERROR); });
}

const Purchase = mongoose.model("Purchase", purchaseSchema);
export default Purchase;
