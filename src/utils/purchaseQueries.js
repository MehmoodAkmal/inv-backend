import { billNumberKeyOf } from "../Schemas/purchase.js";
import { byKey } from "./requestKey.js";

/**
 * Filters for purchase bills that use the indexes of Schemas/purchase.js. The
 * bill number index is partial, so every filter on billNumberKey needs $type
 * (see byKey), and a prefix is a range, not a regex.
 */

/** Newest first. No _id after it: the indexes end at createdAt, so MongoDB would read and sort every bill. */
export const BILL_SORT = Object.freeze({ createdAt: -1 });

/** One row of the bill list: everything but the lines, which are only counted. */
export const BILL_ROW_FIELDS = Object.freeze({
    billNumber: 1, billDate: 1, createdAt: 1, branchId: 1, supplierId: 1,
    total: 1, paidAmount: 1, reversedValue: 1, "undo.at": 1,
    lineCount: { $size: "$lines" },
});

/**
 * Bills of this supplier with this number, in any branch, undone bills left
 * out. null when there is nothing to check (no number or no supplier).
 */
export function sameBillFilter({ organizationId, supplierId, billNumber }) {
    const key = billNumberKeyOf(billNumber);
    if (!key || !supplierId) return null;
    return { organizationId, billNumberKey: byKey(key), supplierId, undo: null };
}

/** Shorter searches would match thousands of bills, all read and sorted. */
export const BILL_SEARCH_MIN = 2;

/**
 * The bill list. `search` = start of the bill number, compared as billNumberKeyOf
 * does. With fewer than BILL_SEARCH_MIN letters and digits it is no search.
 */
export function billListFilter({ organizationId, branchId = null, supplierId = null, search = "" }) {
    const key = billNumberKeyOf(search);
    return {
        organizationId,
        ...(branchId ? { branchId } : {}),
        ...(supplierId ? { supplierId } : {}),
        // U+10FFFF sorts after every other character.
        ...(key?.length >= BILL_SEARCH_MIN ? { billNumberKey: { $type: "string", $gte: key, $lt: `${key}\u{10FFFF}` } } : {}),
    };
}
