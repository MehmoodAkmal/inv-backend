import joi from "joi";
import { BILL_NUMBER_MAX, PURCHASE_MAX_LINES, PURCHASE_NOTE_MAX } from "../Schemas/purchase.js";
import { objectId } from "../utils/controllerHelpers.js";
import { parseDateString, todayLocal } from "../utils/period.js";
import { qty } from "../utils/quantity.js";

const DAY = "The bill date must be a real date";
const FUTURE = "The bill date cannot be after today";

/** "YYYY-MM-DD", a real day, not after today in Pakistan. */
const billDate = () => joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
    try { parseDateString(value); } catch { return helpers.error("bill.day"); }
    return value > todayLocal() ? helpers.error("bill.future") : value;
}).messages({ "string.pattern.base": DAY, "bill.day": DAY, "bill.future": FUTURE });

/** POST /purchases (plans/purchase-bills.md section 3). */
export const createPurchaseSchema = joi.object({
    branchId:          objectId().required(),
    supplierId:        objectId().allow(null, ""),
    billNumber:        joi.string().trim().max(BILL_NUMBER_MAX).allow(null, ""),
    billDate:          billDate().allow(null, ""),
    note:              joi.string().trim().max(PURCHASE_NOTE_MAX).allow(null, ""),
    paidAmount:        joi.number().min(0),
    paidFromAccountId: objectId().allow(null, ""),
    confirmDuplicate:  joi.boolean().default(false),
    lines: joi.array().min(1).max(PURCHASE_MAX_LINES).required().items(joi.object({
        itemId:       objectId().required(),
        quantity:     qty().required(),
        costPrice:    joi.number().min(0).required(),
        sellingPrice: joi.number().min(0),
        batchNumber:  joi.string().trim().max(50).allow(null, ""),
    })).messages({
        "array.min": "Add at least one product",
        "array.max": `A bill can have at most ${PURCHASE_MAX_LINES} products`,
    }),
});

/** GET /purchases */
export const listPurchasesSchema = joi.object({
    supplierId: objectId().allow(""),
    branchId:   objectId().allow(""),
    search:     joi.string().trim().max(BILL_NUMBER_MAX).allow(""),
    page:       joi.number().integer().min(1).default(1),
    limit:      joi.number().integer().min(1).max(100).default(20),
});
