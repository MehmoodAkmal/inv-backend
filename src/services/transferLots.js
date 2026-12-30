import { round2 } from "../utils/transaction.js";
import { lineAmount, roundQty } from "../utils/quantity.js";

/**
 * Pure helpers for transfer lots. They live outside transferService so the
 * ledger rules can use them without importing a service (no import cycle).
 */

/**
 * Split a line's sent lots into what arrived and what is missing. The units
 * that arrived are taken from the oldest lots first; the shortfall comes off
 * the newest lots.
 *
 * A lot with a `value` (its exact cost) is split without losing a paisa: what
 * arrived and the shortfall add up to it. Older transfers have none and use
 * quantity x cost.
 */
export function splitLots(allocations, receivedQty, fallbackCost) {
    const lots = allocations.length
        ? allocations.map((a) => ({ quantity: a.quantity, costPrice: a.costPrice, value: a.value }))
        : [{ quantity: receivedQty, costPrice: fallbackCost }];
    const received = [];
    let shortfallValue = 0;
    let left = receivedQty;
    for (const lot of lots) {
        const take = roundQty(Math.min(lot.quantity, left));
        if (lot.value === undefined || lot.value === null) {
            if (take > 0) received.push({ quantity: take, costPrice: lot.costPrice });
            shortfallValue += roundQty(lot.quantity - take) * lot.costPrice;
        } else {
            const value = take >= lot.quantity ? lot.value : Math.min(lot.value, lineAmount(take, lot.costPrice));
            if (take > 0) received.push({ quantity: take, costPrice: lot.costPrice, value });
            shortfallValue += lot.value - value;
        }
        left = roundQty(left - take);
    }
    return { received, shortfallValue: round2(shortfallValue) };
}
