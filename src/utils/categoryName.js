/**
 * Category name helpers, shared by the Category schema, the category
 * service/controller and the backfill script.
 *
 *   categoryNameKey("  General   Store ")  -> "general store"   (duplicate key)
 *   normalizeCategoryName(" farmer's  dap") -> "Farmer's Dap"    (display name)
 *   splitCategoryNames("Seeds, seeds،Tools") -> ["Seeds", "Tools"]
 */

/** Separators for several names in one box: ASCII comma and Arabic/Urdu comma. */
export const CATEGORY_NAME_SEPARATORS = /[,،]/;

const collapse = (s) => s.trim().replace(/\s+/g, " ");

/**
 * The duplicate key: trimmed, inner spaces collapsed, lower-cased.
 * Returns undefined for anything that is not a non-empty string, so the
 * partial unique index ({ nameKey: { $type: "string" } }) skips it.
 */
export function categoryNameKey(name) {
    if (typeof name !== "string") return undefined;
    const key = collapse(name).toLowerCase();
    return key || undefined;
}

/**
 * The display name: trimmed, inner spaces collapsed, and the first lower-case
 * letter of each word upper-cased. A "word" starts at the beginning or after a
 * space, "-", "(" or "/", so "farmer's" -> "Farmer's" (not "Farmer'S") and
 * upper-case input such as "DAP" is left as it is.
 * Non-strings are returned unchanged.
 */
export function normalizeCategoryName(name) {
    if (typeof name !== "string") return name;
    return collapse(name).replace(/(^|[\s\-(/])([a-z])/g, (_, before, ch) => before + ch.toUpperCase());
}

/**
 * Split one text box into several names on "," and "،". Each part is trimmed
 * and its spaces collapsed; empty parts are dropped; repeats are dropped
 * case-insensitively (by categoryNameKey), keeping the first spelling.
 * No title-casing here: use normalizeCategoryName on each part when saving.
 */
export function splitCategoryNames(input) {
    if (typeof input !== "string") return [];
    const seen = new Set();
    const names = [];
    for (const part of input.split(CATEGORY_NAME_SEPARATORS)) {
        const name = collapse(part);
        if (!name) continue;
        const key = categoryNameKey(name);
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(name);
    }
    return names;
}
