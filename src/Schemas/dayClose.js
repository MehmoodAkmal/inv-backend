import mongoose from "mongoose";

/**
 * A closed day: the cash drawer of one branch counted at the end of one
 * business-local day ("YYYY-MM-DD" in BUSINESS_TIMEZONE).
 *
 * expectedCash = breakdown.cashSales − breakdown.cashRefunds + breakdown.customerPaymentsCash
 *              − breakdown.expensesPaid − breakdown.supplierPayments − breakdown.salaryPayments
 *              + breakdown.movesIn − breakdown.movesOut (Phase 5b; absent on older closes)
 *              − breakdown.paymentsUndone (absent on older closes)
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
 * One per branch per date; immutable once saved (same guards as MonthClose),
 * except for the owner-approval workflow (Step C), see WORKFLOW below.
 *
 * Approval (Step C): status pending | approved | rejected. Closes saved before
 * Step C have no status and count as approved. There is no default, so the
 * service always sets status on new closes. A rejected close is sent back:
 * the old figures are pushed into attempts[] and the same document is
 * re-closed with new figures (the unique {organizationId, branchId, date}
 * index is unchanged, so there is still one close per branch per day).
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

/**
 * One sent-back attempt: a snapshot of the figures and the decision taken on
 * them, pushed when a rejected close is closed again. Loose types (Mixed) for
 * the nested parts so a snapshot is stored exactly as it was.
 */
