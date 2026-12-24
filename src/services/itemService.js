import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import StockMovement from "../Schemas/stockMovement.js";
import { AppError, runInTransaction } from "../utils/transaction.js";
import { requireActiveBranch } from "./inventoryCore.js";
import { addStockInSession } from "./stockService.js";
import { assertQtyForUnit } from "../utils/quantity.js";
import { byKey } from "../utils/requestKey.js";

/**
 * Auto-generate a unique, human-friendly SKU for an organization item.
 * Format examples:
 *   "Daal Mash" -> DM-01, DM-02...
 *   "Rice (Super)" -> RS-01...
 *   "Sugar" -> SUG-01...
 * Guaranteed to be unique within the organization.
 */
export const generateItemSku = async (organizationId, itemName, categoryName, session = null) => {
    let prefix = "";
    const cleanName = (itemName || "").replace(/[^a-zA-Z0-9\s]/g, " ").trim();
    const words = cleanName.split(/\s+/).filter(Boolean);

    if (words.length >= 2) {
        prefix = words.slice(0, 4).map((w) => w[0].toUpperCase()).join("");
    } else if (words.length === 1 && words[0].length >= 2) {
        prefix = words[0].slice(0, 3).toUpperCase();
    }

    if (prefix.length < 2 && categoryName) {
        const cleanCat = categoryName.replace(/[^a-zA-Z0-9\s]/g, " ").trim();
        const catWords = cleanCat.split(/\s+/).filter(Boolean);
        if (catWords.length >= 2) {
            prefix = catWords.slice(0, 3).map((w) => w[0].toUpperCase()).join("");
        } else if (catWords.length === 1 && catWords[0].length >= 2) {
            prefix = catWords[0].slice(0, 3).toUpperCase();
        }
    }

    if (prefix.length < 2) {
        prefix = "ITM";
    }

    // Find all existing SKUs matching prefix-number in this organization
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`^${escapedPrefix}-(\\d+)$`, "i");

    const existingItems = await Item.find({
        organizationId,
        sku: { $regex: regex },
    }).select("sku").session(session).lean();

    const usedNumbers = new Set();
    for (const item of existingItems) {
        if (!item.sku) continue;
        const match = item.sku.match(regex);
        if (match && match[1]) {
            usedNumbers.add(parseInt(match[1], 10));
        }
    }

    let num = 1;
    while (usedNumbers.has(num)) {
        num++;
    }

    const formattedNum = String(num).padStart(2, "0");
    let candidateSku = `${prefix}-${formattedNum}`;

    // Double check against exact match
    let safetyCounter = num;
    while (await Item.exists({ organizationId, sku: candidateSku }).session(session)) {
        safetyCounter++;
        candidateSku = `${prefix}-${String(safetyCounter).padStart(2, "0")}`;
    }

    return candidateSku;
};

export const PRICE_BELOW_COST_MESSAGE = "Selling price can't be lower than cost price";

/**
 * A product may not sell below what it costs (equal is fine). Used when a
 * product is created or its prices are edited — never on stock in, where a
 * supplier raising the cost is real and must not block the stock.
 */
export function assertPriceNotBelowCost({ costPrice, sellingPrice }) {
    if (typeof costPrice === "number" && typeof sellingPrice === "number" && sellingPrice < costPrice) {
        throw new AppError(400, PRICE_BELOW_COST_MESSAGE, { code: "BUSINESS_RULE", field: "sellingPrice" });
    }
}

/**
 * Create a product and, optionally, the stock the shop already has of it —
 * all in one transaction. Each opening-stock row is recorded exactly like
 * POST /stock/add (what the setup wizard's opening stock step sends): a FIFO
 * batch at the item's cost price, a "purchase" movement and the branch's
 * stock total. If any row fails, the product is not created either.
 *
 * input: { organizationId, userId, data (validated createItemSchema value,
 *          without openingStock), openingStock: [{ branchId, quantity }],
 *          idempotencyKey }
 * Returns { item, openingStock, replayed }.
 *
 * Callers check who may add stock to which branch; this checks that each
 * branch belongs to the organization and is active.
 */
