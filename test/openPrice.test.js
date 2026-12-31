// Open price, Step 2 (Backend): the type and the lowest price of a product, the
// switches, the price rules on a sale (the worked examples of plans/open-price.md
// section 4), the Counter's catalog, stock in and bills, and the two totals.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser, addBranch } from "./helpers.js";
import Item from "../src/Schemas/item.js";
import Category from "../src/Schemas/category.js";
import Sale from "../src/Schemas/sale.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import RateSheet from "../src/Schemas/rateSheet.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import { todayLocal } from "../src/utils/period.js";
import { startLedger } from "../src/services/ledger/startLedger.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `open-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, field) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
    if (field) assert.deepEqual(Object.keys(res.body.errors ?? {}), [field], JSON.stringify(res.body));
    return res.body;
};
const raw = (item) => Item.findById(item._id).lean();
const allow = async (ctx, person, permissions) => ok(await ctx.api.put(`/permissions/users/${person.user._id}`, { permissions }));
const left = async (ctx, item) => (await Stock.findOne({ branchId: ctx.branch._id, itemId: item._id }).lean()).quantity;
/** The fields that tell the type, as stored. */
const type = async (item) => {
    const doc = await raw(item);
    return Object.fromEntries(["sellingPrice", "openPrice", "minPrice", "dailyRate", "rateDay"].filter((f) => f in doc).map((f) => [f, doc[f]]));
};

const open = (ctx, overrides = {}) => createItem(ctx, {
    name: `DAP ${++n}`, unit: "bag", costPrice: 1000, sellingPrice: 1200, openPrice: true, ...overrides,
});

/** DAP (open, cost 1000, usual 1200) and rice (fixed, 300, 330), 100 of each. `dap` changes the DAP. */
async function shop({ dap = {}, ledger = false } = {}) {
    const ctx = await seedOrg();
    if (ledger) await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
    const DAP = await open(ctx, dap);
    const rice = await createItem(ctx, { name: "Rice", unit: "kg", costPrice: 300, sellingPrice: 330 });
    await stockIn(ctx, DAP._id, 100);
    await stockIn(ctx, rice._id, 100);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, DAP, rice, cashier, manager };
}

const sale = (ctx, lines, { discount = 0, ...extra } = {}) => ({
    branchId: String(ctx.branch._id), paymentType: "cash", discount,
    items: lines.map(([item, quantity, sellingPrice]) => ({ itemId: item._id, quantity, sellingPrice })),
    amountPaid: Math.round(lines.reduce((s, [, q, p]) => s + Math.round(q * p * 100), 0) - discount * 100) / 100,
    ...extra,
});
const sell = (person, ctx, lines, extra) => person.api.post("/sales", sale(ctx, lines, extra));
const sellOffline = (person, ctx, lines, extra) =>
    person.api.post("/sales", sale(ctx, lines, { offline: true, soldAt: new Date().toISOString(), ...extra }), key());

/** Nothing in the answer to staff is, or contains, the cost. */
const hidesCost = (body, ...costs) => {
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /cost/i, text);
    for (const cost of costs) assert.doesNotMatch(text.replaceAll(",", ""), new RegExp(`(?<![\\w.])${cost}(?![\\w])`), text);
};

