import joi from "joi";
import { BILL_NUMBER_MAX, PURCHASE_MAX_LINES, PURCHASE_NOTE_MAX } from "../Schemas/purchase.js";
import { objectId } from "../utils/controllerHelpers.js";
import { parseDateString, todayLocal } from "../utils/period.js";
import { hasValidDecimals, qty } from "../utils/quantity.js";

const DAY = "The bill date must be a real date";
const FUTURE = "The bill date cannot be after today";

/** "YYYY-MM-DD", a real day, not after today in Pakistan. */
const billDate = () => joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
    try { parseDateString(value); } catch { return helpers.error("bill.day"); }
    return value > todayLocal() ? helpers.error("bill.future") : value;
}).messages({ "string.pattern.base": DAY, "bill.day": DAY, "bill.future": FUTURE });

const BOTH = "Enter packs, or a quantity and a cost, not both";
const PACK_ONLY = "This needs the number of packs too";
/** A field of a line typed in packs, or of one typed in units: required on one, a 400 on the other. */
const onPacks = (field) => field.when("packs", { is: joi.exist(), then: joi.required(), otherwise: joi.forbidden() })
    .messages({ "any.unknown": PACK_ONLY });
const onUnits = (field) => field.when("packs", { is: joi.exist(), then: joi.forbidden(), otherwise: joi.required() })
    .messages({ "any.unknown": BOTH });
/** Refuses a value with too many decimals. */
const decimals = (field, check, message) => field
    .custom((value, helpers) => (check(value) ? value : helpers.error("bill.decimals"))).messages({ "bill.decimals": message });
const isPaisa = (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-4;

/**
 * POST /purchases (plans/purchase-bills.md section 3). A line is typed in units
 * (quantity, costPrice) or in packs (packs, packSize, packCost; loose-sale.md 5).
 */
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
        quantity:     onUnits(qty()),
        costPrice:    onUnits(joi.number().min(0)),
        packs:        joi.number().integer().min(1),
        packSize:     onPacks(decimals(joi.number().positive(), hasValidDecimals, "The size can have at most 3 decimal places")),
        packCost:     onPacks(decimals(joi.number().min(0), isPaisa, "The cost can have at most 2 decimal places")),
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