export async function createItem(input) {
    const { organizationId, idempotencyKey } = input;

    if (idempotencyKey) {
        const existing = await replay(organizationId, idempotencyKey);
        if (existing) return existing;
    }

    // After the replay check, so a retried key still returns the first item.
    assertPriceNotBelowCost(input.data);

    try {
        const result = await runInTransaction((session) => createInSession(input, session));
        return { ...result, replayed: false };
    } catch (err) {
        // Two identical requests at the same moment: the second one loses on
        // a unique index (the key, or the SKU both generated). Return the first.
        if (idempotencyKey && err?.code === 11000) {
            const existing = await replay(organizationId, idempotencyKey);
            if (existing) return existing;
        }
        throw err;
    }
}

async function replay(organizationId, idempotencyKey) {
    const item = await Item.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) });
    if (!item) return null;

    // The opening stock was the first stock in of each branch, saved in the
    // same transaction as the product (so it started from zero, right away).
    const movements = await StockMovement.find({
        organizationId,
        itemId: item._id,
        type: "purchase",
        previousQuantity: 0,
        createdAt: { $lte: new Date(item.createdAt.getTime() + 60_000) },
    }).sort({ createdAt: 1, _id: 1 }).lean();
    const seen = new Set();
    const openingStock = [];
    for (const m of movements) {
        const branchId = m.branchId.toString();
        if (seen.has(branchId)) continue;
        seen.add(branchId);
        openingStock.push({ branchId, quantity: m.quantity });
    }
    return { item, openingStock, replayed: true };
}

async function createInSession(input, session) {
    const { organizationId, userId, data, openingStock = [], idempotencyKey } = input;

    // Verify the category belongs to this org and is active
    const category = await Category.findOne({
        _id: data.categoryId,
        organizationId,
        isActive: true,
    }).session(session);
    if (!category) {
        throw new AppError(400, "Category not found or does not belong to your organization");
    }

    const value = { ...data };
    let sku = value.sku ? value.sku.trim().toUpperCase() : "";

    if (sku) {
        const existingSku = await Item.findOne({ organizationId, sku }).session(session);
        if (existingSku) {
            throw new AppError(
                400,
                `SKU "${sku}" is already in use by item "${existingSku.name}". Please enter a unique SKU.`,
                { code: "DUPLICATE", field: "sku" }
            );
        }
    } else {
        sku = await generateItemSku(organizationId, value.name, category.name, session);
    }

    if (!value.barcode || !value.barcode.trim()) {
        delete value.barcode; // blank = no barcode, not an empty-string barcode
    } else {
        const barcode = value.barcode.trim();
        const existingBarcode = await Item.findOne({ organizationId, barcode }).session(session);
        if (existingBarcode) {
            throw new AppError(400, `Barcode "${barcode}" is already in use by item "${existingBarcode.name}".`, {
                code: "DUPLICATE", field: "barcode",
            });
        }
        value.barcode = barcode;
    }

    // Check every branch first, so the message names the problem clearly.
    for (const [i, row] of openingStock.entries()) {
        await requireActiveBranch(organizationId, row.branchId, session, "Branch for opening stock");
        assertQtyForUnit(value.unit || "piece", row.quantity, { field: `openingStock.${i}.quantity`, itemName: value.name });
    }

    const [item] = await Item.create([{
        ...value,
        sku,
        organizationId,
        ...(idempotencyKey ? { clientRequestId: idempotencyKey } : {}),
    }], { session });

    const results = [];
    for (const row of openingStock) {
        await addStockInSession({
            organizationId,
            userId,
            itemId: item._id,
            branchId: row.branchId,
            quantity: row.quantity,
            opening: true,
        }, session);
        results.push({ branchId: row.branchId, quantity: row.quantity });
    }

    return { item, openingStock: results };
}