const attemptSchema = new mongoose.Schema({
    expectedCash:     { type: Number },
    countedCash:      { type: Number },
    difference:       { type: Number },
    breakdown:        { type: mongoose.Schema.Types.Mixed },
    detail:           { type: mongoose.Schema.Types.Mixed },
    expensesIncluded: { type: Boolean },
    openingCash:      { type: Number },
    openingFrom:      { type: String },
    openingSuggested: { type: Number },
    leftInDrawer:     { type: Number },
    handedOver:       { type: Number },
    handedToAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    denominations:    { type: mongoose.Schema.Types.Mixed },
    note:             { type: String },
    closedBy:         { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    closedAt:         { type: Date },
    status:           { type: String, enum: ["pending", "approved", "rejected"] },
    decidedBy:        { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    decidedAt:        { type: Date },
    decisionNote:     { type: String, trim: true },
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
        // Owner money moves into / out of the drawer (Phase 5b). No default: older closes stay without.
        movesIn:              { type: Number },
        movesOut:             { type: Number },
        // Customer payments undone that day, whenever they were made (money out). No default: older closes stay without.
        paymentsUndone:       { type: Number },
        // Money accounts (General ledger Phase 1): amounts that went to a
        // non-drawer account (bank, JazzCash, ...). Shown only, never part
        // of expectedCash. No defaults: older closes stay without it.
        notInDrawer: {
            sales:            { type: Number },
            customerPayments: { type: Number },
            refunds:          { type: Number },
            expenses:         { type: Number },
            supplierPayments: { type: Number },
            salary:           { type: Number },
            paymentsUndone:   { type: Number },
        },
    },
    expensesIncluded: { type: Boolean, default: false },
    // Opening cash and handover (Step B). New closes get null when not
    // given; closes saved before Step B stay without these fields, even
    // when read back through Mongoose (see newOnlyNull).
    openingCash:  { type: Number, min: 0, default: newOnlyNull },
    openingFrom:  { type: String, match: /^\d{4}-\d{2}-\d{2}$/, default: newOnlyNull }, // date of the close the suggestion came from
    openingSuggested: { type: Number, min: 0, default: newOnlyNull }, // what the app suggested as opening cash; null = nothing to suggest
    leftInDrawer: { type: Number, min: 0, default: newOnlyNull },
    handedOver:   { type: Number, default: newOnlyNull }, // countedCash − leftInDrawer
    // General ledger Phase 2c: the money account the handed-over cash went to.
    // Absent or null = "Cash with owner". No default, so older closes stay
    // without it. Only meaningful when handedOver > 0 (the service enforces it).
    handedToAccountId: { type: mongoose.Schema.Types.ObjectId, ref: "Account" },
    denominations: { type: denominationsSchema, default: undefined }, // only when the note counter was used
    // counts and split of the figures above (Mixed: keeps e.g. notInDrawerCount as given)
    detail:   { type: mongoose.Schema.Types.Mixed, default: undefined },
    note:     { type: String, trim: true, default: null },
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    closedAt: { type: Date, required: true, default: Date.now },
    // Owner approval (Step C). No defaults: closes saved before Step C stay
    // without these fields (missing status = approved).
    status:       { type: String, enum: ["pending", "approved", "rejected"] },
    decidedBy:    { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    decidedAt:    { type: Date },
    decisionNote: { type: String, trim: true },
    attempts:     { type: [attemptSchema], default: undefined }, // sent-back attempts, oldest first
}, { timestamps: true });

// One close per branch per day. Also serves the previous-close lookup and
// the late-sale check exists({org, branch, date, status: {$ne: "rejected"}}).
dayCloseSchema.index({ organizationId: 1, branchId: 1, date: 1 }, { unique: true });
// Owner's "waiting for approval" list. Partial: only pending closes are
// indexed, so the index stays tiny (approved / old closes are not in it).
dayCloseSchema.index(
    { organizationId: 1, status: 1 },
    { partialFilterExpression: { status: "pending" } }
);

const IMMUTABLE_ERROR = "Closed days are immutable and cannot be modified or deleted.";

/**
 * WORKFLOW: the only way to change a saved close.
 *
 *   DayClose.updateOne(
 *       { _id, status: "pending" },                        // compare-and-set
 *       { $set: { status: "approved", decidedBy, decidedAt, decisionNote } },
 *       { dayCloseWorkflow: true, session },
 *   )
 *
 * Rules (anything else throws IMMUTABLE_ERROR):
 *   - only updateOne / findOneAndUpdate, with the dayCloseWorkflow option;
 *   - the filter must target one close by _id; no upsert;
 *   - only $set (status, decision fields, FIGURE_FIELDS, updatedAt) and
 *     $push (attempts only: history is append-only, never $set);
 *   - update validators always run (status enum, min 0 and so on).
 * Deletes, replaces and updateMany are always blocked.
 */
const WORKFLOW_FIELDS = ["status", "decidedBy", "decidedAt", "decisionNote", "attempts"];
// Re-close after reject: the new figures replace the old ones (the old ones
// go into attempts[] first).
const FIGURE_FIELDS = [
    "countedCash", "expectedCash", "difference", "breakdown", "detail", "expensesIncluded",
    "openingCash", "openingFrom", "openingSuggested", "leftInDrawer", "handedOver", "handedToAccountId", "denominations", "note",
    "closedBy", "closedAt",
];
const SET_ALLOWED = new Set([...WORKFLOW_FIELDS.filter((f) => f !== "attempts"), ...FIGURE_FIELDS, "updatedAt"]);
const PUSH_ALLOWED = new Set(["attempts"]);

const rootOf = (path) => path.split(".")[0];

/** Throws unless this query is an allowed workflow update. */
function assertWorkflowUpdate(query) {
    const options = query.getOptions();
    if (options.dayCloseWorkflow !== true) throw new Error(IMMUTABLE_ERROR);
    if (options.upsert || options.overwrite) throw new Error(IMMUTABLE_ERROR);

    const filter = query.getFilter();
    if (!filter || filter._id == null) throw new Error(IMMUTABLE_ERROR);

    const update = query.getUpdate();
    if (!update || typeof update !== "object" || Array.isArray(update)) throw new Error(IMMUTABLE_ERROR);
    for (const [key, value] of Object.entries(update)) {
        let allowed;
        let fields;
        if (key === "$set") { allowed = SET_ALLOWED; fields = value; }
        else if (key === "$push") { allowed = PUSH_ALLOWED; fields = value; }
        else if (!key.startsWith("$")) { allowed = SET_ALLOWED; fields = { [key]: value }; } // Mongoose wraps bare fields in $set
        else throw new Error(IMMUTABLE_ERROR);
        if (!fields || typeof fields !== "object") throw new Error(IMMUTABLE_ERROR);
        for (const path of Object.keys(fields)) {
            if (path.startsWith("$") || !allowed.has(rootOf(path))) throw new Error(IMMUTABLE_ERROR);
        }
    }
    query.setOptions({ runValidators: true });
}

for (const hook of ["updateOne", "findOneAndUpdate"]) {
    dayCloseSchema.pre(hook, function () {
        assertWorkflowUpdate(this);
    });
}
for (const hook of ["updateMany", "replaceOne", "findOneAndReplace"]) {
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
