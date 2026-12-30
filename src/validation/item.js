import joi from "joi";
import { PACK_NAMES } from "../Schemas/item.js";
import { hasValidDecimals, qty } from "../utils/quantity.js";

const UNITS = ["kg", "bag", "piece", "litre", "box"];

// "Agreed with the customer" (plans/open-price.md). A product is fixed, daily or
// open, never two of them. Only the owner may switch it or set the lowest price.
const openPrice = () => joi.boolean().when("dailyRate", { is: true, then: joi.valid(false) })
    .messages({ "any.only": "A product can't have a daily rate and an agreed price together" });
const minPrice = () => joi.number().min(0).allow(null); // null = no lowest price

// "1 bag = 50 kg", always sent as a whole; null = no pack. What depends on the
// unit is checked in services/priceRules.js (assertPackForUnit).
const pack = () => joi.object({
    name: joi.string().valid(...PACK_NAMES).required(),
    size: joi.number().positive().required()
        .custom((value, helpers) => (hasValidDecimals(value) ? value : helpers.error("pack.decimals")))
        .messages({
            "number.positive": "The size must be more than 0",
            "pack.decimals": "The size can have at most 3 decimal places",
        }),
    // Own price of a whole pack, fixed products only (services/itemService.js). None = size x selling price.
    price: joi.number().positive().empty(null)
        .custom((value, helpers) => (Math.abs(value * 100 - Math.round(value * 100)) < 1e-4 ? value : helpers.error("pack.paisa")))
        .messages({
            "number.positive": "The price must be more than 0",
            "pack.paisa": "The price can have at most 2 decimal places",
        }),
}).allow(null);

const repackSize = () => joi.number().positive()
    .custom((value, helpers) => (hasValidDecimals(value) ? value : helpers.error("pack.decimals")))
    .messages({
        "number.positive": "The size must be more than 0",
        "pack.decimals": "The size can have at most 3 decimal places",
    });

/** POST /items/:id/repack */
export const repackSchema = joi.object({
    toItemId: joi.string().hex().length(24).required(),
    size: repackSize().required(),
    moveBarcode: joi.boolean().default(false),
});
/** GET /items/:id/repack-check */
export const repackCheckSchema = joi.object({
    toItemId: joi.string().hex().length(24),
    size: repackSize(),
});

export const createItemSchema = joi.object({
    categoryId: joi.string().hex().length(24).required(),
    name: joi.string().min(2).max(150).trim().required(),
    sku: joi.string().max(50).trim().optional().allow(""),
    barcode: joi.string().max(100).trim().optional().allow(""),
    unit: joi.string().valid(...UNITS).default("piece"),
    costPrice: joi.number().min(0).required(),
    // Open products: the usual price, 0 = none
    sellingPrice: joi.number().min(0).when("openPrice", { is: true, then: joi.number().default(0), otherwise: joi.required() }),
    reorderLevel: joi.number().min(0).default(0),
    dailyRate: joi.boolean().optional(), // "Rate changes daily": only the owner may switch it
    openPrice: openPrice(),
    minPrice: minPrice(),
    pack: pack(),
    // Stock the shop already has, added in the same transaction as the item
    // (same rules as POST /stock/add: any positive quantity).
    openingStock: joi.array().max(50).items(joi.object({
        branchId: joi.string().hex().length(24).required(),
        quantity: qty().required(),
    })).unique("branchId").optional().messages({
        "array.unique": "Each branch can be listed only once in opening stock",
        "array.max": "Opening stock can have at most 50 branches",
    }),
});

export const updateItemSchema = joi.object({
    categoryId: joi.string().hex().length(24).optional(),
    name: joi.string().min(2).max(150).trim().optional(),
    sku: joi.string().max(50).trim().optional().allow(""),
    barcode: joi.string().max(100).trim().optional().allow("", null), // empty removes it
    unit: joi.string().valid(...UNITS).optional(),
    costPrice: joi.number().min(0).optional(),
    sellingPrice: joi.number().min(0).optional(),
    reorderLevel: joi.number().min(0).optional(),
    isActive: joi.boolean().optional(),
    dailyRate: joi.boolean().optional(),
    openPrice: openPrice(),
    minPrice: minPrice(),
    pack: pack(),
}).min(1);