describe("sales: the worked examples", () => {
    test("1: 1100 without a lowest price is sold; usual and agreed price are kept, the real cost is in the books", async () => {
        const { ctx, DAP, cashier } = await shop({ ledger: true });
        const data = ok(await sell(cashier, ctx, [[DAP, 1, 1100]]), 201);
        assert.deepEqual([data.items[0].usualPrice, data.items[0].sellingPrice, "lowestPrice" in data.items[0], data.items[0].listPrice],
            [1200, 1100, false, null]);
        assert.equal(data.needsReview, false);
        hidesCost(data);
        const saved = await Sale.findById(data._id).lean();
        assert.equal(saved.items[0].lineTotal - saved.items[0].costPriceAtSale, 100);
        const cogs = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cogs" }).lean();
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceId: saved._id }).lean();
        assert.equal(entry.lines.find((l) => String(l.accountId) === String(cogs._id)).debit, 1000);

        const detail = ok(await cashier.api.get(`/sales/${data._id}`));
        assert.equal(detail.items[0].usualPrice, 1200);
        assert.equal(detail.createdBy.firstName, "cashier");
    });

    test("2: below the lowest price is refused with that price, for cashier and manager, and nothing is taken", async () => {
        const { ctx, DAP, cashier, manager } = await shop({ dap: { minPrice: 1050 } });
        await allow(ctx, manager, { sales: { editPrice: true } });
        for (const person of [cashier, manager]) {
            const body = refused(await sell(person, ctx, [[DAP, 1, 1040]]), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
            assert.deepEqual([body.itemId, body.itemName, body.lowestPrice], [DAP._id, DAP.name, 1050]);
            assert.match(body.message, /1050/);
            hidesCost(body, 1000);
        }
        assert.equal(await left(ctx, DAP), 100);
        ok(await sell(cashier, ctx, [[DAP, 1, 1050]]), 201);
    });

    test("3: below cost without a lowest price is refused, and the cost is not named", async () => {
        const { ctx, DAP, rice, cashier } = await shop();
        const body = refused(await sell(cashier, ctx, [[rice, 1, 330], [DAP, 1, 990]]), 403, "PRICE_TOO_LOW", "items.1.sellingPrice");
        assert.deepEqual(Object.keys(body).sort(), ["code", "errors", "itemId", "itemName", "message", "success"]);
        assert.equal(body.itemId, DAP._id);
        hidesCost(body, 1000);
    });

    test("below both, the lowest price is named; above a lowest price under cost, neither", async () => {
        const { ctx, DAP, cashier } = await shop({ dap: { minPrice: 950 } });
        const both = refused(await sell(cashier, ctx, [[DAP, 1, 900]]), 403, "PRICE_TOO_LOW");
        assert.equal(both.lowestPrice, 950);
        hidesCost(both, 1000);
        const cost = refused(await sell(cashier, ctx, [[DAP, 1, 960]]), 403, "PRICE_TOO_LOW");
        assert.equal("lowestPrice" in cost, false);
        hidesCost(cost, 1000, 950);
    });

    test("4: no usual price: 1150 is sold, with nothing to compare", async () => {
        const { ctx, DAP, cashier } = await shop({ dap: { sellingPrice: undefined } });
        assert.equal(DAP.sellingPrice, 0);
        const data = ok(await sell(cashier, ctx, [[DAP, 1, 1150]]), 201);
        for (const f of ["usualPrice", "lowestPrice"]) assert.equal(f in data.items[0], false, f);
    });

    test("6 and 7: a 5% discount is fine above cost, and refused below the lowest price", async () => {
        const a = await shop();
        ok(await sell(a.cashier, a.ctx, [[a.DAP, 1, 1100]], { discount: 55 }), 201);
        const b = await shop({ dap: { minPrice: 1050 } });
        const body = refused(await sell(b.cashier, b.ctx, [[b.DAP, 1, 1100]], { discount: 55 }), 403, "PRICE_TOO_LOW", "discount");
        assert.equal("itemId" in body, false);
        hidesCost(body, 1000);
        ok(await sell(b.cashier, b.ctx, [[b.DAP, 1, 1100]], { discount: 50 }), 201);
    });

    test("8: Rs 60 off is over the cashier's 5%, as today", async () => {
        const { ctx, DAP, cashier } = await shop();
        refused(await sell(cashier, ctx, [[DAP, 1, 1100]], { discount: 60 }), 403, "DISCOUNT_LIMIT", "discount");
    });

    test("9: the discount may reach the sum of the floors and not a paisa more", async () => {
        const { ctx, DAP, rice, manager } = await shop({ dap: { minPrice: 1050 } });
        const cart = [[DAP, 1, 1100], [rice, 5, 330]];
        for (const discount of [201, 200.01]) refused(await sell(manager, ctx, cart, { discount }), 403, "PRICE_TOO_LOW", "discount");
        assert.equal(ok(await sell(manager, ctx, cart, { discount: 200 }), 201).totalAmount, 2550);
    });

    test("10: profit on the rice does not cover an open line below cost", async () => {
        const { ctx, DAP, rice, manager } = await shop();
        const body = refused(await sell(manager, ctx, [[DAP, 1, 900], [rice, 5, 330]]), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
        hidesCost(body, 1000);
    });

    test("11 and 12: the owner may go below the lowest price, but not below cost and not to 0", async () => {
        const { ctx, DAP } = await shop({ dap: { minPrice: 1050 } });
        const data = ok(await sell(ctx, ctx, [[DAP, 1, 1020]]), 201);
        assert.deepEqual([data.items[0].costPriceAtSale, data.items[0].lowestPrice, data.needsReview], [1000, 1050, false]);
        refused(await sell(ctx, ctx, [[DAP, 1, 900]]), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
        refused(await sell(ctx, ctx, [[DAP, 1, 1100]], { discount: 300 }), 403, "PRICE_TOO_LOW", "discount");
        refused(await sell(ctx, ctx, [[DAP, 1, 0]]), 400, "PRICE_REQUIRED", "items.0.sellingPrice");
    });

    test("13 and 14: the real FIFO cost of the goods taken counts, not the cost on the product", async () => {
        const ctx = await seedOrg();
        const DAP = await open(ctx);
        await stockIn(ctx, DAP._id, 2, 950);
        await stockIn(ctx, DAP._id, 10, 1080);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        hidesCost(refused(await sell(cashier, ctx, [[DAP, 4, 1000]]), 403, "PRICE_TOO_LOW", "items.0.sellingPrice"), 950, 1080, 1015, 4060);
        assert.equal(await left(ctx, DAP), 12);
        const data = ok(await sell(cashier, ctx, [[DAP, 3, 1000]]), 201);
        assert.equal((await Sale.findById(data._id).lean()).items[0].costPriceAtSale, 2980 / 3); // not rounded
    });

    test("15: 2.345 kg at 333.33, cost 300", async () => {
        const ctx = await seedOrg();
        const item = await open(ctx, { unit: "kg", costPrice: 300, sellingPrice: 0 });
        await stockIn(ctx, item._id, 10);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal(ok(await sell(cashier, ctx, [[item, 2.345, 333.33]]), 201).totalAmount, 781.66);
    });

    test("a plain sale exactly at the lowest price is never refused for rounding", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const rice = await createItem(ctx, { unit: "kg", costPrice: 330, sellingPrice: 330 });
        await stockIn(ctx, rice._id, 100);
        for (const price of [19.99, 145, 333.33, 1050.05]) {
            // Once above cost, once equal to it with the goods from several lots
            for (const costPrice of [price - 5, price]) {
                const item = await open(ctx, { unit: "kg", costPrice, sellingPrice: 0, minPrice: price });
                for (const lot of [1.115, 0.335, 2.222, 50]) await stockIn(ctx, item._id, lot);
                for (const q of [0.235, 1.005, 2.5, 2.675, 0.333, 0.001, 7]) {
                    ok(await sell(cashier, ctx, [[item, q, price]]), 201);
                    ok(await sell(cashier, ctx, [[item, q, price], [rice, 0.335, 330], [item, 0.145, price]]), 201);
                }
                refused(await sell(cashier, ctx, [[item, 1, price], [rice, 1, 330]], { discount: 0.01 }), 403, "PRICE_TOO_LOW", "discount");
            }
        }
    });
});

describe("sales: a line without a price, and carts with other products", () => {
    test("an open line at 0 in a mixed cart is refused for everyone, before any other rule", async () => {
        const { ctx, DAP, rice, cashier, manager } = await shop();
        for (const person of [cashier, manager, ctx]) {
            for (const price of [0, 0.004]) {
                const body = refused(await sell(person, ctx, [[rice, 1, 330], [DAP, 1, price]], { discount: 300 }), 400, "PRICE_REQUIRED", "items.1.sellingPrice");
                assert.deepEqual([body.itemId, body.itemName], [DAP._id, DAP.name]);
            }
        }
        assert.equal(await left(ctx, rice), 100);
    });

    test("offline it is kept and flagged, for the owner too", async () => {
        const { ctx, DAP, rice, cashier } = await shop();
        for (const lines of [[[DAP, 1, 0]], [[rice, 10, 330], [DAP, 1, 0]]]) {
            assert.deepEqual(ok(await sellOffline(cashier, ctx, lines), 201).reviewReasons, ["price_low", "below_cost"]);
            assert.deepEqual(ok(await sellOffline(ctx, ctx, lines), 201).reviewReasons, ["price_low", "below_cost"]);
        }
    });

    test("a fixed product at Rs 0 still sells, and a fixed price is still guarded", async () => {
        const { ctx, DAP, rice, cashier } = await shop();
        const gift = await createItem(ctx, { name: "Gift", costPrice: 0, sellingPrice: 0 });
        await stockIn(ctx, gift._id, 10);
        ok(await sell(cashier, ctx, [[gift, 1, 0], [rice, 1, 330]]), 201);
        ok(await sell(cashier, ctx, [[gift, 1, 0], [DAP, 1, 1100]]), 201);
        const res = await sell(cashier, ctx, [[DAP, 1, 1100], [rice, 1, 325]]);
        assert.equal(res.status, 403);
        assert.equal(res.body.message, "You can't change the price of \"Rice\". Its price is 330.");
    });

    test("next to an open line, a fixed product below its cost is BELOW_COST as in any cart, not a discount to reduce", async () => {
        const { ctx, DAP, rice, cashier } = await shop();
        await Item.updateOne({ _id: rice._id }, { $set: { sellingPrice: 280 } });
        refused(await sell(cashier, ctx, [[rice, 5, 280]]), 403, "BELOW_COST", "discount");
        refused(await sell(cashier, ctx, [[DAP, 1, 1050], [rice, 5, 280]]), 403, "BELOW_COST", "discount");
        assert.deepEqual(ok(await sellOffline(cashier, ctx, [[DAP, 1, 1050], [rice, 5, 280]]), 201).reviewReasons, ["below_cost"]);
    });

    test("a daily product at the owner's loss sells in the same cart", async () => {
        const { ctx, DAP, cashier } = await shop({ dap: { minPrice: 1050 } });
        const tomato = await createItem(ctx, { unit: "kg", costPrice: 200, sellingPrice: 180, dailyRate: true });
        await stockIn(ctx, tomato._id, 10);
        ok(await sell(cashier, ctx, [[tomato, 2.335, 180], [DAP, 1, 1050]]), 201);
        refused(await sell(cashier, ctx, [[tomato, 2, 180], [DAP, 1, 1050]], { discount: 1 }), 403, "PRICE_TOO_LOW", "discount");
    });

    test("a repeated Idempotency-Key returns the first sale, also after the lowest price went up", async () => {
        const { ctx, DAP, cashier } = await shop();
        const headers = key();
        const body = sale(ctx, [[DAP, 1, 1100]]);
        const first = ok(await cashier.api.post("/sales", body, headers), 201);
        ok(await ctx.api.put(`/items/${DAP._id}`, { minPrice: 1150 }));
        const again = await cashier.api.post("/sales", body, headers);
        assert.equal(ok(again)._id, first._id);
        assert.equal(again.body.replayed, true);
        assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 1);
        assert.equal(await left(ctx, DAP), 99);
    });

    test("a returned line sold at 1100 refunds 1100", async () => {
        const { ctx, DAP, cashier } = await shop();
        const { _id, items } = ok(await sell(cashier, ctx, [[DAP, 2, 1100]]), 201);
        const back = ok(await ctx.api.post(`/sales/${_id}/returns`, { items: [{ itemId: items[0].itemId, quantity: 1 }] }, key()), 201);
        assert.equal((back.saleReturn ?? back).totalRefund, 1100);
    });

    test("another shop's open product can't be sold, changed or received", async () => {
        const mine = await shop();
        const other = await shop({ dap: { sellingPrice: 0, minPrice: 1050 } });
        const res = await sell(mine.ctx, mine.ctx, [[other.DAP, 1, 0]]);
        assert.equal(res.status, 400);
        assert.equal(res.body.code, undefined, "not PRICE_REQUIRED: it is not found");
        assert.equal((await mine.ctx.api.put(`/items/${other.DAP._id}`, { openPrice: false, sellingPrice: 5000 })).status, 404);
        assert.equal((await mine.ctx.api.post("/stock/add", {
            itemId: other.DAP._id, branchId: String(mine.ctx.branch._id), quantity: 1, sellingPrice: 5000,
        })).status, 400);
        assert.deepEqual(await type(other.DAP), { sellingPrice: 0, openPrice: true, minPrice: 1050 });
    });
});

