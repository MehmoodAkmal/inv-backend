import { round2 } from "../utils/transaction.js";
import { lineAmount, QTY_MIN, roundQty, unitAllowsDecimals } from "../utils/quantity.js";

/**
 * What one sale line is worth (plans/loose-sale.md section 5). A line is sold
 * by weight or count, by amount ("Rs 50 of sugar") or in whole packs:
 *
 *   quantity, sellingPrice                      quantity x price
 *   the same + amount                           the amount
 *   the same + packs, packPrice                 packs x packPrice
 *
 * quantity is always in the product's unit. Pure functions, shared by the sale
 * and its returns.
 */

const PAISA = 0.01;
const EPS = 1e-6; // float noise only
const isSet = (v) => v !== undefined && v !== null;

/** The money of a line. `times` is quantity x price; the Counter's own maths is passed where that matters. */
export function lineMoney(line, quantity, times = lineAmount) {
    if (isSet(line.amount)) return round2(line.amount);
    if (isSet(line.packs)) return round2(line.packs * line.packPrice);
    return times(quantity, line.sellingPrice);
}

/** The price the seller gave: of a whole pack on a pack line, else of one unit. */
export const givenPrice = (line) => (isSet(line.packs) ? line.packPrice : line.sellingPrice);

/**
 * Does the amount belong to this weight at this price? The weight is rounded
 * down to a gram, so the amount may be up to one gram's worth above weight x
 * price. One paisa of slack. Only for products sold in fractions.
 */
export function amountFits({ unit, quantity, price, amount }) {
    const above = amount - quantity * price;
    return unitAllowsDecimals(unit) && above >= -PAISA - EPS && above <= price * QTY_MIN + PAISA + EPS;
}

/** Is a pack line made of the pack the product has now? */
export const packFits = ({ item, line, quantity }) => Boolean(item.pack) && roundQty(line.packs * item.pack.size) === quantity;

/**
 * What a whole pack costs now: the product's own pack price, else size x `rate`.
 * Daily and open products never have a pack price.
 */
export const packPriceAt = (item, rate) => (
    isSet(item.pack.price) && item.dailyRate !== true && item.openPrice !== true ? item.pack.price : lineAmount(item.pack.size, rate)
);

/**
 * The price (of one unit, of a whole pack on a pack line) to suggest for a line
 * refused below cost: what its goods cost per unit or pack, rounded up to the
 * paisa. Rounding of the line total lets a slightly lower price pass too, but
 * the shopkeeper expects the cost he knows (260, not 259.99). Typed back at the
 * Counter it must be accepted, so it goes up where that rounding asks for more.
 * `allocations`: the lots taken, oldest first; together the whole quantity.
 *
 * A new price keeps the weight of a normal line. On an amount line it keeps the
 * amount and gives another weight (rounded down to a gram), so there it is the
 * cost per unit of the goods the amount pays for.
 */
export function lowestPriceAtCost({ line, quantity, cost, allocations }) {
    const cents = (n) => Math.round(n * 100);
    const units = line.packs ?? quantity;
    let perUnit = allocations.reduce((s, a) => s + a.quantity * a.costPrice, 0) / units;
    if (isSet(line.amount)) {
        let left = line.amount;
        let weight = 0;
        for (const a of allocations) {
            const lot = a.quantity * a.costPrice;
            if (lot > left) { weight += left / a.costPrice; break; }
            weight += a.quantity;
            left -= lot;
        }
        const price = line.amount / weight;
        if (weight >= QTY_MIN) return Math.ceil(price * 100 - EPS) / 100;
        // The amount does not even pay for a gram: the Counter keeps the weight.
        perUnit = Math.max(perUnit, price);
    }
    let price = Math.ceil(perUnit * 100 - EPS);
    while (cents(lineAmount(units, price / 100)) < cents(cost)) price += 1;
    return price / 100;
}

/** A number of 0 or more, also when it came as text. undefined for anything else. */
function readNumber(v) {
    const n = typeof v === "string" && v.trim() ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Offline lines as they are recorded. The customer has paid, so amount, packs
 * and packPrice that make no sense never refuse the sale. Such a line (`broken`)
 * is saved as sold by amount:
 *  - its quantity x price when the sale then adds up to what was paid;
 *  - else what is left of the money paid after the other lines (a cash sale is
 *    always paid in full; a credit sale only when more was paid than it would
 *    come to). Several such lines share it by their quantity x price.
 * The money is what the customer paid, the stock is the quantity that was sent.
 */
export function readOfflineLines({ items, quantities, paymentType, amountPaid, discount }) {
    const lines = items.map(({ amount, packs, packPrice, ...line }) => {
        const pack = isSet(packs) || isSet(packPrice);
        if (!isSet(amount) && !pack) return line;
        const read = { amount: readNumber(amount), packs: readNumber(packs), packPrice: readNumber(packPrice) };
        if (!pack && read.amount !== undefined) return { ...line, amount: round2(read.amount) };
        if (!isSet(amount) && Number.isSafeInteger(read.packs) && read.packs >= 1 && read.packPrice !== undefined) {
            return { ...line, packs: read.packs, packPrice: round2(read.packPrice) };
        }
        return { ...line, broken: true };
    });
    const broken = lines.filter((l) => l.broken);
    if (!broken.length) return lines;

    for (const [i, line] of lines.entries()) if (line.broken) line.amount = lineAmount(quantities[i], line.sellingPrice);
    const add = (rows) => round2(rows.reduce((s, l) => s + lineMoney(l, quantities[lines.indexOf(l)]), 0));
    const plain = add(broken);
    const left = round2(amountPaid + discount - add(lines.filter((l) => !l.broken)));
    const paidRight = Math.abs(left - plain) <= lines.length * PAISA + EPS;
    if (left < 0 || paidRight || (paymentType !== "cash" && left < plain)) return lines;

    let given = 0;
    for (const [i, line] of broken.entries()) {
        const share = plain > 0 ? round2((left * line.amount) / plain) : 0;
        line.amount = i === broken.length - 1 ? round2(left - given) : Math.min(share, round2(left - given));
        given = round2(given + line.amount);
    }
    return lines;
}

/**
 * Money of `quantity` more units of a sale line coming back, after `before`
 * units came back already: { gross, discountShare }. An amount or pack line has
 * no price per unit that gives its total back, so it is a share of the total,
 * worked out as a difference: the parts add up to exactly what was paid.
 */
export function returnedMoney({ sale, line, before, quantity }) {
    const discountOf = (gross) => (sale.subtotal > 0 ? round2(((sale.discount || 0) * gross) / sale.subtotal) : 0);
    if (!isSet(line.amount) && !isSet(line.packs)) {
        const gross = lineAmount(quantity, line.sellingPrice);
        return { gross, discountShare: discountOf(gross) };
    }
    const upTo = (units) => (units >= line.quantity ? line.lineTotal : round2((line.lineTotal * units) / line.quantity));
    const [from, to] = [upTo(before), upTo(roundQty(before + quantity))];
    return { gross: round2(to - from), discountShare: round2(discountOf(to) - discountOf(from)) };
}
