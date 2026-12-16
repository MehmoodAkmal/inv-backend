/**
 * Backfill the subscription fields on existing organizations and print the
 * subscription report (subscription expiry release).
 *
 * Usage:  npm run backfill:subscriptions -- --dry-run     (only print the plan + report)
 *         npm run backfill:subscriptions                  (apply)
 *   A non-local database (e.g. Atlas) also needs --allow-remote, like the seed:
 *         npm run backfill:subscriptions -- --dry-run --allow-remote
 *         npm run backfill:subscriptions -- --allow-remote
 *
 * Take a backup first. Run it while SUBSCRIPTION_ENFORCE is still unset.
 *
 * Only orgs WITHOUT a stored subscriptionType are touched, and on them only
 * missing fields are set:
 *   subscriptionType   "paid" when paidUntil is set, else "unlimited"
 *                      (the same fallback the code already uses)
 *   subscriptionStart  Karachi midnight of the createdAt day (if missing)
 *   graceDays          3 (if missing)
 * Orgs that already have a type are never changed.
 *
 * Cost on Atlas M0: one find (small projection, lean, no `renewals`) and one
 * unordered bulkWrite with only the orgs that change. Each write is
 * compare-and-set on { subscriptionType: { $exists: false } }, so an org
 * edited in Super Admin meanwhile is left alone and a second run changes
 * nothing.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import Organization from "../Schemas/organization.js";
import { localMidnight } from "../utils/period.js";
import {
    DEFAULT_GRACE_DAYS, SUBSCRIPTION_STATUSES, karachiDay, subscriptionStatus, subscriptionType,
} from "../utils/subscription.js";
import { describeTarget } from "./backfillCategoryKeys.js";

export { describeTarget };

export const ORG_PROJECTION = Object.freeze({
    name: 1, isActive: 1, subscriptionType: 1, subscriptionStart: 1, paidUntil: 1, graceDays: 1, createdAt: 1,
});

const createdAtOf = (doc) => {
    const t = doc.createdAt ? new Date(doc.createdAt) : null;
    return t && !Number.isNaN(t.getTime()) ? t : doc._id.getTimestamp();
};

/**
 * Pure planner. Input: lean org rows (ORG_PROJECTION) and `now`.
 * Output:
 *   ops        bulkWrite operations (CAS on subscriptionType $exists:false)
 *   changes    [{ _id, name, set: { subscriptionType?, subscriptionStart?, graceDays? } }]
 *   unchanged  number of orgs left alone (already typed)
 *   byStatus   { active|due_soon|grace|expired|no_date|unlimited: [row] } as the
 *              orgs will be AFTER the backfill, row =
 *              { _id, name, type, isActive, paidUntil, graceEndsOn, daysLeft }
 *   wouldBlock rows that would be BLOCKED when SUBSCRIPTION_ENFORCE=true
 *              (status expired, active orgs only; suspended ones are blocked anyway)
 */
export function planSubscriptionBackfill(docs, now = new Date()) {
    const ops = [];
    const changes = [];
    let unchanged = 0;
    const byStatus = Object.fromEntries(SUBSCRIPTION_STATUSES.map((s) => [s, []]));

    for (const doc of docs) {
        let after = doc;
        if (doc.subscriptionType === undefined) {
            const set = { subscriptionType: subscriptionType(doc) };
            if (doc.subscriptionStart == null) {
                set.subscriptionStart = localMidnight(karachiDay(createdAtOf(doc)));
            }
            if (typeof doc.graceDays !== "number") set.graceDays = DEFAULT_GRACE_DAYS;
            changes.push({ _id: doc._id, name: doc.name, set });
            ops.push({
                updateOne: {
                    filter: { _id: doc._id, subscriptionType: { $exists: false } },
                    update: { $set: set },
                },
            });
            after = { ...doc, ...set };
        } else {
            unchanged += 1;
        }

        const s = subscriptionStatus(after, now);
        byStatus[s.status].push({
            _id: doc._id,
            name: doc.name,
            type: s.type,
            isActive: doc.isActive !== false,
            paidUntil: s.paidUntil,
            graceEndsOn: s.graceEndsOn,
            daysLeft: s.daysLeft,
        });
    }

    const wouldBlock = byStatus.expired.filter((r) => r.isActive);
    return { ops, changes, unchanged, byStatus, wouldBlock };
}

/** Reads every org once and applies the plan (unless dryRun). */
export async function backfillSubscriptions({ dryRun = false, model = Organization, now = new Date() } = {}) {
    const docs = await model.find({}, ORG_PROJECTION).lean();
    const plan = planSubscriptionBackfill(docs, now);
    let result = null;
    if (!dryRun && plan.ops.length) {
        result = await model.bulkWrite(plan.ops, { ordered: false });
    }
    return { total: docs.length, ...plan, result };
}

const STATUS_ORDER = ["expired", "grace", "due_soon", "no_date", "active", "unlimited"];

function printRow(r) {
    const dates = r.paidUntil ? `  paid until ${r.paidUntil}, grace ends ${r.graceEndsOn}` : "";
    console.log(`    ${r._id}  ${r.type.padEnd(9)} "${r.name}"${dates}${r.isActive ? "" : "  (suspended)"}`);
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("Set MONGODB_URI to the database to backfill. Nothing was changed.");
        process.exit(1);
    }
    const { host, dbName, isLocal } = describeTarget(uri);
    console.log(`Target: ${host} / ${dbName}${dryRun ? "  (dry run, nothing is written)" : ""}`);
    if (!isLocal && !process.argv.includes("--allow-remote")) {
        console.error("Not run: the target is not on this computer. Add --allow-remote only if you are sure (and have a backup).");
        process.exit(1);
    }

    await mongoose.connect(uri);
    try {
        const out = await backfillSubscriptions({ dryRun });
        console.log(`Organizations read: ${out.total}`);
        console.log(`Already have a type (left alone): ${out.unchanged}`);
        console.log(`${dryRun ? "Would set" : "Set"} missing fields on: ${out.changes.length}`);
        const typed = { paid: 0, unlimited: 0 };
        for (const c of out.changes) typed[c.set.subscriptionType] += 1;
        if (out.changes.length) console.log(`  as paid: ${typed.paid}, as unlimited: ${typed.unlimited}`);
        if (out.result) {
            console.log(`Modified: ${out.result.modifiedCount} (matched ${out.result.matchedCount})`);
        }

        console.log("\nSubscription status (after the backfill):");
        for (const status of STATUS_ORDER) {
            const rows = out.byStatus[status];
            console.log(`  ${status}: ${rows.length}`);
            if (status !== "active" && status !== "unlimited") rows.forEach(printRow);
        }

        console.log(`\nWould be BLOCKED when SUBSCRIPTION_ENFORCE=true: ${out.wouldBlock.length}`);
        out.wouldBlock.forEach(printRow);
        if (out.wouldBlock.length) {
            console.log("Renew or extend these in Super Admin before turning SUBSCRIPTION_ENFORCE on.");
        }
    } finally {
        await mongoose.disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("Backfill failed:", err.message);
        process.exit(1);
    });
}
