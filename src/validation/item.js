import joi from "joi";
import { qty } from "../utils/quantity.js";

const UNITS = ["kg", "bag", "piece", "litre", "box"];

export const createItemSchema = joi.object({
    categoryId: joi.string().hex().length(24).required(),
    name: joi.string().min(2).max(150).trim().required(),
    sku: joi.string().max(50).trim().optional().allow(""),
    barcode: joi.string().max(100).trim().optional().allow(""),
    unit: joi.string().valid(...UNITS).default("piece"),
    costPrice: joi.number().min(0).required(),
    sellingPrice: joi.number().min(0).required(),
    reorderLevel: joi.number().min(0).default(0),
    dailyRate: joi.boolean().optional(), // "Rate changes daily": only the owner may switch it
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
}).min(1);
