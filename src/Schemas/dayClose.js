import mongoose from "mongoose";

/**
 * A closed day: the cash drawer of one branch counted at the end of one
 * business-local day ("YYYY-MM-DD" in BUSINESS_TIMEZONE).
 *
 * expectedCash = breakdown.cashSales − breakdown.cashRefunds + breakdown.customerPaymentsCash
 *              − breakdown.expensesPaid − breakdown.supplierPayments − breakdown.salaryPayments
 *   (closes saved before money out was counted have no expensesPaid /
 *   supplierPayments / salaryPayments, expensesIncluded false and
 *   expensesPaidCash null; newer closes have expensesIncluded true and
 *   expensesPaidCash = expensesPaid)
 *   + openingCash on closes saved from Step B on (absent on older closes)
 * difference   = countedCash − expectedCash (negative = cash short)
 * handedOver   = countedCash − leftInDrawer (leftInDrawer seeds the next
 *   day's opening suggestion; previous close = latest date < D in the
 *   same org/branch, served by the unique {organizationId, branchId, date} index)
 *
 * One per branch per date; immutable once saved (same guards as MonthClose).
 */
/** Default null on new documents only, so old closes read back unchanged. */
function newOnlyNull() {
    return this.isNew ? null : undefined;
}

const noteCount = { type: Number, min: 0, validate: { validator: Number.isInteger, message: "Note count must be a whole number" } };

/** Note count from the cash counter: how many of each note, plus loose coins (rupees). */
const denominationsSchema = new mongoose.Schema({
    counts: {
        5000: noteCount, 1000: noteCount, 500: noteCount, 100: noteCount,
        50: noteCount, 20: noteCount, 10: noteCount,
    },
    coins: { type: Number, min: 0, default: 0 },
}, { _id: false });

const dayCloseSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    branchId:       { type: mongoose.Schema.Types.ObjectId, ref: "Branch", required: true },
    date:           { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    expectedCash:   { type: Number, required: true },
    countedCash:    { type: Number, required: true, min: 0 },
    difference:     { type: Number, required: true },
    breakdown: {
        cashSales:            { type: Number, default: 0 }, // cash sales + amounts paid up front on credit sales
        cashRefunds:          { type: Number, default: 0 }, // SaleReturn.cashRefund
        customerPaymentsCash: { type: Number, default: 0 }, // customer payments recorded at the branch (not at sale time)
        expensesPaidCash:     { type: Number, default: null }, // old field: null on old closes, = expensesPaid on new ones
        // Money out (absent on closes saved before it was counted; no default so they stay absent)
        expensesPaid:         { type: Number },
        supplierPayments:     { type: Number },
        salaryPayments:       { type: Number },
    },
    expensesIncluded: { type: Boolean, default: false },
    // Opening cash and handover (Step B). New closes get null when not
    // given; closes saved before Step B stay without these fields, even
    // when read back through Mongoose (see newOnlyNull).
    openingCash:  { type: Number, min: 0, default: newOnlyNull },
    openingFrom:  { type: String, match: /^\d{4}-\d{2}-\d{2}$/, default: newOnlyNull }, // date of the close the suggestion came from
    leftInDrawer: { type: Number, min: 0, default: newOnlyNull },
    handedOver:   { type: Number, default: newOnlyNull }, // countedCash − leftInDrawer
    denominations: { type: denominationsSchema, default: undefined }, // only when the note counter was used
    detail:   { type: mongoose.Schema.Types.Mixed, default: undefined }, // counts and split of the figures above
    note:     { type: String, trim: true, default: null },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    closedAt: { type: Date, required: true, default: Date.now },
}, { timestamps: true });

dayCloseSchema.index({ organizationId: 1, branchId: 1, date: 1 }, { unique: true });

const IMMUTABLE_ERROR = "Closed days are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    dayCloseSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    dayCloseSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["validate", "save"]) {
    dayCloseSchema.pre(hook, function () {
        if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    });
}

const DayClose = mongoose.model("DayClose", dayCloseSchema);
export default DayClose;