// plans/forms-and-open-cost.md section 2
describe("the owner may not sell an open product below its cost either", () => {
    const EXTRA = ["belowCost", "lowestPrice", "maxDiscount"];
    const extra = (body) => Object.fromEntries(EXTRA.filter((k) => k in body).map((k) => [k, body[k]]));
    const tooLow = async (ctx, lines, index = 0, options = {}) => {
        const body = refused(await sell(ctx, ctx, lines, options), 403, "PRICE_TOO_LOW", `items.${index}.sellingPrice`);
        assert.equal(body.itemId, lines[index][0]._id);
        assert.equal(body.message, `"${body.itemName}" can't be sold below its cost. Write ${body.lowestPrice} or more.`);
        assert.deepEqual(extra(body), { belowCost: true, lowestPrice: body.lowestPrice });
        return body.lowestPrice;
    };
    const tooMuchOff = async (ctx, lines, discount) => {
        const body = refused(await sell(ctx, ctx, lines, { discount }), 403, "PRICE_TOO_LOW", "discount");
        assert.equal(body.message, `This discount takes the sale below cost. The most you can give is ${body.maxDiscount}.`);
        assert.deepEqual(extra(body), { belowCost: true, maxDiscount: body.maxDiscount });
        return body.maxDiscount;
    };
    /** A line as the Counter sends it, sold by amount or in packs too. */
    const line = (item, fields) => ({ items: [{ itemId: item._id, ...fields }], amountPaid: fields.amount ?? Math.round(fields.packs * fields.packPrice * 100) / 100 });

    test("1 and 2: at cost is sold, a rupee below is not, and the lowest price for staff does not count", async () => {
        const { ctx, DAP } = await shop({ dap: { costPrice: 18000, sellingPrice: 19000 } });
        assert.equal(await tooLow(ctx, [[DAP, 1, 17999]]), 18000);
        assert.equal(await left(ctx, DAP), 100, "nothing was taken");
        assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 0);
        ok(await sell(ctx, ctx, [[DAP, 1, 18000]]), 201);
        const low = await shop({ dap: { minPrice: 1050 } });
        ok(await sell(low.ctx, low.ctx, [[low.DAP, 1, 1020]]), 201);
    });

    test("3: a discount down to the cost, and not a paisa more", async () => {
        const { ctx, DAP } = await shop();
        assert.equal(await tooMuchOff(ctx, [[DAP, 1, 1100]], 100.01), 100);
        assert.equal(await left(ctx, DAP), 100);
        ok(await sell(ctx, ctx, [[DAP, 1, 1100]], { discount: 100 }), 201);
    });

    test("4, 5 and 6: other products may be sold at a loss, and the discount comes out of them first", async () => {
        const { ctx, DAP, rice } = await shop();
        const cart = [[DAP, 1, 1100], [rice, 5, 250]];
        ok(await sell(ctx, ctx, cart), 201);
        assert.equal(await tooMuchOff(ctx, cart, 1350.01), 1350);
        assert.equal(ok(await sell(ctx, ctx, cart, { discount: 1350 }), 201).totalAmount, 1000);
        assert.equal(await tooLow(ctx, [[rice, 5, 330], [DAP, 1, 900]], 1), 1000);
        ok(await sell(ctx, ctx, [[rice, 5, 200]], { discount: 900 }), 201); // no open product: as before
    });

    test("one open product's profit covers the discount of another, not a price below cost", async () => {
        const { ctx, DAP } = await shop();
        const urea = await open(ctx, { costPrice: 500 });
        await stockIn(ctx, urea._id, 10);
        const cart = [[DAP, 1, 1000], [urea, 1, 700]];
        assert.equal(await tooMuchOff(ctx, cart, 201), 200);
        ok(await sell(ctx, ctx, cart, { discount: 200 }), 201);
        assert.equal(await tooLow(ctx, [[DAP, 1, 999], [urea, 1, 700]]), 1000);
    });

    test("7: the cost of the lots taken counts, also when it does not divide evenly", async () => {
        const ctx = await seedOrg();
        const DAP = await open(ctx);
        await stockIn(ctx, DAP._id, 2, 950);
        await stockIn(ctx, DAP._id, 10, 1080);
        assert.equal(await tooLow(ctx, [[DAP, 4, 1000]]), 1015);
        assert.equal(await tooLow(ctx, [[DAP, 3, 993.33]]), 993.34);
        // The same product twice: the second line is given the dearer lot
        assert.equal(await tooLow(ctx, [[DAP, 2, 950], [DAP, 1, 1000]], 1), 1080);
        ok(await sell(ctx, ctx, [[DAP, 3, 993.34]]), 201);
    });

    /** What `quantity` costs per unit, from the oldest lots, rounded up to the paisa. */
    const costPerUnit = async (ctx, item, quantity) => {
        let [left, cost] = [quantity, 0];
        for (const lot of await StockBatch.find({ organizationId: ctx.org._id, itemId: item._id, remainingQuantity: { $gt: 0 } }).sort({ createdAt: 1, _id: 1 }).lean()) {
            const take = Math.min(lot.remainingQuantity, left);
            cost += take * lot.costPrice;
            left -= take;
        }
        return Math.ceil((cost / quantity) * 100 - 1e-6) / 100;
    };

    test("350 g of goods that cost 260 per kg: 260 is suggested, though 259.99 still passes", async () => {
        const ctx = await seedOrg();
        const item = await open(ctx, { unit: "kg", costPrice: 260, sellingPrice: 0 });
        await stockIn(ctx, item._id, 10, 260);
        assert.equal(await tooLow(ctx, [[item, 0.35, 200]]), 260);
        assert.equal(await tooLow(ctx, [[item, 0.35, 259.98]]), 260);
        ok(await sell(ctx, ctx, [[item, 0.35, 259.99]]), 201);
        ok(await sell(ctx, ctx, [[item, 0.35, 260]]), 201);
    });

    test("odd weights: the cost per unit is suggested, and accepted", async () => {
        const ctx = await seedOrg();
        for (const costPrice of [19.99, 145, 333.33, 1050.05]) {
            const item = await open(ctx, { unit: "kg", costPrice, sellingPrice: 0 });
            await stockIn(ctx, item._id, 0.335, costPrice);
            await stockIn(ctx, item._id, 1.115, Math.round(costPrice * 107) / 100);
            await stockIn(ctx, item._id, 100, costPrice);
            for (const q of [0.235, 2.345, 1.005, 0.333, 0.017, 7]) {
                const enough = await tooLow(ctx, [[item, q, 1]]);
                assert.equal(enough, await costPerUnit(ctx, item, q), `${q} at ${costPrice}`);
                ok(await sell(ctx, ctx, [[item, q, enough]]), 201);
            }
        }
    });

    test("8: whole bags: the price suggested is of a bag, also over two lots", async () => {
        const ctx = await seedOrg();
        const item = await open(ctx, { unit: "kg", costPrice: 100, sellingPrice: 0, pack: { name: "bag", size: 10 } });
        await stockIn(ctx, item._id, 15, 100);
        await stockIn(ctx, item._id, 100, 103.33);
        const bags = (packs, packPrice) => line(item, { quantity: packs * 10, sellingPrice: 0, packs, packPrice });
        const lowest = async (packs, price) => {
            const body = refused(await sell(ctx, ctx, [], bags(packs, price)), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
            assert.deepEqual(extra(body), { belowCost: true, lowestPrice: body.lowestPrice });
            return body.lowestPrice;
        };
        assert.equal(await lowest(1, 990), 1000);
        assert.equal(await lowest(3, 1000), 1016.65);
        assert.equal(await lowest(3, 1016.64), 1016.65);
        ok(await sell(ctx, ctx, [], bags(3, 1016.65)), 201);
        assert.equal(await lowest(7, 1033.29), 1033.3);
        ok(await sell(ctx, ctx, [], bags(7, 1033.3)), 201);
        // Half a kilo at 33.33 is 16.665: the rounded total would let 16.66 pass
        const small = await open(ctx, { unit: "kg", costPrice: 33.33, sellingPrice: 0, pack: { name: "packet", size: 0.5 } });
        await stockIn(ctx, small._id, 10, 33.33);
        const packet = (packPrice) => line(small, { quantity: 0.5, sellingPrice: 0, packs: 1, packPrice });
        assert.equal(refused(await sell(ctx, ctx, [], packet(16)), 403, "PRICE_TOO_LOW").lowestPrice, 16.67);
        ok(await sell(ctx, ctx, [], packet(16.67)), 201);
    });

    test("sold by amount: the cost per kilo of what the amount pays for is suggested, and accepted", async () => {
        const ctx = await seedOrg();
        // The Counter's own sum: the weight an amount buys, rounded down to a gram
        const byAmount = (item, amount, price) => line(item, { quantity: Math.floor((amount / price) * 1000 + 1e-6) / 1000, sellingPrice: price, amount });
        for (const lots of [[145], [200, 145], [145, 200]]) {
            for (const amount of [50, 33.33, 500, 7.5]) {
                const item = await open(ctx, { unit: "kg", costPrice: 145, sellingPrice: 0 });
                for (const [i, cost] of lots.entries()) await stockIn(ctx, item._id, i === lots.length - 1 ? 50 : 0.035, cost);
                const body = refused(await sell(ctx, ctx, [], byAmount(item, amount, 120)), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
                assert.deepEqual(extra(body), { belowCost: true, lowestPrice: body.lowestPrice });
                // The goods the amount pays for: the first 35 g, then the dearer or cheaper rest
                const first = lots.length > 1 ? Math.min(0.035, amount / lots[0]) : 0;
                const weight = first + (amount - first * lots[0]) / lots.at(-1);
                assert.equal(body.lowestPrice, Math.ceil((amount / weight) * 100 - 1e-6) / 100, `${amount} of ${lots}`);
                if (lots.length === 1) assert.equal(body.lowestPrice, 145);
                ok(await sell(ctx, ctx, [], byAmount(item, amount, body.lowestPrice)), 201);
            }
        }
        // Dear goods: five grams and a bit
        const saffron = await open(ctx, { unit: "kg", costPrice: 80000, sellingPrice: 0 });
        await stockIn(ctx, saffron._id, 1);
        const body = refused(await sell(ctx, ctx, [], byAmount(saffron, 402.68, 45000)), 403, "PRICE_TOO_LOW");
        assert.equal(body.lowestPrice, 80000);
        ok(await sell(ctx, ctx, [], byAmount(saffron, 402.68, body.lowestPrice)), 201);
    });

    test("9 to 12: offline it is kept and flagged", async () => {
        const { ctx, DAP, rice } = await shop({ dap: { minPrice: 1050 } });
        const reasons = async (...args) => ok(await sellOffline(ctx, ctx, ...args), 201).reviewReasons ?? [];
        assert.deepEqual(await reasons([[DAP, 1, 990]]), ["below_cost"]);
        assert.deepEqual(await reasons([[DAP, 1, 1100]], { discount: 200 }), ["below_cost"]);
        assert.deepEqual(await reasons([[DAP, 1, 0]]), ["price_low", "below_cost"]);
        assert.deepEqual(await reasons([[DAP, 1, 1020]]), []);
        assert.deepEqual(await reasons([[DAP, 1, 1100], [rice, 5, 250]]), [], "the loss is on the rice");
        assert.deepEqual(await reasons([[rice, 5, 200]], { discount: 900 }), [], "no open product: as before");
    });

    test("a repeated key returns the first sale, also when the goods cost more now; a refused key can be used again", async () => {
        const ctx = await seedOrg();
        const DAP = await open(ctx);
        await stockIn(ctx, DAP._id, 1, 1000);
        await stockIn(ctx, DAP._id, 5, 1080);
        const headers = key();
        refused(await ctx.api.post("/sales", sale(ctx, [[DAP, 1, 990]]), headers), 403, "PRICE_TOO_LOW");
        const first = ok(await ctx.api.post("/sales", sale(ctx, [[DAP, 1, 1000]]), headers), 201);
        const again = await ctx.api.post("/sales", sale(ctx, [[DAP, 1, 1000]]), headers);
        assert.equal(ok(again)._id, first._id);
        assert.equal(again.body.replayed, true);
        assert.equal(await left(ctx, DAP), 5);
    });

    test("staff get the answers they always got", async () => {
        const { ctx, DAP, cashier, manager } = await shop();
        const low = await open(ctx, { minPrice: 1050 });
        await stockIn(ctx, low._id, 10);
        for (const { api } of [cashier, manager]) {
            const answer = async (...args) => (await api.post("/sales", sale(ctx, ...args))).body;
            const error = (field, message, more = {}) => ({ success: false, message, code: "PRICE_TOO_LOW", errors: { [field]: message }, ...more });
            const price = "items.0.sellingPrice";
            assert.equal(JSON.stringify(await answer([[DAP, 1, 990]])), JSON.stringify(error(price,
                `The price of "${DAP.name}" is too low. Ask for more, or ask the owner.`, { itemId: DAP._id, itemName: DAP.name })));
            assert.equal(JSON.stringify(await answer([[low, 1, 990]])), JSON.stringify(error(price,
                `"${low.name}" can't be sold below 1050.`, { itemId: low._id, itemName: low.name, lowestPrice: 1050 })));
            assert.equal(JSON.stringify(await answer([[DAP, 1, 1010]], { discount: 20 })), JSON.stringify(error("discount",
                "This discount is too big for these products. Reduce it, or ask the owner.")));
        }
    });
});

describe("offline sales and their review", () => {
    const reasons = async (...args) => ok(await sellOffline(...args), 201).reviewReasons ?? [];

    test("16: below the lowest price: kept, price_low, and only the owner decides", async () => {
        const { ctx, DAP, cashier, manager } = await shop({ dap: { minPrice: 1050 } });
        await allow(ctx, manager, { sales: { review: true } });
        const data = ok(await sellOffline(cashier, ctx, [[DAP, 1, 1040]]), 201);
        assert.deepEqual(data.reviewReasons, ["price_low"]);
        assert.deepEqual([data.items[0].lowestPrice, data.items[0].usualPrice], [1050, 1200]);
        assert.equal(data.items[0].listPrice ?? null, null);
        hidesCost(data);
        refused(await manager.api.post(`/sales/${data._id}/review`, { resolution: "accepted" }), 403, "REVIEW_OWNER_ONLY");
        ok(await ctx.api.post(`/sales/${data._id}/review`, { resolution: "accepted" }));
    });

    test("each reason only when it is true", async () => {
        const { ctx, DAP, rice, cashier } = await shop({ dap: { minPrice: 1050 } });
        const cart = [[DAP, 1, 1100], [rice, 5, 330]];
        assert.deepEqual(await reasons(cashier, ctx, cart), []);
        assert.deepEqual(await reasons(cashier, ctx, [[DAP, 1, 990]]), ["price_low", "below_cost"]);
        assert.deepEqual(await reasons(ctx, ctx, [[DAP, 1, 990]]), ["below_cost"], "the owner has no lowest price");
        assert.deepEqual(await reasons(cashier, ctx, [[DAP, 1, 1100]], { discount: 55 }), ["price_low"], "above cost, below the lowest price");
        const free = await shop();
        assert.deepEqual(await reasons(free.cashier, free.ctx, [[free.DAP, 1, 990]]), ["below_cost"]);
        assert.deepEqual(await reasons(free.cashier, free.ctx, [[free.DAP, 1, 1010]], { discount: 20 }), ["below_cost"], "no lowest price: not price_low");
        assert.deepEqual(await reasons(free.cashier, free.ctx, [[free.DAP, 1, 900], [free.rice, 5, 330]]), ["below_cost"], "example 10");
    });

    test("more than the branch has counts at the cost of the product", async () => {
        const { ctx, DAP, cashier } = await shop();
        assert.deepEqual(await reasons(cashier, ctx, [[DAP, 101, 1000]]), ["short_stock"]);
        assert.deepEqual(await reasons(cashier, ctx, [[DAP, 1, 999]]), ["short_stock", "below_cost"]);
    });

    test("judged by the type when it arrives: fixed to open is fine, open to fixed is price_changed", async () => {
        const { ctx, DAP, rice, cashier } = await shop();
        ok(await ctx.api.put(`/items/${rice._id}`, { openPrice: true, sellingPrice: 350 }));
        assert.deepEqual(await reasons(cashier, ctx, [[rice, 1, 330]]), []);
        ok(await ctx.api.put(`/items/${DAP._id}`, { openPrice: false }));
        const data = ok(await sellOffline(cashier, ctx, [[DAP, 1, 1100]]), 201);
        assert.deepEqual(data.reviewReasons, ["price_changed"]);
        assert.deepEqual([data.items[0].listPrice, "usualPrice" in data.items[0]], [1200, false]);
    });

    test("no price then daily: an older line at 0 is not taken for a right rate", async () => {
        const { ctx, DAP, cashier } = await shop({ dap: { sellingPrice: 0 } });
        const soldAt = new Date(Date.now() - 60_000).toISOString();
        ok(await ctx.api.put(`/items/${DAP._id}`, { dailyRate: true, sellingPrice: 1100 }));
        const [sheet] = await RateSheet.find({ organizationId: ctx.org._id }).lean();
        assert.deepEqual([sheet.lines[0].rate, sheet.lines[0].previousRate], [1100, null]);
        assert.ok((await reasons(cashier, ctx, [[DAP, 1, 0]], { soldAt })).includes("price_changed"));
    });

    test("kept in the seller's old branch: price_low is told, below_cost is not", async () => {
        const { ctx, DAP, cashier } = await shop({ dap: { minPrice: 1050 } });
        const b2 = await addBranch(ctx);
        const data = ok(await sellOffline(cashier, ctx, [[DAP, 1, 990]], { branchId: String(b2._id) }), 201);
        assert.ok(data.reviewReasons.includes("price_low"));
        hidesCost(data);
    });
});

describe("the product", () => {
    const body = (ctx, extra) => ({ categoryId: String(ctx.category._id), name: `P ${++n}`, costPrice: 1000, ...extra });

    test("created open: with both prices, with none, and what is refused", async () => {
        const ctx = await seedOrg();
        const post = (extra) => ctx.api.post("/items", body(ctx, extra));
        assert.deepEqual(await type(ok(await post({ openPrice: true, sellingPrice: 1200.004, minPrice: 1050 }), 201)),
            { sellingPrice: 1200, openPrice: true, minPrice: 1050 });
        for (const minPrice of [undefined, null, 0]) {
            assert.deepEqual(await type(ok(await post({ openPrice: true, minPrice }), 201)), { sellingPrice: 0, openPrice: true });
        }
        assert.deepEqual(await type(ok(await post({ openPrice: false, minPrice: null, sellingPrice: 1200 }), 201)), { sellingPrice: 1200 });

        refused(await post({}), 400, "VALIDATION_ERROR", "sellingPrice");
        refused(await post({ openPrice: false }), 400, "VALIDATION_ERROR", "sellingPrice");
        refused(await post({ openPrice: true, dailyRate: true, sellingPrice: 1200 }), 400, "VALIDATION_ERROR", "openPrice");
        refused(await post({ openPrice: true, minPrice: -1 }), 400, "VALIDATION_ERROR", "minPrice");
        refused(await post({ sellingPrice: 1200, minPrice: 1050 }), 400, "BUSINESS_RULE", "minPrice");
        refused(await post({ sellingPrice: 1200, dailyRate: true, minPrice: 1050 }), 400, "BUSINESS_RULE", "minPrice");
        refused(await post({ openPrice: true, sellingPrice: 1100, minPrice: 1150 }), 400, "BUSINESS_RULE", "sellingPrice");
        const below = await post({ openPrice: true, sellingPrice: 990 });
        refused(below, 400, "BUSINESS_RULE", "sellingPrice");
        assert.equal(below.body.message, "Selling price can't be lower than cost price");
    });

    test("usual price, lowest price and cost change by the rules; null or 0 clears the lowest price", async () => {
        const ctx = await seedOrg();
        const item = await open(ctx, { minPrice: 1050 });
        const put = (change) => ctx.api.put(`/items/${item._id}`, change);
        refused(await put({ sellingPrice: 1040 }), 400, "BUSINESS_RULE", "sellingPrice");
        refused(await put({ minPrice: 1250 }), 400, "BUSINESS_RULE", "minPrice");
        refused(await put({ sellingPrice: 1200, minPrice: 1250 }), 400, "BUSINESS_RULE", "minPrice");
        refused(await put({ costPrice: 1201 }), 400, "BUSINESS_RULE", "sellingPrice");
        refused(await put({ openPrice: true, dailyRate: true }), 400, "VALIDATION_ERROR", "openPrice");
        assert.equal(ok(await put({ sellingPrice: 1300, minPrice: 1250 })).minPrice, 1250);
        assert.deepEqual(await type(item), { sellingPrice: 1300, openPrice: true, minPrice: 1250 });
        ok(await put({ sellingPrice: 0, costPrice: 1400 }));
        assert.deepEqual(await type(item), { sellingPrice: 0, openPrice: true, minPrice: 1250 }, "no usual price: nothing to compare");
        ok(await put({ minPrice: null }));
        assert.deepEqual(await type(item), { sellingPrice: 0, openPrice: true });
        ok(await put({ minPrice: 1500 }));
        ok(await put({ minPrice: 0, name: "Renamed", barcode: "" }));
        assert.deepEqual(await type(item), { sellingPrice: 0, openPrice: true });
    });

    test("a usual price already below cost does not block another edit", async () => {
        const ctx = await seedOrg();
        const item = await open(ctx);
        ok(await ctx.api.post("/stock/add", { itemId: item._id, branchId: String(ctx.branch._id), quantity: 1, costPrice: 1300 }), 201);
        ok(await ctx.api.put(`/items/${item._id}`, { name: "Renamed", sellingPrice: 1200, minPrice: 1100 }));
        assert.deepEqual(await type(item), { sellingPrice: 1200, openPrice: true, minPrice: 1100 });
    });

    test("staff with Items rights may change the usual price only", async () => {
        const { ctx, DAP, rice, cashier, manager } = await shop({ dap: { minPrice: 1050 } });
        for (const person of [cashier, manager]) {
            await allow(ctx, person, { items: { create: true, edit: true, view: true } });
            const put = (item, change) => person.api.put(`/items/${item._id}`, change);
            const create = { ...body(ctx), sellingPrice: 1200 };
            refused(await person.api.post("/items", { ...create, openPrice: true }), 403, "BUSINESS_RULE", "openPrice");
            for (const minPrice of [5, null]) refused(await person.api.post("/items", { ...create, minPrice }), 403, "BUSINESS_RULE", "minPrice");
            ok(await person.api.post("/items", { ...create, openPrice: false }), 201);
            for (const minPrice of [1000, 1050, 0, null]) refused(await put(DAP, { minPrice }), 403, "BUSINESS_RULE", "minPrice");
            refused(await put(rice, { minPrice: 5 }), 403, "BUSINESS_RULE", "minPrice");
            refused(await put(DAP, { openPrice: false }), 403, "BUSINESS_RULE", "openPrice");
            refused(await put(DAP, { dailyRate: true }), 403, "BUSINESS_RULE", "dailyRate");
            refused(await put(rice, { openPrice: true }), 403, "BUSINESS_RULE", "openPrice");
            const low = refused(await put(DAP, { sellingPrice: 990 }), 400, "BUSINESS_RULE", "sellingPrice");
            assert.match(low.message, /1050/);
            hidesCost(low, 1000);
            assert.deepEqual(await type(DAP), { sellingPrice: 1200, openPrice: true, minPrice: 1050 });
            ok(await put(DAP, { sellingPrice: 1100, openPrice: true, dailyRate: false }));
            assert.deepEqual(await type(DAP), { sellingPrice: 1100, openPrice: true, minPrice: 1050 });
            ok(await put(DAP, { sellingPrice: 1200 }));
        }
        const seen = ok(await cashier.api.get("/items")).find((i) => i._id === DAP._id);
        assert.deepEqual([seen.openPrice, seen.minPrice, "costPrice" in seen], [true, 1050, false]);
    });

    test("a fixed product keeps none of the new fields", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { openPrice: false });
        ok(await ctx.api.put(`/items/${item._id}`, { openPrice: false }));
        ok(await ctx.api.put(`/items/${item._id}`, { sellingPrice: 170, openPrice: false }));
        ok(await ctx.api.put(`/items/${item._id}`, { minPrice: null }));
        refused(await ctx.api.put(`/items/${item._id}`, { minPrice: 120 }), 400, "BUSINESS_RULE", "minPrice");
        assert.deepEqual(await type(item), { sellingPrice: 170 });
    });
});

