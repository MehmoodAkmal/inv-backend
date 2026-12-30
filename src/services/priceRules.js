import { AppError, round2 } from "../utils/transaction.js";
import { unitAllowsDecimals } from "../utils/quantity.js";

/**
 * Prices of a product "agreed with the customer" (plans/open-price.md). Used
 * where a usual price is saved: the product form, stock in and bills.
 */

/** 400 on `field`: the usual price (0 = none) can't be below the lowest price for staff. */
export function assertUsualNotBelowLowest({ usualPrice, minPrice, field = "sellingPrice" }) {
    if (usualPrice > 0 && minPrice > 0 && round2(usualPrice) < round2(minPrice)) {
        throw new AppError(400, `The usual price can't be lower than the lowest price (${round2(minPrice)})`,
            { code: "BUSINESS_RULE", field });
    }
}

/**
 * The pack rules that need the product's unit (plans/loose-sale.md section 5):
 * a whole size for a product counted in whole units, and "1 bag = 50 bag" makes
 * no sense. The rest is in validation/item.js.
 */
export function assertPackForUnit(unit, pack) {
    if (!pack) return;
    const refuse = (field, message) => { throw new AppError(400, message, { code: "VALIDATION_ERROR", field }); };
    if (pack.name === unit) refuse("pack.name", `This product is already counted in ${unit}. Choose another pack, or another unit.`);
    if (!unitAllowsDecimals(unit) && !Number.isInteger(pack.size)) {
        refuse("pack.size", `This product is counted in whole ${unit}: enter a whole number`);
    }
}
