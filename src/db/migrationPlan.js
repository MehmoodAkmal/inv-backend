/**
 * The plan behind `npm run migrate:indexes`: what would be created and
 * dropped, and which unique index duplicates would block. No DB connection of
 * its own, so tests can run it on an in-memory DB.
 */
import { INDEX_MODELS } from "./indexModels.js";

/**
 * Groups of records that already break a unique index about to be built.
 * Returns { groups, examples: up to 5 lists of record ids }. Only reads.
 */
async function duplicatesOf(model, keys, options) {
    const [found] = await model.collection.aggregate([
        { $match: options.partialFilterExpression ?? {} },
        {
            $group: {
                _id: Object.fromEntries(Object.keys(keys).map((k, i) => [`k${i}`, `$${k}`])),
                ids: { $firstN: { input: "$_id", n: 5 } },
                count: { $sum: 1 },
            },
        },
        { $match: { count: { $gt: 1 } } },
        { $facet: { total: [{ $count: "n" }], examples: [{ $limit: 5 }, { $project: { ids: 1 } }] } },
    ]).toArray();
    return { groups: found?.total[0]?.n ?? 0, examples: (found?.examples ?? []).map((e) => e.ids.map(String)) };
}

/**
 * What the migration will do, per model: { model, create, drop }.
 *   create  [{ keys, unique, where, expires, duplicates }]; duplicates is null for a
 *           normal index, else see duplicatesOf
 *   drop    [{ name, keys, unique }]
 */
export async function migrationPlan(models = INDEX_MODELS) {
    const plan = [];
    for (const model of models) {
        const { toCreate, toDrop } = await model.diffIndexes({ indexOptionsToCreate: true });
        const create = [];
        for (const [keys, options = {}] of toCreate) {
            create.push({
                keys, unique: Boolean(options.unique), where: options.partialFilterExpression ?? null,
                expires: options.expireAfterSeconds !== undefined,
                duplicates: options.unique ? await duplicatesOf(model, keys, options) : null,
            });
        }
        const existing = toDrop.length ? await model.collection.indexes() : [];
        const drop = toDrop.map((name) => {
            const index = existing.find((i) => i.name === name);
            return { name, keys: index?.key ?? {}, unique: Boolean(index?.unique) };
        });
        plan.push({ model: model.modelName, create, drop });
    }
    return plan;
}

const isBlocked = (index) => index.duplicates?.groups > 0;

/** True when a unique index of the plan can't be built because of duplicates. */
export const planBlocked = (plan) => plan.some((p) => p.create.some(isBlocked));

/** The plan as lines to print: one block per model, then the totals. */
export function planLines(plan) {
    const lines = [];
    const totals = { create: 0, drop: 0, blocked: 0 };
    for (const { model, create, drop } of plan) {
        if (!create.length && !drop.length) {
            lines.push(`${model}: nothing to do`);
            continue;
        }
        lines.push(`${model}:`);
        for (const index of create) {
            totals.create += 1;
            lines.push(`  CREATE ${JSON.stringify(index.keys)}${index.unique ? " unique" : ""}${index.expires ? " removes old records" : ""}`
                + (index.where ? ` only where ${JSON.stringify(index.where)}` : ""));
            if (!isBlocked(index)) continue;
            totals.blocked += 1;
            lines.push(`    BLOCKED: ${index.duplicates.groups} group(s) of records have the same values. Record ids:`);
            for (const ids of index.duplicates.examples) lines.push(`      ${ids.join(", ")}`);
        }
        for (const index of drop) {
            totals.drop += 1;
            lines.push(`  DROP   ${index.name} ${JSON.stringify(index.keys)}${index.unique ? " unique" : ""}`);
        }
    }
    lines.push("", `Total: create ${totals.create}, drop ${totals.drop}, blocked ${totals.blocked}`);
    if (totals.blocked) lines.push("Nothing can be migrated until the duplicates above are solved. Nothing was changed.");
    return lines;
}

/**
 * Build and drop indexes. Checked first for every model: with a blocked unique
 * index nothing at all is changed (syncIndexes would drop old indexes first
 * and then fail half way). Returns true when it was applied.
 */
export async function migrateIndexes({ dryRun = false, models = INDEX_MODELS, log = console.log } = {}) {
    const plan = await migrationPlan(models);
    for (const line of planLines(plan)) log(line);
    if (dryRun || planBlocked(plan)) return false;
    for (const model of models) {
        const dropped = await model.syncIndexes();
        log(`${model.modelName}: indexes synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
    }
    return true;
}