describe("switching the type", () => {
    const setup = async () => {
        const ctx = await seedOrg();
        return { ctx, put: (item, change) => ctx.api.put(`/items/${item._id}`, change) };
    };

    test("fixed to open: the price becomes the usual price, or is cleared", async () => {
        const { ctx, put } = await setup();
        const a = await createItem(ctx);
        ok(await put(a, { openPrice: true }));
        assert.deepEqual(await type(a), { sellingPrice: 150, openPrice: true });
        const b = await createItem(ctx);
        refused(await put(b, { openPrice: true, minPrice: 160 }), 400, "BUSINESS_RULE", "minPrice");
        assert.deepEqual(await type(b), { sellingPrice: 150 });
        ok(await put(b, { openPrice: true, sellingPrice: 0, minPrice: 160 }));
        assert.deepEqual(await type(b), { sellingPrice: 0, openPrice: true, minPrice: 160 });
        assert.equal(await RateSheet.countDocuments({ organizationId: ctx.org._id }), 0);
    });

    test("daily to open: rateDay goes, the history stays; a rate below cost is raised or cleared first", async () => {
        const { ctx, put } = await setup();
        for (const [sellingPrice, saved] of [[250, 250], [0, 0]]) {
            const item = await createItem(ctx, { costPrice: 200, sellingPrice: 180, dailyRate: true });
            refused(await put(item, { openPrice: true }), 400, "BUSINESS_RULE", "sellingPrice");
            assert.deepEqual(await type(item), { sellingPrice: 180, dailyRate: true, rateDay: todayLocal() });
            ok(await put(item, { openPrice: true, dailyRate: false, sellingPrice }));
            assert.deepEqual(await type(item), { sellingPrice: saved, openPrice: true });
        }
        assert.equal(await RateSheet.countDocuments({ organizationId: ctx.org._id }), 2);
        assert.equal(ok(await ctx.api.get("/rates")).items.length, 0);
    });

    test("open to fixed: needs a price, not below cost; the lowest price goes", async () => {
        const { ctx, put } = await setup();
        const item = await open(ctx, { sellingPrice: 0, minPrice: 1050 });
        for (const change of [{ openPrice: false }, { openPrice: false, sellingPrice: 0 }]) {
            const body = refused(await put(item, change), 400, "BUSINESS_RULE", "sellingPrice");
            assert.equal(body.message, "Enter a price first");
        }
        refused(await put(item, { openPrice: false, sellingPrice: 990 }), 400, "BUSINESS_RULE", "sellingPrice");
        refused(await put(item, { openPrice: false, sellingPrice: 1200, minPrice: 1050 }), 400, "BUSINESS_RULE", "minPrice");
        assert.deepEqual(await type(item), { sellingPrice: 0, openPrice: true, minPrice: 1050 });
        ok(await put(item, { openPrice: false, sellingPrice: 1200, minPrice: null }));
        assert.deepEqual(await type(item), { sellingPrice: 1200 });
    });

    test("open to daily: needs a price, below cost is fine; the lowest price goes", async () => {
        const { ctx, put } = await setup();
        const item = await open(ctx, { sellingPrice: 0, minPrice: 1050 });
        for (const change of [{ dailyRate: true }, { dailyRate: true, openPrice: false, sellingPrice: 0 }]) {
            assert.equal(refused(await put(item, change), 400, "BUSINESS_RULE", "sellingPrice").message, "Enter a price first");
        }
        ok(await put(item, { dailyRate: true, sellingPrice: 900 }));
        assert.deepEqual(await type(item), { sellingPrice: 900, dailyRate: true, rateDay: todayLocal() });
        const usual = await open(ctx);
        ok(await put(usual, { dailyRate: true }));
        assert.deepEqual(await type(usual), { sellingPrice: 1200, dailyRate: true }, "today's rate still has to be set");
    });

    test("two switches at the same moment never leave a mixed product", async () => {
        const { ctx, put } = await setup();
        for (let i = 0; i < 8; i += 1) {
            const item = await createItem(ctx, i % 2 ? { openPrice: true, minPrice: 120 } : {});
            const all = await Promise.all([
                put(item, { openPrice: true, sellingPrice: 160, minPrice: 130 }),
                put(item, { dailyRate: true, sellingPrice: 170 }),
                put(item, { sellingPrice: 165 }),
            ]);
            for (const res of all) assert.equal(res.status, 200, JSON.stringify(res.body));
            const t = await type(item);
            if (t.openPrice) assert.deepEqual(Object.keys(t).sort(), ["minPrice", "openPrice", "sellingPrice"]);
            else assert.deepEqual([t.dailyRate, "minPrice" in t, "openPrice" in t], [true, false, false]);
        }
    });

    /** Run `change` once, after updateItem has read the product and before it saves. */
    const duringEdit = (t, change) => {
        const real = Category.findOne.bind(Category);
        let done = false;
        t.mock.method(Category, "findOne", (...args) => {
            const query = real(...args);
            if (done) return query;
            done = true;
            return change().then(() => query);
        });
    };
    const race = async (t, overrides, change, edit) => {
        const { ctx, rice, manager } = await shop();
        await allow(ctx, manager, { items: { edit: true } });
        const item = overrides ? await open(ctx, overrides) : rice;
        duringEdit(t, () => Item.updateOne({ _id: item._id }, change));
        return { item, res: await manager.api.put(`/items/${item._id}`, { ...edit, categoryId: String(ctx.category._id) }) };
    };

    test("staff saving a price while the owner makes the product open: the lowest price holds", async (t) => {
        const { item, res } = await race(t, null, { $set: { openPrice: true, minPrice: 325 } }, { sellingPrice: 310 });
        refused(res, 400, "BUSINESS_RULE", "sellingPrice");
        assert.deepEqual(await type(item), { sellingPrice: 330, openPrice: true, minPrice: 325 });
    });

    test("staff saving a price while the owner raises the lowest price or leaves open", async (t) => {
        const raised = await race(t, {}, { $set: { minPrice: 1150 } }, { sellingPrice: 1100 });
        refused(raised.res, 400, "BUSINESS_RULE", "sellingPrice");
        t.mock.restoreAll();
        const daily = await race(t, {}, { $set: { dailyRate: true }, $unset: { openPrice: 1 } }, { sellingPrice: 1100 });
        refused(daily.res, 403, "BUSINESS_RULE", "sellingPrice");
        assert.deepEqual(await type(daily.item), { sellingPrice: 1200, dailyRate: true });
    });

    test("a write inside the transaction makes it read the product again", async (t) => {
        const { ctx, put } = await setup();
        const item = await open(ctx, { minPrice: 1050 });
        const real = Item.findOneAndUpdate.bind(Item);
        let calls = 0;
        t.mock.method(Item, "findOneAndUpdate", (...args) => {
            calls += 1;
            if (calls > 1) return real(...args);
            const first = Item.updateOne({ _id: item._id }, { $set: { minPrice: 1190 } });
            return { populate: async (...p) => { await first; return real(...args).populate(...p); } };
        });
        refused(await put(item, { sellingPrice: 1100 }), 400, "BUSINESS_RULE", "sellingPrice");
        assert.equal(calls, 1, "the second run stopped at the check");
        assert.deepEqual(await type(item), { sellingPrice: 1200, openPrice: true, minPrice: 1190 });
    });
});

