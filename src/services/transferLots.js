import { round2 } from "../utils/transaction.js";

/**
 * Pure helpers for transfer lots. They live outside transferService so the
 * ledger rules can use them without importing a service (no import cycle).
 */

/**
 * Split a line's sent lots into what arrived and what is missing. The units
 * that arrived are taken from the oldest lots first; the shortfall comes off
 * the newest lots.
 */
export function splitLots(allocations, receivedQty, fallbackCost) {
    const lots = allocations.length
        ? allocations.map((a) => ({ quantity: a.quantity, costPrice: a.costPrice }))
        : [{ quantity: receivedQty, costPrice: fallbackCost }];
    const received = [];
    let shortfallValue = 0;
    let left = receivedQty;
    for (const lot of lots) {
        const take = Math.min(lot.quantity, left);
        if (take > 0) received.push({ quantity: take, costPrice: lot.costPrice });
        shortfallValue += (lot.quantity - take) * lot.costPrice;
        left -= take;
    }
    return { received, shortfallValue: round2(shortfallValue) };
}
