import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import { createItemSchema, repackCheckSchema, repackSchema, updateItemSchema } from "../validation/item.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { getIdempotencyKey, sendError } from "../utils/transaction.js";
import { getResolvedPermissions } from "../middleware/checkPermission.js";
import * as repackService from "../services/repackService.js";
import * as itemService from "../services/itemService.js";
import { generateItemSku, isBelowCost, PRICE_BELOW_COST_MESSAGE } from "../services/itemService.js";
import { assertPackForUnit } from "../services/priceRules.js";
import { validateInput } from "../utils/validation.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { canSeeCost, stripItemCost, stripWhen } from "../utils/costVisibility.js";

export { generateItemSku };

/**
 * A unique-index race on SKU or barcode (the pre-checks normally catch it
 * first). Status stays 400 as before; the field comes from the duplicate key.
 */
function sendDuplicateItem(res, error) {
    const field = error.keyPattern?.barcode ? "barcode" : "sku";
    const message = field === "barcode"
        ? "An item with this Barcode already exists in your organization."
        : "An item with this SKU already exists in your organization.";
    return fail(res, 400, message, { code: "DUPLICATE", errors: { [field]: message } });
}

// GET /items/generate-sku — admin, manager, cashier
export const getNextSku = async (req, res) => {
    try {
        const organizationId = req.user.organizationId;
        const { name, categoryId } = req.query;

        let categoryName = "";
        if (categoryId) {
            const cat = await Category.findOne({ _id: categoryId, organizationId }).select("name").lean();
            if (cat) categoryName = cat.name;
        }

        const sku = await generateItemSku(organizationId, name, categoryName);

        return res.status(200).json({
            success: true,
            message: "SKU generated successfully",
            data: { sku },
        });
    } catch (error) {
        console.error("getNextSku error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// POST /items — admin, or staff with items.create
// Optional openingStock: [{ branchId, quantity }] adds the stock the shop
// already has in the same transaction (needs stock.addPurchase too; staff
// only for their own branch). Optional Idempotency-Key header: a repeat
// returns the first product instead of creating another.
export const createItem = async (req, res) => {
    try {
        const { error, value } = validateInput(createItemSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;
        const { openingStock = [], ...data } = value;
        if (data.dailyRate === true) itemService.assertMaySwitchDailyRate(role);
        if (data.openPrice === true) itemService.assertMaySwitchOpenPrice(role);
        if (data.minPrice !== undefined) itemService.assertMaySetMinPrice(role);

        if (openingStock.length > 0 && role !== "admin") {
            const perms = req.permissions
                ?? await getResolvedPermissions({ organizationId, role, userId });
            if (!perms?.stock?.addPurchase) {
                return res.status(403).json({
                    success: false,
                    message: "You do not have permission to add stock, so you cannot enter opening stock. Save the product without stock, or ask the owner.",
                });
            }
            const own = req.allowedBranchId?.toString();
            if (!own) {
                return res.status(400).json({ success: false, message: "No branch assigned to your account" });
            }
            if (openingStock.some((row) => row.branchId !== own)) {
                return res.status(403).json({
                    success: false,
                    message: "You can only add stock to your assigned branch",
                });
            }
        }

        const result = await itemService.createItem({
            organizationId,
            userId,
            data,
            openingStock,
            idempotencyKey: getIdempotencyKey(req),
        });

        const item = stripWhen(!(await canSeeCost(req)), stripItemCost, result.item.toObject());
        delete item.clientRequestId;
        const showStock = openingStock.length > 0 || result.openingStock.length > 0;

        return res.status(result.replayed ? 200 : 201).json({
            success: true,
            message: result.replayed ? "Item already created" : "Item created successfully",
            data: showStock ? { ...item, openingStock: result.openingStock } : item,
        });
    } catch (error) {
        if (error.code === 11000) return sendDuplicateItem(res, error);
        return sendError(res, error, "createItem");
    }
};

const NO_USUAL_PRICE = { $and: [{ $eq: ["$openPrice", true] }, { $lte: ["$sellingPrice", 0] }] };

/**
 * Totals of every product that matches `filter`, not only one page. The counts
 * per category leave the category filter out, so choosing one category does
 * not turn the others to 0. avgMargin (a percent of the selling prices, 1
 * decimal) gives away the cost, so it is left out with `hideCost`. An open
 * product without a usual price has no margin, so its cost is not counted.
 */
async function itemSummary(filter, hideCost) {
    const { categoryId, ...rest } = filter;
    const rows = await Item.aggregate([
        // aggregate() does not cast: the ids must be ObjectIds
        { $match: Item.find(rest).cast() },
        { $group: {
            _id: "$categoryId", count: { $sum: 1 },
            selling: { $sum: "$sellingPrice" }, cost: { $sum: { $cond: [NO_USUAL_PRICE, 0, "$costPrice"] } },
        } },
        { $sort: { _id: 1 } },
    ]);
    const sum = (list, key) => list.reduce((total, r) => total + r[key], 0);
    const chosen = categoryId ? rows.filter((r) => String(r._id) === String(categoryId)) : rows;
    const selling = sum(chosen, "selling");
    const margin = selling > 0 ? ((selling - sum(chosen, "cost")) / selling) * 100 : 0;
    return {
        count: sum(chosen, "count"),
        allCategoriesCount: sum(rows, "count"),
        byCategory: rows.map((r) => ({ categoryId: r._id, count: r.count })),
        ...(hideCost ? {} : { avgMargin: Math.round(margin * 10) / 10 }),
    };
}

// GET /items — admin + manager
// ?categoryId=<id>        filter by category
// ?includeInactive=true   include soft-deleted items
export const getItems = async (req, res) => {
    try {
        const organizationId = req.user.organizationId;
        const filter = { organizationId };

        if (req.query.includeInactive !== "true") {
            filter.isActive = true;
        }

        if (req.query.categoryId) {
            filter.categoryId = req.query.categoryId;
        }

        if (req.query.barcode) {
            filter.barcode = req.query.barcode.trim();
        }

        const search = String(req.query.search ?? "").trim();
        if (search) {
            const contains = { $regex: escapeRegex(search), $options: "i" };
            filter.$or = [{ name: contains }, { sku: contains }, { barcode: contains }];
        }

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });

        let query = Item.find(filter)
            .populate("categoryId", "name")   // attach category name for display
            .sort({ name: 1 });

        // Purchase cost is for the owner and people with cost rights only.
        const hideCost = !(await canSeeCost(req));

        if (isPaginated) {
            const [items, summary] = await Promise.all([
                query.skip(skip).limit(limit).lean(),
                itemSummary(filter, hideCost),
            ]);

            return res.status(200).json({
                success: true,
                message: "Items fetched successfully",
                data: stripWhen(hideCost, stripItemCost, items),
                summary,
                pagination: formatPagination(summary.count, page, limit),
            });
        }

        const items = await query.lean();

        return res.status(200).json({
            success: true,
            message: "Items fetched successfully",
            data: stripWhen(hideCost, stripItemCost, items),
        });
    } catch (error) {
        console.error("getItems error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// PUT /items/:id — admin only
export const updateItem = async (req, res) => {
    try {
        const { error, value } = validateInput(updateItemSchema, req.body);
        if (error) return failValidation(res, error);

        const { id } = req.params;
        const { organizationId, role, id: userId } = req.user;

        // Ownership check
        const item = await Item.findOne({ _id: id, organizationId });
        if (!item) {
            return res.status(404).json({ success: false, message: "Item not found" });
        }

        // "Off" for a product that is not of that type changes nothing. A
        // product that is, or becomes, a daily or an open one has its own price
        // rules: updateTypedItem.
        if (value.dailyRate === false && item.dailyRate !== true) delete value.dailyRate;
        if (value.openPrice === false && item.openPrice !== true) delete value.openPrice;
        const typed = item.dailyRate === true || value.dailyRate === true
            || item.openPrice === true || value.openPrice === true || value.minPrice !== undefined;

        // Selling price can't go below cost — but only checked when a price
        // actually changes, so a legacy product already selling below cost
        // can still be renamed or re-categorised.
        if (!typed && (value.costPrice !== undefined || value.sellingPrice !== undefined)) {
            const newCost = value.costPrice ?? item.costPrice;
            const newSell = value.sellingPrice ?? item.sellingPrice;
            const priceChanged = newCost !== item.costPrice || newSell !== item.sellingPrice;
            if (priceChanged && isBelowCost({ costPrice: newCost, sellingPrice: newSell })) {
                return fail(res, 400, PRICE_BELOW_COST_MESSAGE, {
                    code: "BUSINESS_RULE",
                    errors: { sellingPrice: PRICE_BELOW_COST_MESSAGE },
                });
            }
        }

        // If categoryId is being changed, verify the new category belongs to this org
        if (value.categoryId) {
            const category = await Category.findOne({
                _id: value.categoryId,
                organizationId,
                isActive: true,
            });
            if (!category) {
                return res.status(400).json({
                    success: false,
                    message: "Category not found or does not belong to your organization",
                });
            }
        }

        if (value.sku !== undefined && !value.sku.trim()) {
            delete value.sku; // blank SKU on edit keeps the current one
        }

        if (value.sku) {
            const sku = value.sku.trim().toUpperCase();
            const existingSku = await Item.findOne({ organizationId, sku, _id: { $ne: id } });
            if (existingSku) {
                const message = `SKU "${sku}" is already in use by item "${existingSku.name}". Please enter a unique SKU.`;
                return fail(res, 400, message, { code: "DUPLICATE", errors: { sku: message } });
            }
            value.sku = sku;
        }

        if (!typed) itemService.assertPackPrice({ pack: value.pack, costPrice: value.costPrice ?? item.costPrice, before: item });

        let unset;
        // The size of a pack is in the product's unit, so another unit without
        // a new pack removes it. null removes it too.
        if (value.pack) assertPackForUnit(value.unit ?? item.unit, value.pack);
        else if (value.pack === null || (value.unit !== undefined && value.unit !== item.unit)) {
            delete value.pack;
            unset = { pack: 1 };
        }
        if (value.barcode !== undefined) {
            const { barcode } = value; // already trimmed
            if (barcode) {
                const existingBarcode = await Item.findOne({ organizationId, barcode, _id: { $ne: id } });
                if (existingBarcode) {
                    const message = `Barcode "${barcode}" is already in use by item "${existingBarcode.name}".`;
                    return fail(res, 400, message, { code: "DUPLICATE", errors: { barcode: message } });
                }
            } else {
                delete value.barcode;
                unset = { ...unset, barcode: 1 }; // empty = no barcode, so another product can have it
            }
        }

        // The types in the filter: the owner may have switched one on since the
        // product was read above, and then other price rules apply.
        const saved = typed ? null : await Item.findOneAndUpdate(
            { _id: id, organizationId, dailyRate: { $ne: true }, openPrice: { $ne: true } },
            { $set: value, ...(unset ? { $unset: unset } : {}) },
            { returnDocument: "after", runValidators: true }
        ).populate("categoryId", "name");
        const updated = saved
            ?? await itemService.updateTypedItem({ organizationId, userId, role, itemId: id, set: value, unset });

        return res.status(200).json({
            success: true,
            message: "Item updated successfully",
            data: (await canSeeCost(req)) ? updated : stripItemCost(updated.toJSON()),
        });
    } catch (error) {
        if (error.code === 11000) return sendDuplicateItem(res, error);
        return sendError(res, error, "updateItem");
    }
};

// GET /items/:id/repack-check — owner only
export const getRepackCheck = async (req, res) => {
    try {
        const { error, value } = validateInput(repackCheckSchema, req.query);
        if (error) return failValidation(res, error);
        const data = await repackService.repackCheck({ ...value, organizationId: req.user.organizationId, itemId: req.params.id });
        return res.status(200).json({ success: true, message: "Move checked", data });
    } catch (error) {
        return sendError(res, error, "getRepackCheck");
    }
};

// POST /items/:id/repack — owner only
export const repackItem = async (req, res) => {
    try {
        const { error, value } = validateInput(repackSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const { replayed, ...data } = await repackService.repackItem({
            ...value, organizationId: req.user.organizationId, userId: req.user.id,
            itemId: req.params.id, idempotencyKey: getIdempotencyKey(req),
        });
        return res.status(200).json({
            success: true, message: replayed ? "This stock was already moved" : "Stock moved", replayed, data,
        });
    } catch (error) {
        if (error.code === 11000) return sendDuplicateItem(res, error);
        return sendError(res, error, "repackItem");
    }
};

// DELETE /items/:id — admin only (soft delete)
export const deactivateItem = async (req, res) => {
    try {
        const { id } = req.params;
        const organizationId = req.user.organizationId;

        const item = await Item.findOne({ _id: id, organizationId });
        if (!item) {
            return res.status(404).json({ success: false, message: "Item not found" });
        }

        if (!item.isActive) {
            return res.status(400).json({ success: false, message: "Item is already inactive" });
        }

        await Item.findByIdAndUpdate(id, { $set: { isActive: false } });

        return res.status(200).json({
            success: true,
            message: "Item deactivated successfully",
            data: null,
        });
    } catch (error) {
        console.error("deactivateItem error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};