describe("GET /pos/catalog", () => {
    const catalog = async ({ api }, ctx, query = "") => ok(await api.get(`/pos/catalog?branchId=${ctx.branch._id}${query}`));
    const since = (d) => `&since=${encodeURIComponent(d.serverTime)}`;
    const pause = () => new Promise((r) => setTimeout(r, 15));
    const names = (d) => d.items.map((i) => i.name).sort();
    async function three() {
        const all = await shop({ dap: { name: "DAP", minPrice: 1050 } });
        const urea = await open(all.ctx, { name: "Urea", sellingPrice: 0 });
        return { ...all, urea };
    }

    test("the new app gets every product with the type and the lowest price, never the cost", async () => {
        const { ctx, DAP, rice, urea, cashier } = await three();
        const d = await catalog(cashier, ctx, "&prices=open&customers=short");
        assert.equal(d.pricesForm, "open");
        assert.equal(d.customersForm, "short");
        const seen = new Map(d.items.map((i) => [i.id, [i.sellingPrice, i.openPrice, i.minPrice]]));
        assert.deepEqual(seen.get(DAP._id), [1200, true, 1050]);
        assert.deepEqual(seen.get(urea._id), [0, true, null]);
        assert.deepEqual(seen.get(rice._id), [330, false, null]);
        hidesCost(d, 1000, 300);
        await pause();
        const delta = await catalog(cashier, ctx, `&prices=open${since(d)}`);
        assert.deepEqual(delta.deactivated.items, []);
        assert.equal(delta.pricesForm, "open");
        assert.equal((await cashier.api.get("/pos/catalog?prices=all")).status, 400);
    });

    test("an old app never gets a product without a price, full or since, and its answer has no new keys", async () => {
        const { ctx, urea, rice, cashier } = await three();
        const other = await three(); // another shop's ids are never listed
        const d = await catalog(cashier, ctx);
        assert.deepEqual(names(d), ["DAP", "Rice"]);
        assert.equal("pricesForm" in d, false);
        for (const i of d.items) for (const f of ["openPrice", "minPrice"]) assert.equal(f in i, false, f);

        await pause();
        ok(await ctx.api.put(`/items/${urea._id}`, { name: "Urea 2" }));
        ok(await ctx.api.put(`/items/${rice._id}`, { isActive: false }));
        for (let i = 0; i < 2; i += 1) {
            const delta = await catalog(cashier, ctx, since(d));
            assert.equal(names(delta).some((name) => name.startsWith("Urea")), false);
            assert.deepEqual(delta.deactivated.items.sort(), [urea._id, rice._id].sort());
            assert.ok(!delta.deactivated.items.includes(other.urea._id));
        }
    });

    test("a price removed after the old app saved the product takes it out of the copy, on every refresh", async () => {
        const { ctx, DAP, urea, cashier } = await three();
        const d = await catalog(cashier, ctx);
        assert.ok(names(d).includes("DAP"));
        ok(await ctx.api.put(`/items/${DAP._id}`, { sellingPrice: 0 }));
        await pause();
        const late = { serverTime: new Date().toISOString() }; // a copy synced after the change
        for (const from of [d, late]) {
            const delta = await catalog(cashier, ctx, since(from));
            assert.ok(!names(delta).includes("DAP"));
            assert.deepEqual(delta.deactivated.items.sort(), [DAP._id, urea._id].sort());
        }
        ok(await ctx.api.put(`/items/${DAP._id}`, { sellingPrice: 1250 }));
        const back = await catalog(cashier, ctx, since(d));
        assert.equal(back.items.find((i) => i.name === "DAP").sellingPrice, 1250);
        assert.deepEqual(back.deactivated.items, [urea._id]);
    });

    test("open products are looked up 10 seconds further back, fixed ones are not", async () => {
        const { ctx, DAP, rice, urea } = await three();
        const from = new Date();
        const stamp = (item, before) => Item.collection.updateOne(
            { _id: new mongoose.Types.ObjectId(item._id) }, { $set: { updatedAt: new Date(from.getTime() - before) } });
        await Stock.collection.updateMany({ organizationId: ctx.org._id }, { $set: { updatedAt: new Date(from.getTime() - 60_000) } });
        await Promise.all([stamp(DAP, 9000), stamp(rice, 9000), stamp(urea, 11_000)]);
        const q = since({ serverTime: from.toISOString() });
        assert.deepEqual(names(await catalog(ctx, ctx, `&prices=open${q}`)), ["DAP"]);
        assert.deepEqual(names(await catalog(ctx, ctx, q)), ["DAP"]);
    });

    test("the old app's list of ids to remove reads this shop's products once", async () => {
        const { ctx } = await shop();
        const at = new Date();
        const row = (organizationId, i, extra) => ({
            organizationId, categoryId: ctx.category._id, name: `Row ${i}`, unit: "bag", costPrice: 1, sellingPrice: 2, isActive: true, updatedAt: at, ...extra,
        });
        const other = new mongoose.Types.ObjectId();
        await Item.collection.insertMany([ctx.org._id, other].flatMap((org) => Array.from({ length: 200 }, (_, i) => (
            row(org, i, i % 50 ? {} : { openPrice: true, sellingPrice: 0 })))));
        const explained = await mongoose.connection.db.command({
            explain: { distinct: Item.collection.collectionName, key: "_id", query: {
                organizationId: ctx.org._id, $or: [{ isActive: false, updatedAt: { $gte: at } }, { openPrice: true, sellingPrice: 0 }],
            } },
            verbosity: "executionStats",
        });
        const text = JSON.stringify(explained.queryPlanner.winningPlan);
        assert.doesNotMatch(text, /COLLSCAN/);
        assert.deepEqual(text.match(/organizationId_1_categoryId_1/g)?.length, 1, "one index, one scan");
        assert.equal(explained.executionStats.totalDocsExamined, 202);
    });
});

