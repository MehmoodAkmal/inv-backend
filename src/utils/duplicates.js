import { categoryNameKey } from "./categoryName.js";
import { escapeRegex } from "./escapeRegex.js";
import { AppError } from "./transaction.js";
import { phoneKey, isEmptyPhone } from "./phone.js";

/**
 * Duplicate checks for customers, suppliers and money accounts (QA Phase 1
 * fixes, step B1). A name matches when it is the same after trimming, collapsing
 * spaces and ignoring case, inside one organization, inactive records included.
 * No unique index (old duplicates would break an index build), so the callers
 * run these inside their create/update transaction.
 */

/** Same duplicate key as categories: trimmed, spaces collapsed, lower-cased. */
export const nameKey = (name) => categoryNameKey(name) ?? "";

/** The saved spelling: trimmed, spaces collapsed, case kept. */
export const cleanName = (name) => String(name ?? "").trim().replace(/\s+/g, " ");

/** Anchored, case-insensitive pattern for "this name with any spacing". */
export function nameRegex(name) {
    const parts = cleanName(name).split(" ").map(escapeRegex);
    return new RegExp(`^\\s*${parts.join("\\s+")}\\s*$`, "i");
}

/**
 * Records of `Model` in the organization whose name matches, active ones first.
 * `extra` narrows the filter (e.g. moneyKind); `excludeId` skips the record
 * being edited; `activeOnly` leaves inactive records out (reactivate).
 */
export async function findSameName(Model, organizationId, name, { excludeId = null, activeOnly = false, extra = {}, select = "name phone isActive", session = null } = {}) {
    if (!nameKey(name)) return [];
    const filter = { organizationId, name: nameRegex(name), ...extra };
    if (excludeId) filter._id = { $ne: excludeId };
    if (activeOnly) filter.isActive = true;
    return Model.find(filter).select(select).sort({ isActive: -1, createdAt: 1 }).limit(20).session(session).lean();
}

/**
 * Person-or-company rule used by customers and suppliers.
 *   BLOCK  same name and the same non-empty phone (no override).
 *   WARN   same name and a phone missing on either side; passes only with
 *          `confirmDuplicate: true`.
 *   Same name with two different phones is allowed (two different people).
 * 409 DUPLICATE on `name`; the body carries `reason` ("same_name_phone" or
 * "same_name"), `existingId`, `existingName`, `existingInactive`.
 */
export async function assertNoDuplicatePerson(Model, organizationId, { name, phone, excludeId = null, activeOnly = false, confirmDuplicate = false, label, session = null }) {
    const matches = await findSameName(Model, organizationId, name, { excludeId, activeOnly, session });
    if (!matches.length) return;
    const newKey = phoneKey(phone);

    const fail = (hit, reason) => {
        const inactive = hit.isActive === false;
        const what = label.toLowerCase();
        let message;
        if (reason === "same_name_phone") {
            message = inactive
                ? `A ${what} named "${hit.name}" with this phone number already exists but is turned off. Turn it back on instead of adding it again.`
                : `A ${what} named "${hit.name}" with this phone number already exists.`;
        } else {
            message = inactive
                ? `A ${what} named "${hit.name}" already exists but is turned off. Turn it back on, or save anyway if this is a different ${what}.`
                : `A ${what} named "${hit.name}" already exists. Save anyway only if this is a different ${what}.`;
        }
        return new AppError(409, message, {
            code: "DUPLICATE",
            field: "name",
            details: { reason, existingId: String(hit._id), existingName: hit.name, existingInactive: inactive },
        });
    };

    if (newKey) {
        const same = matches.find((m) => phoneKey(m.phone) === newKey);
        if (same) throw fail(same, "same_name_phone");
    }
    if (confirmDuplicate) return;
    const unsure = matches.find((m) => !newKey || isEmptyPhone(m.phone));
    if (unsure) throw fail(unsure, "same_name");
}
