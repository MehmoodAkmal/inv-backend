import { AppError, round2 } from "../utils/transaction.js";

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