describe("stock in and bills", () => {
    const ways = {
        "stock in": (api, ctx, item, sellingPrice) =>
            api.post("/stock/add", { itemId: item._id, branchId: String(ctx.branch._id), quantity: 1, sellingPrice }),
        bill: (api, ctx, item, sellingPrice) => api.post("/purchases", {
            branchId: String(ctx.branch._id),
            lines: [{ itemId: ctx.riceId, quantity: 1, costPrice: 300 }, { itemId: item._id, quantity: 1, costPrice: 1000, sellingPrice }],
        }),
    };
    for (const [name, receive] of Object.entries(ways)) {
        test(`${name}: empty and 0 change nothing, a price is the new usual price, below the lowest price is refused`, async () => {
            const { ctx, DAP, rice, manager } = await shop({ dap: { minPrice: 1050 } });
            ctx.riceId = rice._id;
            const field = name === "bill" ? "lines.1.sellingPrice" : "sellingPrice";
            await allow(ctx, manager, { items: { edit: false } });
            refused(await receive(manager.api, ctx, DAP, 1250), 403, "BUSINESS_RULE", field);
            await allow(ctx, manager, { items: { edit: true } });
            let usual = 1200;
            for (const { api } of [manager, ctx]) {
                for (const price of [undefined, 0, usual]) ok(await receive(api, ctx, DAP, price), 201);
                assert.deepEqual(await type(DAP), { sellingPrice: usual, openPrice: true, minPrice: 1050 });
                const stock = await left(ctx, DAP);
                const low = refused(await receive(api, ctx, DAP, 1040), 400, "BUSINESS_RULE", field);
                assert.match(low.message, /1050/);
                assert.equal(await left(ctx, DAP), stock);
                usual += 50;
                ok(await receive(api, ctx, DAP, usual), 201);
                assert.deepEqual(await type(DAP), { sellingPrice: usual, openPrice: true, minPrice: 1050 });
            }
            const none = await open(ctx, { sellingPrice: 0 });
            ok(await receive(ctx.api, ctx, none), 201);
            assert.deepEqual(await type(none), { sellingPrice: 0, openPrice: true });
            assert.equal(await RateSheet.countDocuments({ organizationId: ctx.org._id }), 0);
        });
    }

    test("a fixed product still takes 0 from stock in, as before", async () => {
        const { ctx, rice } = await shop();
        ok(await ways["stock in"](ctx.api, ctx, rice, 0), 201);
        assert.deepEqual(await type(rice), { sellingPrice: 0 });
    });
});

describe("totals", () => {
    test("average margin and stock at retail with a product without a usual price", async () => {
        const { ctx, DAP } = await shop();
        const summary = async () => (await ctx.api.get("/items?page=1")).body.summary;
        const inventory = async () => ok(await ctx.api.get("/reports/comprehensive")).inventory;
        const margin = (await summary()).avgMargin;
        assert.equal(margin, Math.round((230 / 1530) * 1000) / 10);
        assert.deepEqual([(await inventory()).stockValueAtRetail, (await inventory()).potentialProfit], [153_000, 23_000]);

        const none = await open(ctx, { sellingPrice: 0, costPrice: 5000 });
        await stockIn(ctx, none._id, 2);
        const after = await summary();
        assert.deepEqual([after.avgMargin, after.count], [margin, 3]);
        assert.deepEqual([(await inventory()).stockValueAtRetail, (await inventory()).potentialProfit], [163_000, 23_000]);

        ok(await ctx.api.put(`/items/${DAP._id}`, { sellingPrice: 0 }));
        assert.equal((await summary()).avgMargin, Math.round((30 / 330) * 1000) / 10);
    });
});
