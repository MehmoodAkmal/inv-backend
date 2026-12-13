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
 * difference   = countedCash − expectedCash (negative = cash short)
 *
 * One per branch per date; immutable once saved (same guards as MonthClose).
 */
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
