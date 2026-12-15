/**
 * Backfill Category.nameKey on existing rows (category names release).
 *
 * Usage:  npm run backfill:category-keys -- --dry-run     (only print the plan)
 *         npm run backfill:category-keys                  (apply)
 *   A non-local database (e.g. Atlas) also needs --allow-remote, like the seed:
 *         npm run backfill:category-keys -- --dry-run --allow-remote
 *         npm run backfill:category-keys -- --allow-remote
 *
 * Run it BEFORE `npm run migrate:indexes`, after a backup.
 *
 * nameKey = name trimmed, spaces collapsed, lower-cased. Rows of one
 * organization whose names give the same key ("Seeds", "seeds ", "SEEDS")
 * collide. Nothing is merged or renamed: in each group only ONE row gets the
 * key (the active one, else the oldest); the others keep no key and are listed
 * so the owner can rename them in the app (a rename sets the key).
 *
 * Cost on Atlas M0: one find (small projection, lean) and one ordered
 * bulkWrite with only the rows that change. Each write is compare-and-set on
 * the name read, so a category renamed meanwhile is left alone. Safe to re-run:
 * a second run finds nothing to change.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import Category from "../Schemas/category.js";
import { categoryNameKey } from "../utils/categoryName.js";

const createdTime = (doc) => {
    const t = doc.createdAt ? new Date(doc.createdAt).getTime() : NaN;
    // Fall back to the ObjectId timestamp for rows without createdAt
    return Number.isFinite(t) ? t : doc._id.getTimestamp().getTime();
};

/** Winner first: active before inactive, then oldest, then smallest _id. */
function compareForKey(a, b) {
    const activeA = a.isActive !== false;
    const activeB = b.isActive !== false;
    if (activeA !== activeB) return activeA ? -1 : 1;
    const byTime = createdTime(a) - createdTime(b);
    if (byTime !== 0) return byTime;
    return String(a._id).localeCompare(String(b._id));
}

/**
 * Pure planner. Input: category rows { _id, organizationId, name, nameKey?,
 * isActive?, createdAt? }. Output:
 *   ops        - bulkWrite operations: all $unset first, then all $set (so an
 *                ordered run never makes two rows hold one key at once)
 *   set        - [{ _id, nameKey }] rows that get (or change) their key
 *   unset      - [{ _id, name }] rows that lose a key they should not hold
 *   collisions - [{ organizationId, nameKey, kept: { _id, name, isActive },
 *                   others: [{ _id, name, isActive }] }]
 *   unchanged  - number of rows already correct
 */
export function planCategoryKeys(docs) {
    const groups = new Map();
    const noKey = [];
    for (const doc of docs) {
        const key = categoryNameKey(doc.name);
        if (!key) { noKey.push(doc); continue; }
        const id = `${doc.organizationId}\u0000${key}`;
        if (!groups.has(id)) groups.set(id, { organizationId: doc.organizationId, nameKey: key, docs: [] });
        groups.get(id).docs.push(doc);
    }

    const set = [];
    const unset = [];
    const collisions = [];
    let unchanged = 0;
    const brief = (d) => ({ _id: d._id, name: d.name, isActive: d.isActive !== false });

    const loses = (doc) => {
        if (doc.nameKey == null) unchanged += 1;
        else unset.push({ _id: doc._id, organizationId: doc.organizationId, name: doc.name });
    };

    for (const doc of noKey) loses(doc);

    for (const group of groups.values()) {
        const [kept, ...others] = [...group.docs].sort(compareForKey);
        if (kept.nameKey === group.nameKey) unchanged += 1;
        else set.push({ _id: kept._id, organizationId: kept.organizationId, name: kept.name, nameKey: group.nameKey });
        for (const doc of others) loses(doc);
        if (others.length) {
            collisions.push({
                organizationId: group.organizationId,
                nameKey: group.nameKey,
                kept: brief(kept),
                others: others.map(brief),
            });
        }
    }

    const ops = [
        ...unset.map((r) => ({
            updateOne: {
                filter: { _id: r._id, organizationId: r.organizationId, name: r.name },
                update: { $unset: { nameKey: "" } },
            },
        })),
        ...set.map((r) => ({
            updateOne: {
                filter: { _id: r._id, organizationId: r.organizationId, name: r.name },
                update: { $set: { nameKey: r.nameKey } },
            },
        })),
    ];

    return {
        ops,
        set: set.map(({ _id, nameKey }) => ({ _id, nameKey })),
        unset: unset.map(({ _id, name }) => ({ _id, name })),
        collisions,
        unchanged,
    };
}

/** Reads every category once and applies the plan (unless dryRun). */
export async function backfillCategoryKeys({ dryRun = false, model = Category } = {}) {
    const docs = await model.find({}, { organizationId: 1, name: 1, nameKey: 1, isActive: 1, createdAt: 1 }).lean();
    const plan = planCategoryKeys(docs);
    let result = null;
    if (!dryRun && plan.ops.length) {
        result = await model.bulkWrite(plan.ops, { ordered: true });
    }
    return { total: docs.length, ...plan, result };
}

/** Host and database only, never credentials. */
export function describeTarget(uri) {
    const match = uri.match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)\/?([^?]*)/);
    const host = match?.[1] ?? "unknown host";
    const dbName = match?.[2] || "(default database)";
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(,|$)/.test(host);
    return { host, dbName, isLocal };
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
        const out = await backfillCategoryKeys({ dryRun });
        console.log(`Categories read: ${out.total}`);
        console.log(`Already correct: ${out.unchanged}`);
        console.log(`${dryRun ? "Would set" : "Set"} nameKey: ${out.set.length}`);
        console.log(`${dryRun ? "Would clear" : "Cleared"} nameKey: ${out.unset.length}`);
        if (out.result) console.log(`Modified: ${out.result.modifiedCount} (matched ${out.result.matchedCount})`);
        if (out.collisions.length) {
            console.log(`\nSame-name groups (${out.collisions.length}). Nothing merged. Rename the "others" in the app:`);
            for (const c of out.collisions) {
                console.log(`  org ${c.organizationId}  "${c.nameKey}"`);
                console.log(`    kept:  ${c.kept._id}  "${c.kept.name}"${c.kept.isActive ? "" : " (inactive)"}`);
                for (const o of c.others) {
                    console.log(`    other: ${o._id}  "${o.name}"${o.isActive ? "" : " (inactive)"}`);
                }
            }
        } else {
            console.log("No same-name groups.");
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
