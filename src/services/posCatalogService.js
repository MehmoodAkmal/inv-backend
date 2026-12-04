import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import Customer from "../Schemas/customer.js";
import Stock from "../Schemas/stock.js";
import Organization from "../Schemas/organization.js";
import { round2 } from "../utils/transaction.js";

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
 * The client stores `serverTime` and sends it back as `since` next time;
 * serverTime is taken before reading, so nothing written during the read is
 * missed (at worst it is sent twice).
 */
export async function buildCatalog({ organizationId, branchId, since = null }) {
    const serverTime = new Date();
    const changed = since ? { updatedAt: { $gte: since } } : {};

    const [org, categories, stockRows, changedStockItemIds, customers] = await Promise.all([
        Organization.findById(organizationId).select("currency").lean(),
        Category.find({ organizationId, isActive: true }).select("name").sort({ name: 1 }).lean(),
        Stock.find({ organizationId, branchId }).select("itemId quantity").lean(),
        since
            ? Stock.find({ organizationId, branchId, ...changed }).distinct("itemId")
            : Promise.resolve(null),
        Customer.find({ organizationId, isActive: true, ...changed })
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
