import Category from "../Schemas/category.js";
import { AppError } from "../utils/transaction.js";
import { categoryNameKey, normalizeCategoryName } from "../utils/categoryName.js";

/**
 * Category names are unique per organization by `nameKey` (trimmed, spaces
 * collapsed, lower-cased), active or not. The unique index
 * { organizationId, nameKey } is the final judge; the lookups here only give
 * the user a clear reason before the insert.
 *
 * Skip / 409 reasons:
 *   exists              an active category already has this name
 *   exists_inactive     a turned-off category has this name (turn it on instead)
 *   duplicate_in_input  the same name was typed twice in one bulk add
 */
export const DUPLICATE_MESSAGES = {
    exists: "A category with this name already exists in your organization",
    exists_inactive:
        'A category with this name already exists but is turned off. Tick "Show inactive" to find it.',
};

const reasonFor = (existing) => (existing && existing.isActive === false ? "exists_inactive" : "exists");

/** The 409 for a duplicate name: { code: DUPLICATE, errors: { name }, reason }. */
export function duplicateNameError(reason) {
    const message = DUPLICATE_MESSAGES[reason] ?? DUPLICATE_MESSAGES.exists;
    return new AppError(409, message, { code: "DUPLICATE", field: "name", details: { reason } });
}

/** The category (other than `excludeId`) that already holds this name, or null. */
async function findHolder(organizationId, nameKey, excludeId) {
    if (!nameKey) return null;
    const filter = { organizationId, nameKey };
    if (excludeId) filter._id = { $ne: excludeId };
    return Category.findOne(filter, { name: 1, isActive: 1 }).lean();
}

/**
 * Throw the 409 if another category in the org already has this name.
 * `excludeId` is the category being renamed, so changing only the case or
 * spacing of its own name is allowed.
 */
export async function assertNameFree(organizationId, name, { excludeId } = {}) {
    const holder = await findHolder(organizationId, categoryNameKey(name), excludeId);
    if (holder) throw duplicateNameError(reasonFor(holder));
}

/**
 * For the E11000 backstop (another request saved the same name between our
 * check and our write): look up the holder so the 409 still carries the
 * right reason.
 */
export async function duplicateErrorAfterRace(organizationId, name, { excludeId } = {}) {
    const holder = await findHolder(organizationId, categoryNameKey(name), excludeId);
    return duplicateNameError(reasonFor(holder));
}

const isOnlyDuplicateKeyError = (err) => {
    if (err?.code !== 11000) return false;
    const writeErrors = err.writeErrors ?? [];
    return writeErrors.every((e) => (e.code ?? e.err?.code) === 11000);
};

const collapse = (s) => s.trim().replace(/\s+/g, " ");

/**
 * Create several categories at once (no transaction: each insert stands on
 * its own and the unique index decides races).
 *
 * @param {ObjectId|string} organizationId
 * @param {string[]} names already validated (1-20 names, 2-100 chars, no commas)
 * @returns {Promise<{ created: object[], skipped: { name, existingName?, reason }[] }>}
 *   `created` and `skipped` are in input order. `skipped[].name` is the name
 *   as typed (trimmed, spaces collapsed); `existingName` is the saved name
 *   that blocked it (not given for duplicate_in_input).
 */
export async function createMany(organizationId, names) {
    // 1. Normalise and de-dupe within the request, keeping input order.
    const outcomes = []; // one per input name: { created } | { skipped }
    const wanted = [];   // { slot, nameKey, name }
    const seen = new Set();
    for (const raw of names) {
        const typed = collapse(String(raw));
        const nameKey = categoryNameKey(typed);
        if (!nameKey) continue; // joi already rejects blanks
        if (seen.has(nameKey)) {
            outcomes.push({ skipped: { name: typed, reason: "duplicate_in_input" } });
            continue;
        }
        seen.add(nameKey);
        const slot = outcomes.push({ typed, nameKey }) - 1;
        wanted.push({ slot, nameKey, name: normalizeCategoryName(typed) });
    }

    // 2. One lookup for every key (served by the { organizationId, nameKey } index).
    const existing = await Category.find(
        { organizationId, nameKey: { $in: wanted.map((w) => w.nameKey) } },
        { name: 1, nameKey: 1, isActive: 1 },
    ).lean();
    const byKey = new Map(existing.map((c) => [c.nameKey, c]));

    const skipFor = (slot, holder) => {
        const entry = { name: outcomes[slot].typed, reason: reasonFor(holder) };
        if (holder?.name) entry.existingName = holder.name;
        outcomes[slot] = { skipped: entry };
    };

    const toInsert = [];
    for (const w of wanted) {
        const holder = byKey.get(w.nameKey);
        if (holder) skipFor(w.slot, holder);
        else toInsert.push(w);
    }

    // 3. Insert the rest; a duplicate-key failure here means another request
    // added the same name after our lookup.
    if (toInsert.length) {
        let inserted;
        try {
            inserted = await Category.insertMany(
                toInsert.map((w) => ({ organizationId, name: w.name })),
                { ordered: false },
            );
        } catch (err) {
            if (!isOnlyDuplicateKeyError(err)) throw err;
            inserted = err.insertedDocs ?? [];
        }
        const insertedByKey = new Map(inserted.map((d) => [d.nameKey, d]));
        const lost = toInsert.filter((w) => !insertedByKey.has(w.nameKey));

        let holders = new Map();
        if (lost.length) {
            const rows = await Category.find(
                { organizationId, nameKey: { $in: lost.map((w) => w.nameKey) } },
                { name: 1, nameKey: 1, isActive: 1 },
            ).lean();
            holders = new Map(rows.map((c) => [c.nameKey, c]));
        }
        for (const w of toInsert) {
            const doc = insertedByKey.get(w.nameKey);
            if (doc) outcomes[w.slot] = { created: doc };
            else skipFor(w.slot, holders.get(w.nameKey) ?? null);
        }
    }

    return {
        created: outcomes.filter((o) => o.created).map((o) => o.created),
        skipped: outcomes.filter((o) => o.skipped).map((o) => o.skipped),
    };
}
