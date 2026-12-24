import { clearCacheOnWrite, orgStatusCache } from "../utils/ttlCache.js";
import mongoose from "mongoose";

const organizationSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true,
    },
    isActive: {
        type: Boolean,
        default: true, // super admin can flip this to suspend a tenant
    },
    subscriptionPlan: {
        type: String,
        enum: ["free", "basic", "pro"],
        default: "free",
    },
    subscriptionStatus: {
        type: String,
        enum: ["trial", "active", "expired", "cancelled"],
        default: "trial",
        // LEGACY, not used for access and hidden in the UI. Kept only so old
        // data is not lost. Access comes from subscriptionType + paidUntil
        // (see utils/subscription.js).
    },
    subscriptionType: {
        type: String,
        enum: ["trial", "paid", "unlimited"],
        // NO default on purpose: toggleOrganizationStatus does findById +
        // save, and a default would be written into old orgs then. A missing
        // type is read as "paid" when paidUntil is set, else "unlimited"
        // (utils/subscription.js subscriptionType / typeExpr), and
        // `npm run backfill:subscriptions` stores it once.
    },
    subscriptionStart: {
        type: Date,
        default: null,
        // Local (Karachi) midnight of the first day of the plan. Missing on
        // old orgs: the helpers fall back to createdAt.
    },
    graceDays: {
        type: Number,
        default: 3,
        min: 2,
        max: 5,
        validate: { validator: Number.isInteger, message: "graceDays must be a whole number" },
        // Days after the paid-until day during which the org still has full
        // access (status "grace"). Not used for "unlimited".
    },
    maxBranches: {
        type: Number,
        default: 1, // free tier limit, for example
    },
    paidUntil: {
        type: Date,
        default: null,
        // Last day of access before grace, for "trial" and "paid" (null for
        // "unlimited"). New writes store the END of the Karachi day
        // (endOfKarachiDay), but older rows may hold UTC midnight, so code
        // must always reason on the Karachi day: karachiDay(paidUntil).
        // Access runs to the end of paidUntil + graceDays (Karachi time);
        // blocking only happens when SUBSCRIPTION_ENFORCE=true.
    },
    renewals: {
        type: [{
            _id: false,
            at: { type: Date, required: true },
            by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            months: { type: Number, required: true },
            from: { type: Date, default: null }, // paidUntil before the renewal
            to: { type: Date, required: true },  // paidUntil after it
        }],
        // Absent until the first renewal (keeps old docs untouched and small).
        // Written only by the renew endpoint with $push + $slice: -24, so at
        // most the last 24 are kept. Never select it in the auth middleware.
        default: undefined,
    },
    adjustmentApprovalLimit: {
        type: Number,
        default: 10000,
        min: 0,
        // Stock adjustments by non-owners whose value (|qty| × cost) is above
        // this amount wait for the owner's approval before stock changes.
    },
    // Highest discount (percent of the sale subtotal) a manager / cashier may
    // give. Optional with NO default on purpose: when absent the code uses 10
    // and 5 (services/discountRules.js), so old shops need no backfill. The
    // owner has no limit.
    discountLimitManager: { type: Number, min: 0, max: 100 },
    discountLimitCashier: { type: Number, min: 0, max: 100 },
    // Do the branches share customers for credit sales and payments? ABSENT means
    // yes, so old shops need no backfill (services/customerSharingService.js).
    shareCustomers: { type: Boolean },
    // Features the client may use (plans/staff-access-and-features.md).
    // ABSENT means everything; [] means core only. default: undefined on
    // purpose: toggleOrganizationStatus does findById + save, and an array
    // default would write [] into old orgs and hide every feature. No enum, so
    // removing a key later never breaks a save (Joi validates the keys).
    enabledFeatures: { type: [String], default: undefined },
    setupSkippedSteps: {
        type: [{ type: String, enum: ["team", "firstSale"] }],
        default: [],
        // Optional setup steps the owner chose to skip for now
        // (see services/setupService.js). Required steps can't be skipped.
    },
    // General ledger go-live (plans/general-ledger-phase2.md). ABSENT means the
    // ledger is not started and nothing posts. Written once by the Start
    // endpoint with a compare-and-set on "ledger.startedAt" not existing.
    // Never select it in the auth middleware.
    ledger: {
        type: new mongoose.Schema({
            startedAt: { type: Date, required: true },
            startDate: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ }, // Karachi day of startedAt
            startedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            openingEntryId: { type: mongoose.Schema.Types.ObjectId, ref: "JournalEntry" },
            // Step 2c. Start has two phases (see services/ledger/openingService.js):
            // phase 1 sets the ledger with openingPending true, phase 2 writes the
            // opening entry and removes the flag. Absent = not pending.
            openingPending: { type: Boolean },
            // The Idempotency-Key of the Start request: a replay returns the same result.
            startKey: { type: String, maxlength: 100 },
        }, { _id: false }),
        default: undefined,
    },
    currency: {
        code: {
            type: String,
            default: "PKR",
            uppercase: true,
            trim: true,
        },
        symbol: {
            type: String,
            default: "Rs.",
            trim: true,
        },
    },
}, { timestamps: true });

clearCacheOnWrite(organizationSchema, orgStatusCache);

const Organization = mongoose.model("Organization", organizationSchema);
export default Organization;