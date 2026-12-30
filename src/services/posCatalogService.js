import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import Customer from "../Schemas/customer.js";
import Stock from "../Schemas/stock.js";
import Organization from "../Schemas/organization.js";
import { round2 } from "../utils/transaction.js";
import { disabledFeatures } from "../utils/features.js";
import { phoneLast3, sharesCustomers } from "./customerSharingService.js";

/**
 * 30 days after the app that asks for customers=short goes live (25 Dec 2026).
 * If that release is later, move this date with it. Until then older apps still
 * get the phone and balance of every branch's customers, so that leak is NOT
 * closed. From this moment they get no customers of other branches at all: a
 * missing customer is safer than an old app showing "owes Rs 0".
 */
export const OLD_CATALOG_UNTIL = new Date("2027-01-25T00:00:00+05:00");

/**
 * A rate is stamped (updatedAt) a moment before its transaction is saved. A
 * catalog read in between misses it, and the next `since` is already later. So
 * daily and open products are looked up this much further back (at worst sent twice).
 */
const RATE_LOOK_BACK_MS = 10_000;

/** An open product without a usual price (plans/open-price.md): the seller types it. */
const noPrice = (item) => item.openPrice === true && !(item.sellingPrice > 0);

/**
 * Everything the Counter needs to sell offline in one branch.
 *
 * Full (no `since`): every active item with its stock in the branch, every
 * active category, every active customer of the organization with balance.
 *
 * Delta (`since`): only items/customers changed at or after `since` — an item
 * counts as changed when the item itself or its stock in this branch changed
 * (updatedAt) — plus the ids of items/customers/categories deactivated since
 * then. Categories are always sent in full (few, and needed for names).
 * `branch` (name, address, phone for the receipt) is always sent too.
 *
 * Customers of other branches (plans/phase-11-contract.md): `short` (the new
 * app) gets them without the full phone and the balance; an older app gets them
 * in full until OLD_CATALOG_UNTIL, then not at all; nobody gets them when the
 * shop does not share customers. A saved copy follows by itself: a changed
 * customer is sent again in the right form, and `deactivated.customers` also
 * lists the ones this branch should no longer have (moved to another branch,
 * sharing or udhaar switched off, the date passed).
 *
 * Open products: `openPrices` (the new app) gets openPrice and minPrice on every
 * item. An older app would sell a product without a price at Rs 0, so it never
 * gets one: it is left out, and every delta lists it in `deactivated.items`, so
 * it also leaves a copy that was saved while it still had a price.
 *
 * `pack` ("1 bag = 50 kg") is on a product only when it has one. An older app
 * ignores it and sells by the unit, which is right. The Counter replaces the
 * whole product, so a removed pack also leaves its saved copy.
 *
 * The client stores `serverTime` and sends it back as `since` next time;
 * serverTime is taken before reading, so nothing written during the read is
 * missed (at worst it is sent twice).
 */
