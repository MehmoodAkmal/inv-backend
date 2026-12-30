import Item from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";

/**
 * Low stock: a stock row at or below its product's own reorder level, for
 * products that are switched on (reorder level 0 means "only when it is out").
 * The one source for the number on Home (countLowStock) and the list
 * (listLowStock), so they always agree.
 *
 * Joining every stock row to its product is slow, so: first the highest
 * reorder level of the shop (one query), then only rows at or below it are
 * joined and checked against their own product's level.
 * If one product has a very high level, more rows are joined, never more than
 * all of them.
 *
 * `organizationId` and `branchId` must be ObjectIds; branchId null = every
 * branch, closed ones included.
 */
async function lowStockStages({ organizationId, branchId = null }) {
    const [top] = await Item.aggregate([
        { $match: { organizationId, isActive: true } },
        { $group: { _id: null, level: { $max: "$reorderLevel" } } },
    ]);
    if (typeof top?.level !== "number") return null; // no active product with a level

    return [
        { $match: {
            organizationId,
            ...(branchId ? { branchId } : {}),
            quantity: { $lte: top.level },
        } },
        { $lookup: { from: "items", localField: "itemId", foreignField: "_id", as: "item" } },
        { $unwind: "$item" },
        { $match: { "item.isActive": true, $expr: { $lte: ["$quantity", "$item.reorderLevel"] } } },
    ];
}

/** How many stock rows (product + branch) are low. */
export async function countLowStock(scope) {
    const stages = await lowStockStages(scope);
    if (!stages) return 0;
    const [row] = await Stock.aggregate([...stages, { $count: "total" }]);
    return row?.total ?? 0;
}

/** The low rows with product and branch names, lowest quantity first. */
export async function listLowStock(scope) {
    const stages = await lowStockStages(scope);
    if (!stages) return [];
    return Stock.aggregate([
        ...stages,
        { $lookup: { from: "branches", localField: "branchId", foreignField: "_id", as: "branch" } },
        { $unwind: { path: "$branch", preserveNullAndEmptyArrays: true } },
        { $project: {
            _id:             0,
            itemId:          "$item._id",
            itemName:        "$item.name",
            sku:             "$item.sku",
            unit:            "$item.unit",
            pack:            "$item.pack", // left out when the product has none
            branchId:        1,
            branchName:      "$branch.name",
            currentQuantity: "$quantity",
            reorderLevel:    "$item.reorderLevel",
        } },
        { $sort: { currentQuantity: 1 } }, // most critical (lowest qty) first
    ]);
}
