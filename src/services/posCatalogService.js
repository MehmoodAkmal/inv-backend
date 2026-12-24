import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import Customer from "../Schemas/customer.js";
import Stock from "../Schemas/stock.js";
import Organization from "../Schemas/organization.js";
import { round2 } from "../utils/transaction.js";
import { disabledFeatures } from "../utils/features.js";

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
 * The client stores `serverTime` and sends it back as `since` next time;
 * serverTime is taken before reading, so nothing written during the read is
 * missed (at worst it is sent twice).
 */
export async function buildCatalog({ organizationId, branch, since = null }) {
    const branchId = branch._id;
    const serverTime = new Date();
    const changed = since ? { updatedAt: { $gte: since } } : {};

    // Read fresh (not the cached features): the delta below depends on it.
    const org = await Organization.findById(organizationId)
        .select("currency enabledFeatures updatedAt").lean();
    // Without udhaar the Counter gets no customers. If the organization changed
    // since the last sync (the feature may just have been turned back on), send
    // every customer, not only the changed ones.
    const noCustomers = disabledFeatures(org).includes("udhaar");
    const customerChanged = since && org?.updatedAt >= since ? {} : changed;

    const [categories, stockRows, changedStockItemIds, customers] = await Promise.all([
        Category.find({ organizationId, isActive: true }).select("name").sort({ name: 1 }).lean(),
        Stock.find({ organizationId, branchId }).select("itemId quantity").lean(),
        since
            ? Stock.find({ organizationId, branchId, ...changed }).distinct("itemId")
            : Promise.resolve(null),
        noCustomers
            ? Promise.resolve([])
            : Customer.find({ organizationId, isActive: true, ...customerChanged })
                .select("name phone currentBalance").sort({ name: 1 }).lean(),
    ]);

    const itemFilter = { organizationId, isActive: true };
    if (since) itemFilter.$or = [changed, { _id: { $in: changedStockItemIds } }];
    const items = await Item.find(itemFilter)
        .select("name sku barcode unit sellingPrice categoryId")
        .sort({ name: 1 })
        .lean();

    const qty = new Map(stockRows.map((s) => [String(s.itemId), s.quantity]));
    const categoryName = new Map(categories.map((c) => [String(c._id), c.name]));

    let deactivated = null;
    if (since) {
        const [items_, customers_, categories_] = await Promise.all([
            Item.find({ organizationId, isActive: false, ...changed }).distinct("_id"),
            Customer.find({ organizationId, isActive: false, ...changed }).distinct("_id"),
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
        items: items.map((i) => ({
            id: String(i._id),
            name: i.name,
            sku: i.sku ?? null,
            barcode: i.barcode ?? null,
            unit: i.unit,
            sellingPrice: i.sellingPrice,
            categoryId: i.categoryId ? String(i.categoryId) : null,
            categoryName: categoryName.get(String(i.categoryId)) ?? null,
            stock: qty.get(String(i._id)) ?? 0,
        })),
        categories: categories.map((c) => ({ id: String(c._id), name: c.name })),
        customers: customers.map((c) => ({
            id: String(c._id),
            name: c.name,
            phone: c.phone ?? null,
            balance: round2(c.currentBalance),
        })),
        deactivated,
    };
}
