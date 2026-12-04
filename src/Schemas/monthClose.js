import mongoose from "mongoose";

/**
 * A closed month: the figures of one month frozen when the owner closed it.
 *
 * One document per branch (branchId set) plus one for the whole organization
 * (branchId null), all written in one transaction by POST /reports/month-close.
 * Reports that cover whole closed months read these figures instead of
 * recalculating, so a closed month never changes afterwards — corrections
 * dated inside a closed month (a backdated expense, a late salary) are NOT
 * added to it; they only show up in live reports of periods that are not
 * made of closed whole months.
 *
 * figures:
 *   totals      additive raw totals (see services/reportCore.js emptyTotals);
 *               quarters/years are built by summing these
 *   series      daily points [{ date, netSales, costOfGoods, saleCount }]
 *   summary     business-summary figures derived from totals (for reading)
 *   profitLoss  profit & loss figures derived from totals (for reading)
 *   moneyOwedAtClose  customer balances when the month was closed
 */
const monthCloseSchema = new mongoose.Schema({
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    year:     { type: Number, required: true, min: 2000, max: 2100 },
    month:    { type: Number, required: true, min: 1, max: 12 },
    monthKey: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ }, // "YYYY-MM"
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null }, // null = whole organization
    figures:  { type: mongoose.Schema.Types.Mixed, required: true },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    closedAt: { type: Date, required: true, default: Date.now },
}, { timestamps: true, minimize: false });

// One snapshot per month per branch (and one total, branchId null). Also the
// lookup index for reports: "snapshots of these months for this organization".
monthCloseSchema.index({ organizationId: 1, monthKey: 1, branchId: 1 }, { unique: true });

// ── Immutability guards (same as LedgerEntry) ──────────────────────────────
const IMMUTABLE_ERROR = "Closed months are immutable and cannot be modified or deleted.";

for (const hook of ["updateOne", "findOneAndUpdate", "updateMany", "replaceOne", "findOneAndReplace"]) {
    monthCloseSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
for (const hook of ["deleteOne", "findOneAndDelete", "deleteMany"]) {
    monthCloseSchema.pre(hook, function () {
        throw new Error(IMMUTABLE_ERROR);
    });
}
// doc.save() on an existing document is an update too ("validate" runs first).
for (const hook of ["validate", "save"]) {
    monthCloseSchema.pre(hook, function () {
        if (!this.isNew) throw new Error(IMMUTABLE_ERROR);
    });
}

const MonthClose = mongoose.model("MonthClose", monthCloseSchema);
export default MonthClose;
