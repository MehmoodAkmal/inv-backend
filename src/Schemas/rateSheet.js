import mongoose from "mongoose";

/**
 * RateSheet: the daily rates saved in one go (plans/daily-rates.md section 2).
 * One document per save, not one per product. The current rate is
 * Item.sellingPrice; this is only its history, read by GET /rates/history and
 * by the price check of offline sales.
 *
 *   day          the business-local day "YYYY-MM-DD" (Asia/Karachi) of the save
 *   lines        one per product that was set or kept:
 *     itemName     copy of the product's name, so an old sheet never changes
 *     rate         the new rate, rupees
 *     previousRate the rate before this save; null for a new product.
 *                  rate === previousRate means "kept the same"
 *
 * - createdAt only, no updatedAt.
 * - Immutable: no update or delete paths (same guards as DayCloseChange).
 */
const DAY_FORMAT = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const RATE_SHEET_MAX_LINES = 1000;

const lineSchema = new mongoose.Schema({
    itemId:       { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    itemName:     { type: String, required: true, trim: true },
    rate:         { type: Number, required: true, min: 0 },
    previousRate: { type: Number, default: null, min: 0 },
}, { _id: false });

const rateSheetSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    day: {
        type: String,
        required: true,
        match: [DAY_FORMAT, "day must be in YYYY-MM-DD format"],
    },
    lines: {
        type: [lineSchema],
        validate: {
            validator: (lines) => lines.length >= 1 && lines.length <= RATE_SHEET_MAX_LINES,
            message: `lines: a rate sheet has 1 to ${RATE_SHEET_MAX_LINES} lines`,
        },
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

// History, newest first; and the sheets since an offline sale, oldest first.
rateSheetSchema.index({ organizationId: 1, createdAt: -1 });

const IMMUTABLE_ERROR = "RateSheet records are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    rateSheetSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    rateSheetSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["validate", "save"]) {
    rateSheetSchema.pre(hook, function () {
        if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    });
}

const RateSheet = mongoose.model("RateSheet", rateSheetSchema);
export default RateSheet;