export async function buildCatalog({ organizationId, branch, since = null, short = false, openPrices = false, now = new Date() }) {
    const branchId = branch._id;
    const serverTime = now;
    const changed = since ? { updatedAt: { $gte: since } } : {};

    // Read fresh (not the cached features): the delta below depends on it.
    const org = await Organization.findById(organizationId)
        .select("currency enabledFeatures shareCustomers updatedAt").lean();
    // Without udhaar the Counter gets no customers. If the organization changed
    // since the last sync (the feature or the sharing may just have been
    // switched), look at every customer, not only the changed ones. The same
    // when OLD_CATALOG_UNTIL passed for an older app.
    const noCustomers = disabledFeatures(org).includes("udhaar");
    const tooOld = !short && now >= OLD_CATALOG_UNTIL;
    const ownOnly = tooOld || !sharesCustomers(org);
    const rulesChanged = since && (org?.updatedAt >= since || (tooOld && since < OLD_CATALOG_UNTIL));
    const customerChanged = rulesChanged ? {} : changed;

    const [categories, stockRows, changedStockItemIds, customers] = await Promise.all([
        Category.find({ organizationId, isActive: true }).select("name").sort({ name: 1 }).lean(),
        Stock.find({ organizationId, branchId }).select("itemId quantity").lean(),
        since
            ? Stock.find({ organizationId, branchId, ...changed }).distinct("itemId")
            : Promise.resolve(null),
        noCustomers
            ? Promise.resolve([])
            : Customer.find({ organizationId, isActive: true, ...customerChanged, ...(ownOnly ? { branchId } : {}) })
                .select("name phone currentBalance branchId").sort({ name: 1 }).lean(),
    ]);

    const itemFilter = { organizationId, isActive: true };
    if (since) {
        itemFilter.$or = [
            changed,
            { _id: { $in: changedStockItemIds } },
            ...["dailyRate", "openPrice"].map((type) => (
                { [type]: true, updatedAt: { $gte: new Date(since.getTime() - RATE_LOOK_BACK_MS) } }
            )),
        ];
    }
    const found = await Item.find(itemFilter)
        .select("name sku barcode unit sellingPrice openPrice minPrice pack categoryId reorderLevel")
        .sort({ name: 1 })
        .lean();
    const items = openPrices ? found : found.filter((i) => !noPrice(i));

    const qty = new Map(stockRows.map((s) => [String(s.itemId), s.quantity]));
    const categoryName = new Map(categories.map((c) => [String(c._id), c.name]));

    let deactivated = null;
    if (since) {
        // Customers this branch should not have (any more), on top of the inactive ones.
        const notForThisBranch = noCustomers ? customerChanged : { branchId: { $ne: branchId }, ...customerChanged };
        const [items_, customers_, categories_] = await Promise.all([
            Item.find(openPrices ? { organizationId, isActive: false, ...changed } : {
                organizationId, $or: [{ isActive: false, ...changed }, { openPrice: true, sellingPrice: 0 }],
            }).distinct("_id"),
            Customer.find({
                organizationId,
                $or: [{ isActive: false, ...changed }, ...(noCustomers || ownOnly ? [notForThisBranch] : [])],
            }).distinct("_id"),
            Category.find({ organizationId, isActive: false, ...changed }).distinct("_id"),
        ]);
        deactivated = {
            items: items_.map(String),
            customers: customers_.map(String),
            categories: categories_.map(String),
        };
    }

    return {
        branchId: String(branchId),
        branch: { name: branch.name, address: branch.address || null, phone: branch.phone || null },
        serverTime,
        since: since ?? null,
        full: !since,
        currency: org?.currency ?? { code: "PKR", symbol: "Rs." },
        ...(openPrices ? { pricesForm: "open" } : {}),
        items: items.map((i) => ({
            id: String(i._id),
            name: i.name,
            sku: i.sku ?? null,
            barcode: i.barcode ?? null,
            unit: i.unit,
            sellingPrice: i.sellingPrice,
            ...(openPrices ? { openPrice: i.openPrice === true, minPrice: i.minPrice ?? null } : {}),
            ...(i.pack ? { pack: i.pack } : {}),
            reorderLevel: i.reorderLevel ?? null, // "running low" on Check stock
            categoryId: i.categoryId ? String(i.categoryId) : null,
            categoryName: categoryName.get(String(i.categoryId)) ?? null,
            stock: qty.get(String(i._id)) ?? 0,
        })),
        categories: categories.map((c) => ({ id: String(c._id), name: c.name })),
        ...(short ? { customersForm: "short" } : {}),
        customers: customers.map((c) => (short && String(c.branchId) !== String(branchId) ? {
            _id: String(c._id),
            id: String(c._id), // the key every app saves catalog rows under
            name: c.name,
            phoneLast3: phoneLast3(c.phone),
            otherBranch: true,
            balanceHidden: true,
        } : {
            id: String(c._id),
            name: c.name,
            phone: c.phone ?? null,
            balance: round2(c.currentBalance),
        })),
        deactivated,
    };
}
