/**
 * Create the cash-drawer money account of every existing branch (General
 * ledger Phase 1, plans/general-ledger.md). New branches get theirs when
 * they are created; this covers branches made before the release.
 *
 * Usage:  npm run backfill:money-accounts -- --dry-run     (only print the plan)
 *         npm run backfill:money-accounts                  (apply)
 *   A non-local database (e.g. Atlas) also needs --allow-remote, like the seed:
 *         npm run backfill:money-accounts -- --dry-run --allow-remote
 *         npm run backfill:money-accounts -- --allow-remote
 *
 * Order on production: backup -> `npm run migrate:indexes` (dry run, then
 * real; it builds the unique { organizationId, systemKey } index) -> this
 * script (dry run, real run, dry run again: it must say 0 to create).
 *
 * Every branch gets one drawer, inactive branches included (their old sales
 * and day closes still belong to a drawer). Branches that already have one
 * are left alone; a drawer is never renamed or changed here.
 *
 * Cost on Atlas M0: one find on branches (small projection, lean), one
 * indexed find on accounts (the existing drawers, via the partial
 * { organizationId, systemKey } index) and at most one unordered bulkWrite
 * with only the missing drawers. Each write is an upsert on
 * { organizationId, systemKey } with $setOnInsert only, so it never
 * changes an existing drawer, a parallel createBranch cannot make a second
 * one (unique index), and a re-run writes nothing.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import Branch from "../Schemas/branch.js";
import Account, { drawerAccountDoc, drawerSystemKey } from "../Schemas/account.js";
import { describeTarget } from "./backfillCategoryKeys.js";

export { describeTarget };

export const BRANCH_PROJECTION = Object.freeze({ organizationId: 1, name: 1, isActive: 1 });

const pairKey = (organizationId, systemKey) => `${organizationId}\u0000${systemKey}`;

/**
 * Pure planner.
 * Input:  branches  lean rows { _id, organizationId, name, isActive? }
 *         existing  lean drawer accounts { organizationId, systemKey }
 *         now       timestamp written on new drawers
 * Output:
 *   ops        bulkWrite upserts, one per branch without a drawer
 *   create     [{ organizationId, branchId, name, isActive }] the branches that get one
 *   unchanged  number of branches that already have their drawer
 */
export function planMoneyAccountBackfill(branches, existing = [], now = new Date()) {
    const have = new Set(existing.map((a) => pairKey(a.organizationId, a.systemKey)));
    const planned = new Set();
    const ops = [];
    const create = [];
    let unchanged = 0;

    for (const b of branches) {
        const systemKey = drawerSystemKey(b._id);
        const key = pairKey(b.organizationId, systemKey);
        if (planned.has(key)) continue; // a branch listed twice is planned once
        planned.add(key);
        if (have.has(key)) { unchanged += 1; continue; }

        const doc = drawerAccountDoc({ organizationId: b.organizationId, branchId: b._id, branchName: b.name });
        ops.push({
            updateOne: {
                filter: { organizationId: b.organizationId, systemKey },
                update: { $setOnInsert: { ...doc, createdAt: now, updatedAt: now } },
                upsert: true,
                // Timestamps are in $setOnInsert: Mongoose must not add an
                // updatedAt $set, or a re-run would touch existing drawers.
                timestamps: false,
            },
        });
        create.push({ organizationId: b.organizationId, branchId: b._id, name: doc.name, isActive: b.isActive !== false });
    }
    return { ops, create, unchanged };
}

/** Reads branches and their existing drawers once, then writes the missing ones (unless dryRun). */
export async function backfillMoneyAccounts({
    dryRun = false, branchModel = Branch, accountModel = Account, now = new Date(),
} = {}) {
    const branches = await branchModel.find({}, BRANCH_PROJECTION).lean();
    let existing = [];
    if (branches.length) {
        const orgIds = [...new Map(branches.map((b) => [String(b.organizationId), b.organizationId])).values()];
        existing = await accountModel.find(
            { organizationId: { $in: orgIds }, systemKey: { $in: branches.map((b) => drawerSystemKey(b._id)) } },
            { organizationId: 1, systemKey: 1, _id: 0 },
        ).lean();
    }
    const plan = planMoneyAccountBackfill(branches, existing, now);
    let result = null;
    if (!dryRun && plan.ops.length) {
        result = await accountModel.bulkWrite(plan.ops, { ordered: false });
    }
    return { total: branches.length, ...plan, result };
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
        const out = await backfillMoneyAccounts({ dryRun });
        console.log(`Branches read: ${out.total}`);
        console.log(`Already have a cash drawer (left alone): ${out.unchanged}`);
        console.log(`${dryRun ? "Would create" : "Create"} cash drawers: ${out.create.length}`);
        for (const c of out.create) {
            console.log(`    org ${c.organizationId}  branch ${c.branchId}  "${c.name}"${c.isActive ? "" : "  (inactive branch)"}`);
        }
        if (out.result) {
            console.log(`Created: ${out.result.upsertedCount} (already there: ${out.result.matchedCount})`);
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
