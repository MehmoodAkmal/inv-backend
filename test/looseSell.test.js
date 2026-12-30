// Loose sale, releases 3 and 4 (plans/loose-sale.md sections 5, 6 and 9): sold by
// amount ("Rs 50 of sugar") and in whole bags with their own price.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, staffUser } from "./helpers.js";
import { ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { amountFits, lineMoney, readOfflineLines, returnedMoney } from "../src/services/saleLines.js";
import { fingerprint, idKey } from "../src/utils/requestKey.js";
import { lineAmount } from "../src/utils/quantity.js";
import { round2 } from "../src/utils/transaction.js";
import Customer from "../src/Schemas/customer.js";
import Item from "../src/Schemas/item.js";
import RateSheet from "../src/Schemas/rateSheet.js";
import Sale from "../src/Schemas/sale.js";
import SaleReturn from "../src/Schemas/saleReturn.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `sell-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, field) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
    if (field) assert.deepEqual(Object.keys(res.body.errors ?? {}), [field]);
    return res.body;
};
const raw = (item) => Item.collection.findOne({ _id: new mongoose.Types.ObjectId(id(item)) });

/** Sugar at 140 cost and 160 a kg, in bags of 50 kg at 7,700. Books started 3 days ago. */
async function shop({ pack = { name: "bag", size: 50, price: 7700 }, kg = 250, ...extra } = {}) {
    const ctx = await seedOrg();
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3 * 86400 * 1000),
        openingLines: [
            { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });
    const sugar = await createItem(ctx, { name: "Sugar", unit: "kg", costPrice: 140, sellingPrice: 160, pack, ...extra });
    if (kg) await stockIn(ctx, sugar._id, kg, 140);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, sugar, cashier, manager };
}
const byAmount = (item, quantity, amount, sellingPrice = 160) => ({ itemId: id(item), quantity, sellingPrice, amount });
const bags = (item, packs = 1, packPrice = 7700, size = 50) => ({ itemId: id(item), quantity: packs * size, sellingPrice: 160, packs, packPrice });
const plain = (item, quantity, sellingPrice = 160) => ({ itemId: id(item), quantity, sellingPrice });
const moneyOf = (l) => lineMoney(l, l.quantity);
const body = (ctx, lines, extra = {}) => ({
    branchId: id(ctx.branch), paymentType: "cash", items: [].concat(lines),
    amountPaid: round2([].concat(lines).reduce((s, l) => s + moneyOf(l), 0) - (extra.discount ?? 0)), ...extra,
});
const send = (who, ctx, lines, extra, headers = key()) => who.api.post("/sales", body(ctx, lines, extra), headers);
const saved = async (res) => Sale.findById(ok(res, 201)._id).lean();
const back = (ctx, sale, items, extra = {}) => ctx.api.post(`/sales/${id(sale)}/returns`, { items: [].concat(items), ...extra }, key());
const stockOf = async (ctx, item) => (await Stock.findOne({ branchId: ctx.branch._id, itemId: item._id }).lean())?.quantity ?? 0;
async function assertChecks(ctx) {
    for (const section of ["books", "period", "sources"]) {
        const { checks } = await runChecksSection({ organizationId: ctx.org._id, section });
        assert.deepEqual(checks.filter((c) => c.status !== "ok").map((c) => `${c.key} ${c.status}: ${c.problems?.join("; ")}`), [], section);
    }
    const again = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
    assert.deepEqual([again.missing, again.drift, again.ruleErrors], [[], [], []]);
}

describe("lineMoney and the 1 gram window", () => {
    test("weight, amount and packs", () => {
        assert.equal(lineMoney({ sellingPrice: 19.99 }, 2.5), 49.98);
        assert.equal(lineMoney({ sellingPrice: 160, amount: 50 }, 0.312), 50);
        assert.equal(lineMoney({ sellingPrice: 1, packs: 3, packPrice: 19.99 }, 150), 59.97);
    });

    test("every amount rounded down to a gram fits; a gram more or less does not", () => {
        for (const price of [160, 145.83, 19.99, 999.99, 60000]) {
            for (const amount of [5, 10, 33.33, 50, 90, 100, 1234.56]) {
                const quantity = Math.floor((amount / price) * 1000 + 1e-9) / 1000;
                if (quantity < 0.001) continue;
                const fits = (q) => amountFits({ unit: "kg", quantity: q, price, amount });
                assert.equal(fits(quantity), true, `${amount} at ${price}`);
                // A gram has to be worth more than the 2 paisa of slack to tell.
                if (price * 0.001 > 0.02) assert.deepEqual([fits(quantity + 0.002), fits(quantity - 0.002)], [false, false], `${amount} at ${price}`);
            }
        }
        assert.equal(amountFits({ unit: "piece", quantity: 1, price: 50, amount: 50 }), false);
    });
});

describe("sold by amount", () => {
    test("Rs 50 is 312 g: paid, line, report and books say 50, the stock 0.312", async () => {
        const { ctx, sugar, cashier } = await shop();
        for (const who of [cashier, ctx]) {
            const sale = await saved(await send(who, ctx, byAmount(sugar, 0.312, 50)));
            const [l] = sale.items;
            assert.deepEqual([sale.totalAmount, sale.amountPaid, l.lineTotal, l.amount, l.quantity, l.sellingPrice], [50, 50, 50, 50, 0.312, 160]);
        }
        const day = await saved(await send(cashier, ctx, [byAmount(sugar, 0.625, 100), byAmount(sugar, 0.562, 90), plain(sugar, 0.25)]));
        assert.deepEqual([day.subtotal, day.items.map((l) => l.lineTotal)], [230, [100, 90, 40]]);
        assert.equal(await stockOf(ctx, sugar), 247.939);
        const row = ok(await ctx.api.get("/reports/period/product-sales")).products.find((p) => p.itemId === id(sugar));
        assert.deepEqual([row.netSales, row.unitsSold], [330, 2.061]);
        assert.equal((await ledgerState(ctx.org._id)).net("sales", ctx.branch._id), -33000);
        await assertChecks(ctx);
    });

    test("refused online: outside the window, a product counted in pieces, wrong values, both ways at once", async () => {
        const { ctx, sugar, cashier } = await shop();
        const soap = await createItem(ctx, { name: "Soap", sellingPrice: 150 });
        await stockIn(ctx, soap._id, 5, 100);
        const kinds = [
            [byAmount(sugar, 0.5, 50), "AMOUNT_MISMATCH", "items.0.amount"], [byAmount(sugar, 0.312, 49.9), "AMOUNT_MISMATCH", "items.0.amount"],
            [byAmount(sugar, 0.312, 50.1), "AMOUNT_MISMATCH", "items.0.amount"], [byAmount(soap, 1, 150, 150), "AMOUNT_MISMATCH", "items.0.amount"],
            [byAmount(sugar, 0.312, 0), "VALIDATION_ERROR", "items.0.amount"], [byAmount(sugar, 0.312, 50.005), "VALIDATION_ERROR", "items.0.amount"],
            [{ ...bags(sugar), amount: 7700 }, "VALIDATION_ERROR", "items.0.amount"],
            [{ ...plain(sugar, 50), packs: 1 }, "VALIDATION_ERROR", "items.0.packPrice"], [{ ...plain(sugar, 50), packPrice: 7700 }, "VALIDATION_ERROR", "items.0.packPrice"],
            [{ ...bags(sugar), packs: 1.5 }, "VALIDATION_ERROR", "items.0.packs"],
        ];
        for (const [line, code, field] of kinds) {
            for (const who of [cashier, ctx]) refused(await send(who, ctx, line, { amountPaid: 1 }), 400, code, field);
        }
        refused(await send(ctx, ctx, [plain(sugar, 1), byAmount(sugar, 1, 50)]), 400, "AMOUNT_MISMATCH", "items.1.amount");
        assert.equal(await stockOf(ctx, sugar), 250);
    });

    test("an amount is no way around the price, the lowest price or the cost", async () => {
        const { ctx, sugar, cashier, manager } = await shop();
        // Rs 50 for 0.333 kg fits 150 a kg, but that is not the price.
        for (const who of [cashier, manager]) assert.equal((await send(who, ctx, byAmount(sugar, 0.333, 50, 150))).status, 403);
        ok(await send(ctx, ctx, byAmount(sugar, 0.333, 50, 150)), 201);

        const open = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 160, openPrice: true, minPrice: 150 });
        await stockIn(ctx, open._id, 20, 100);
        ok(await send(cashier, ctx, byAmount(open, 0.333, 50, 150)), 201); // exactly at its lowest price
        refused(await send(cashier, ctx, byAmount(open, 0.335, 50, 149)), 403, "PRICE_TOO_LOW", "items.0.sellingPrice");
        refused(await send(cashier, ctx, byAmount(open, 0.335, 50, 150)), 400, "AMOUNT_MISMATCH", "items.0.amount");
        refused(await send(cashier, ctx, byAmount(open, 0.312, 50, 0)), 400, "AMOUNT_MISMATCH", "items.0.amount");

        const daily = await createItem(ctx, { unit: "kg", costPrice: 200, sellingPrice: 180, dailyRate: true });
        await stockIn(ctx, daily._id, 20, 200);
        ok(await send(cashier, ctx, byAmount(daily, 0.277, 50, 180)), 201); // the owner's rate, at a loss
        assert.equal((await send(cashier, ctx, byAmount(daily, 0.294, 50, 170))).status, 403);
        refused(await send(cashier, ctx, byAmount(daily, 0.277, 50, 180), { discount: 1 }), 403, "BELOW_COST");
    });

    test("a discount on top, and udhaar", async () => {
        const { ctx, sugar, cashier } = await shop();
        const sale = await saved(await send(cashier, ctx, byAmount(sugar, 6.25, 1000), { discount: 50 }));
        assert.deepEqual([sale.subtotal, sale.totalAmount], [1000, 950]);
        refused(await send(cashier, ctx, byAmount(sugar, 6.25, 1000), { discount: 51 }), 403, "DISCOUNT_LIMIT", "discount");
        const customer = ok(await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Bilal" }), 201);
        await saved(await send(cashier, ctx, byAmount(sugar, 0.312, 50), { paymentType: "credit", customerId: id(customer), amountPaid: 20 }));
        assert.equal((await Customer.findById(customer._id).lean()).currentBalance, 30);
        await assertChecks(ctx);
    });

    test("the same key: a replay; another amount or none is a 409; the key of a plain sale is as it was", async () => {
        const { ctx, sugar } = await shop();
        const [k1, k2, k3] = [key(), key(), key()];
        const first = ok(await send(ctx, ctx, byAmount(sugar, 0.312, 50), {}, k1), 201);
        const pack = ok(await send(ctx, ctx, bags(sugar), {}, k2), 201);
        assert.equal(ok(await send(ctx, ctx, byAmount(sugar, 0.312, 50), {}, k1))._id, first._id);
        assert.equal(ok(await send(ctx, ctx, { ...bags(sugar), sellingPrice: 154 }, {}, k2))._id, pack._id, "the price per kg of a bag line is not used");
        for (const [line, k] of [[byAmount(sugar, 0.312, 49.95), k1], [plain(sugar, 0.312), k1], [bags(sugar, 1, 7600), k2], [plain(sugar, 50, 154), k2]]) {
            refused(await send(ctx, ctx, line, {}, k), 409, "IDEMPOTENCY_KEY_REUSED");
        }
        const { _id } = ok(await send(ctx, ctx, plain(sugar, 0.25), {}, k3), 201);
        const { clientRequestHash } = await Sale.findById(_id).select("+clientRequestHash").lean();
        assert.equal(clientRequestHash, fingerprint({
            branchId: idKey(ctx.branch._id), paymentType: "cash", customerId: null, items: [[idKey(sugar._id), 0.25, 160]],
            paid: 40, discount: 0, note: null, moneyAccountId: null,
        }));
    });
});

describe("sold in whole bags", () => {
    test("1 bag and 20 kg loose: 7,700 + 3,200, one stock, each line its own cost", async () => {
        const { ctx, sugar, cashier } = await shop({ kg: 60 });
        await stockIn(ctx, sugar._id, 60, 150);
        const sale = await saved(await send(cashier, ctx, [bags(sugar), plain(sugar, 20)]));
        const [bag, loose] = sale.items;
        assert.equal(sale.totalAmount, 10900);
        assert.deepEqual([bag.quantity, bag.sellingPrice, bag.lineTotal, bag.packs, bag.packName, bag.packSize, bag.packPrice], [50, 154, 7700, 1, "bag", 50, 7700]);
        assert.deepEqual(["amount", "packs", "packName", "packSize", "packPrice"].filter((f) => f in loose), []);
        assert.deepEqual([round2(50 * bag.costPriceAtSale), round2(20 * loose.costPriceAtSale)], [7000, 10 * 140 + 10 * 150]);
        assert.equal(await stockOf(ctx, sugar), 50);

        // 50 kg are left: a bag fits, a bag and a gram do not, in either order.
        for (const lines of [[bags(sugar), plain(sugar, 0.001)], [plain(sugar, 0.001), bags(sugar)], [bags(sugar, 2)]]) {
            const res = await send(cashier, ctx, lines);
            assert.equal(res.status, 400);
            assert.match(res.body.message, /Insufficient stock/);
        }
        assert.equal(await stockOf(ctx, sugar), 50, "nothing of a refused sale was taken");
        const both = await Promise.all([send(cashier, ctx, bags(sugar)), send(ctx, ctx, [plain(sugar, 1), byAmount(sugar, 0.312, 50)])]);
        assert.deepEqual(both.map((r) => r.status).sort(), [201, 400], "two sales at once never sell more than there is");
        await assertChecks(ctx);
    });

    test("the bag price: staff only at the product's own; the owner and the edit price right may change it", async () => {
        const { ctx, sugar, cashier, manager } = await shop();
        const res = await send(cashier, ctx, bags(sugar, 1, 7600));
        assert.equal(res.status, 403);
        assert.equal(res.body.message, "You can't change the price of \"Sugar\". The price of a whole bag is 7700.");
        ok(await send(cashier, ctx, { ...bags(sugar), sellingPrice: 1 }), 201); // not used on a bag line
        assert.equal((await send(manager, ctx, bags(sugar, 1, 7600))).status, 403);
        ok(await ctx.api.put(`/permissions/users/${manager.user._id}`, { permissions: { sales: { editPrice: true } } }));
        assert.equal(ok(await send(manager, ctx, bags(sugar, 1, 7600)), 201).totalAmount, 7600);
        refused(await send(manager, ctx, bags(sugar, 1, 6900)), 403, "BELOW_COST");
        assert.equal(ok(await send(ctx, ctx, bags(sugar, 1, 6900)), 201).totalAmount, 6900);
    });

    test("the pack must be the product's", async () => {
        const { ctx, sugar, cashier } = await shop();
        const soap = await createItem(ctx, { sellingPrice: 150 });
        await stockIn(ctx, soap._id, 90, 100);
        for (const line of [bags(sugar, 1, 7700, 48), { ...bags(sugar, 2), quantity: 50 }, bags(soap, 1, 150, 1)]) {
            for (const who of [cashier, ctx]) refused(await send(who, ctx, line), 400, "PACK_CHANGED", "items.0.packs");
        }
        ok(await ctx.api.put(`/items/${id(sugar)}`, { pack: { name: "bag", size: 48, price: 7700 } }));
        refused(await send(cashier, ctx, bags(sugar)), 400, "PACK_CHANGED", "items.0.packs");
    });

    test("without its own price a bag costs size x price; daily and open products too", async () => {
        const { ctx, sugar, cashier } = await shop({ pack: { name: "bag", size: 49.5 } });
        ok(await send(cashier, ctx, bags(sugar, 2, 7920, 49.5)), 201);
        assert.equal((await send(cashier, ctx, bags(sugar, 1, 7919, 49.5))).status, 403);

        const daily = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 180, dailyRate: true, pack: { name: "bag", size: 10 } });
        const open = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 0, openPrice: true, minPrice: 110, pack: { name: "bag", size: 10 } });
        for (const item of [daily, open]) await stockIn(ctx, item._id, 100, 100);
        ok(await send(cashier, ctx, bags(daily, 1, 1800, 10)), 201);
        assert.equal((await send(cashier, ctx, bags(daily, 1, 1700, 10))).status, 403);
        const sale = await saved(await send(cashier, ctx, { ...bags(open, 1, 1150, 10), sellingPrice: 0 }));
        assert.deepEqual([sale.items[0].sellingPrice, sale.totalAmount], [115, 1150]);
        assert.equal(refused(await send(cashier, ctx, bags(open, 1, 1099, 10)), 403, "PRICE_TOO_LOW", "items.0.sellingPrice").lowestPrice, 110);
        refused(await send(cashier, ctx, bags(open, 1, 0, 10)), 400, "PRICE_REQUIRED", "items.0.sellingPrice");
        await assertChecks(ctx);
    });

    test("discounts on a bag: 5% by the cashier is fine, 10% by the manager is below cost", async () => {
        const { ctx, sugar, cashier, manager } = await shop();
        assert.equal(ok(await send(cashier, ctx, bags(sugar), { discount: 385 }), 201).totalAmount, 7315);
        refused(await send(manager, ctx, bags(sugar), { discount: 770 }), 403, "BELOW_COST", "discount");
    });

    test("a carton of 24 for 1,100, bought for 1,000: 24 loose pieces cost exactly 1,000 too", async () => {
        const { ctx, cashier } = await shop();
        const biscuits = await createItem(ctx, { unit: "piece", costPrice: 1000 / 24, sellingPrice: 50, pack: { name: "carton", size: 24, price: 1100 } });
        await stockIn(ctx, biscuits._id, 48, 1000 / 24);
        const sale = await saved(await send(cashier, ctx, [bags(biscuits, 1, 1100, 24), ...Array(24).fill(plain(biscuits, 1, 50))]));
        const cost = (rows) => round2(rows.reduce((s, l) => s + round2(l.quantity * l.costPriceAtSale), 0));
        assert.deepEqual([cost(sale.items.slice(0, 1)), cost(sale.items.slice(1)), sale.totalAmount], [1000, 1000, 2300]);
        await assertChecks(ctx);
    });
});

describe("offline: the customer has paid, nothing new is refused", () => {
    const off = (who, ctx, lines, extra = {}, headers) => send(who, ctx, lines, { offline: true, ...extra }, headers);

    test("right lines are saved as online, without a flag", async () => {
        const { ctx, sugar, cashier } = await shop();
        const k = key();
        const sale = await saved(await off(cashier, ctx, [byAmount(sugar, 0.312, 50), bags(sugar)], {}, k));
        assert.deepEqual([sale.needsReview, sale.totalAmount, sale.items.map((l) => l.lineTotal)], [false, 7750, [50, 7700]]);
        assert.equal(ok(await off(cashier, ctx, [byAmount(sugar, 0.312, 50), bags(sugar)], {}, k))._id, id(sale));
        assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 1);
    });

    test("a wrong amount, an old bag price, another size or no pack any more: kept as sold, price_changed", async () => {
        const { ctx, sugar, cashier } = await shop({ kg: 1000 });
        const soap = await createItem(ctx, { sellingPrice: 150 });
        await stockIn(ctx, soap._id, 90, 100);
        const cases = [
            [byAmount(sugar, 0.5, 50), 50, { amount: 50, listPrice: 160 }], [bags(sugar, 1, 7500), 7500, { sellingPrice: 150, listPrice: 160, packSize: 50 }],
            [bags(sugar, 2, 7400, 48), 14800, { packSize: 48, quantity: 96, listPrice: 160 }], [byAmount(soap, 1, 150, 150), 150, { amount: 150, quantity: 1 }],
            [bags(soap, 2, 300, 2), 600, { packs: 2, packSize: 2, packName: undefined }],
        ];
        for (const [line, total, fields] of cases) {
            const sale = await saved(await off(cashier, ctx, line));
            assert.deepEqual([sale.totalAmount, sale.balanceDue, sale.items[0].lineTotal], [total, 0, total]);
            assert.ok(sale.reviewReasons.includes("price_changed"), JSON.stringify(sale.reviewReasons));
            for (const [f, v] of Object.entries(fields)) assert.equal(sale.items[0][f], v, f);
        }
        // The owner may charge any price, but a wrong amount is still a mistake.
        assert.equal((await saved(await off(ctx, ctx, bags(sugar, 1, 7500)))).needsReview, false);
        assert.deepEqual((await saved(await off(ctx, ctx, byAmount(sugar, 0.2, 50)))).reviewReasons, ["price_changed"]);
        await assertChecks(ctx);
    });

    test("fields that make no sense: the money is what was paid, the stock what was sent", async () => {
        const { ctx, sugar, cashier } = await shop({ kg: 1000 });
        const nonsense = [
            { amount: "abc" }, { amount: -50 }, { amount: {} }, { amount: [50] }, { amount: true }, { packs: 1.5, packPrice: 50 }, { packs: 1 },
            { packs: 0, packPrice: 50 }, { packPrice: 50 }, { packs: -1, packPrice: "x" }, { amount: 50, packs: 1, packPrice: 50 },
        ];
        for (const extra of nonsense) {
            const sale = await saved(await off(cashier, ctx, [{ ...plain(sugar, 0.312), ...extra }, plain(sugar, 0.25)], { amountPaid: 90 }));
            assert.deepEqual([sale.totalAmount, sale.amountPaid, sale.balanceDue, sale.items.map((l) => l.lineTotal)], [90, 90, 0, [50, 40]], JSON.stringify(extra));
            assert.deepEqual([sale.reviewReasons, sale.items[0].quantity, sale.items[0].amount], [["price_changed"], 0.312, 50]);
            assert.match(sale.offlineNote, /worked out from the money paid/);
        }
        // Numbers sent as text, and null, are read as what they are.
        const text = await saved(await off(cashier, ctx, [{ ...plain(sugar, 0.312), amount: "50" }, { ...plain(sugar, 0.25), amount: null, packs: null }], { amountPaid: 90 }));
        assert.deepEqual([text.needsReview, text.totalAmount], [false, 90]);
        await assertChecks(ctx);
    });

    test("nonsense with a discount, two such lines, and udhaar", async () => {
        const { ctx, sugar, cashier } = await shop({ kg: 1000 });
        const bad = (q) => ({ ...plain(sugar, q), amount: "?" });
        const two = await saved(await off(cashier, ctx, [bad(1), bad(3)], { amountPaid: 630, discount: 5 }));
        assert.deepEqual([two.subtotal, two.items.map((l) => l.lineTotal), two.balanceDue], [635, [158.75, 476.25], 0]);

        const customer = ok(await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Bilal" }), 201);
        const credit = (amountPaid) => off(cashier, ctx, bad(1), { paymentType: "credit", customerId: id(customer), amountPaid });
        assert.deepEqual([(await saved(await credit(0))).balanceDue, (await saved(await credit(170))).totalAmount], [160, 170]);
        assert.equal((await Customer.findById(customer._id).lean()).currentBalance, 160);
        await assertChecks(ctx);
    });

    test("the rate of the time of the sale, for an amount and a bag", async () => {
        const { ctx, cashier } = await shop();
        const daily = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 180, dailyRate: true, pack: { name: "bag", size: 10 } });
        await stockIn(ctx, daily._id, 100, 100);
        await RateSheet.collection.updateMany({ organizationId: ctx.org._id }, { $set: { createdAt: new Date(Date.now() - 7200 * 1000) } });
        ok(await ctx.api.put("/rates", { rates: [{ itemId: id(daily), rate: 200, lastRate: 180 }] }));
        const soldAt = new Date(Date.now() - 3600 * 1000).toISOString();
        const old = await saved(await off(cashier, ctx, [byAmount(daily, 0.277, 50, 180), bags(daily, 1, 1800, 10)], { soldAt }));
        assert.equal(old.needsReview, false);
        assert.deepEqual((await saved(await off(cashier, ctx, bags(daily, 1, 1700, 10), { soldAt }))).reviewReasons, ["price_changed"]);
    });

    test("a wrong amount does not hide a sale below cost", async () => {
        const { ctx, cashier } = await shop();
        const daily = await createItem(ctx, { unit: "kg", costPrice: 100, sellingPrice: 180, dailyRate: true });
        await stockIn(ctx, daily._id, 100, 100);
        assert.deepEqual((await saved(await off(cashier, ctx, byAmount(daily, 5, 50, 180)))).reviewReasons, ["price_changed", "below_cost"]);
    });

    test("saved in another branch: the seller's receipt has the new fields and never the cost", async () => {
        const { ctx, sugar } = await shop();
        const other = await addBranch(ctx, "Gulshan");
        const mover = await staffUser(ctx, "cashier", other._id);
        const receipt = ok(await off(mover, ctx, [byAmount(sugar, 0.312, 50), bags(sugar)]), 201);
        assert.deepEqual([receipt.items[0].amount, receipt.items[1].packs, receipt.items[1].packName, receipt.items[1].packSize, receipt.items[1].packPrice], [50, 1, "bag", 50, 7700]);
        assert.doesNotMatch(JSON.stringify(receipt), /cost|batchAllocations|listPrice|shortQuantity/i);
    });
});

describe("returns", () => {
    test("Rs 50: 100 g give 16.03, the rest 33.97; or 50 at once", async () => {
        const { ctx, sugar } = await shop();
        const sale = await saved(await send(ctx, ctx, [byAmount(sugar, 0.312, 50), plain(sugar, 1)]));
        const [line] = sale.items;
        const first = ok(await back(ctx, sale, { itemId: id(sugar), quantity: 0.1, saleLineId: id(line) }), 201);
        const second = ok(await back(ctx, sale, { itemId: id(sugar), quantity: 0.212, saleLineId: id(line) }), 201);
        assert.deepEqual([first.totalRefund, second.totalRefund], [16.03, 33.97]);
        const other = await saved(await send(ctx, ctx, byAmount(sugar, 0.312, 50)));
        assert.equal(ok(await back(ctx, other, { itemId: id(sugar), quantity: 0.312 }), 201).totalRefund, 50);
        await assertChecks(ctx);
    });

    test("10 kg of a bag: 1,540; of a 48 kg bag 1,604.17, and the rest makes 7,700", async () => {
        const { ctx, sugar } = await shop();
        const sale = await saved(await send(ctx, ctx, bags(sugar)));
        const r = ok(await back(ctx, sale, { itemId: id(sugar), quantity: 10 }), 201);
        assert.deepEqual([r.totalRefund, r.items[0].sellingPrice], [1540, 154]);
        ok(await ctx.api.put(`/items/${id(sugar)}`, { pack: { name: "bag", size: 48, price: 7700 } }));
        const small = await saved(await send(ctx, ctx, bags(sugar, 1, 7700, 48)));
        assert.equal(ok(await back(ctx, small, { itemId: id(sugar), quantity: 10 }), 201).totalRefund, 1604.17);
        assert.equal(ok(await back(ctx, small, { itemId: id(sugar), quantity: 38 }), 201).totalRefund, 6095.83);
        await assertChecks(ctx);
    });

    test("many small returns with a discount add up to what was paid, per line and for the sale", async () => {
        const { ctx, sugar } = await shop();
        for (const [line, discount] of [[byAmount(sugar, 0.312, 50), 1.37], [bags(sugar), 333.33], [bags(sugar, 3), 0]]) {
            const loose = plain(sugar, 1.234);
            const sale = await saved(await send(ctx, ctx, [line, loose], { discount }));
            const [sold, other] = sale.items;
            const share = round2((discount * sold.lineTotal) / sale.subtotal);
            const part = sold.quantity > 1 ? 7.001 : 0.041;
            let left = sold.quantity;
            let refund = 0;
            while (left > 0) {
                const quantity = Math.min(part, left);
                refund = round2(refund + ok(await back(ctx, sale, { itemId: id(sugar), quantity, saleLineId: id(sold) }), 201).totalRefund);
                left = Math.round((left - quantity) * 1000) / 1000;
            }
            assert.equal(refund, round2(sold.lineTotal - share), "the line gives back exactly what was paid for it");
            ok(await back(ctx, sale, { itemId: id(sugar), quantity: other.quantity }), 201);
            const all = await SaleReturn.find({ saleId: sale._id }).lean();
            assert.equal(round2(all.reduce((s, r) => s + r.totalRefund, 0)), sale.totalAmount);
            assert.equal((await Sale.findById(sale._id).lean()).returnStatus, "full");
        }
        await assertChecks(ctx);
    });

    test("saleLineId picks the line; without it they are filled in order, as before; both together", async () => {
        const { ctx, sugar } = await shop();
        const sale = await saved(await send(ctx, ctx, [plain(sugar, 20), bags(sugar)]));
        const [loose, bag] = sale.items.map(id);
        const row = (quantity, saleLineId) => ({ itemId: id(sugar), quantity, ...(saleLineId ? { saleLineId } : {}) });
        const lines = (r) => r.items.map((l) => [id(l.saleLineId), l.quantity, l.refundAmount]);

        assert.deepEqual(lines(ok(await back(ctx, sale, row(10, bag)), 201)), [[bag, 10, 1540]]);
        assert.deepEqual(lines(ok(await back(ctx, sale, row(25)), 201)), [[loose, 20, 3200], [bag, 5, 770]]);
        const again = await saved(await send(ctx, ctx, [plain(sugar, 20), bags(sugar)]));
        const [loose2, bag2] = again.items.map(id);
        assert.deepEqual(lines(ok(await back(ctx, again, [row(5, bag2), row(4, loose2.toUpperCase())]), 201)).sort(), [[loose2, 4, 640], [bag2, 5, 770]].sort());
        // The line without an id takes what the named one leaves.
        assert.deepEqual(lines(ok(await back(ctx, again, [row(20), row(16, loose2)]), 201)), [[loose2, 16, 2560], [bag2, 20, 3080]]);

        refused(await back(ctx, again, [row(1, bag2), row(2, bag2)]), 400, "VALIDATION_ERROR");
        refused(await back(ctx, again, [row(1), row(2)]), 400, "VALIDATION_ERROR");
        refused(await back(ctx, again, row(1, loose)), 400, "BUSINESS_RULE", "items.0.saleLineId");
        const over = await back(ctx, again, row(26, bag2));
        assert.equal(over.status, 400);
        assert.match(over.body.message, /only 25 left to return/);
        assert.equal((await back(ctx, again, [row(25, bag2), row(1)])).status, 400, "together more than there is");
        assert.equal((await Sale.findById(again._id).lean()).items[1].returnedQuantity, 25, "nothing of a refused return is saved");
        await assertChecks(ctx);
    });

    test("the key of a return: with a line it is another request, without one as before", async () => {
        const { ctx, sugar } = await shop();
        const sale = await saved(await send(ctx, ctx, [plain(sugar, 5), bags(sugar)]));
        const post = (items, k) => ctx.api.post(`/sales/${id(sale)}/returns`, { items }, k);
        const [k1, k2] = [key(), key()];
        const row = { itemId: id(sugar), quantity: 1 };
        const first = ok(await post([row], k1), 201);
        assert.equal(ok(await post([{ ...row, saleLineId: null }], k1))._id, first._id);
        refused(await post([{ ...row, saleLineId: id(sale.items[1]) }], k1), 409, "IDEMPOTENCY_KEY_REUSED");
        ok(await post([{ ...row, saleLineId: id(sale.items[1]) }], k2), 201);
        ok(await post([{ ...row, saleLineId: id(sale.items[1]) }], k2));
        const { clientRequestHash } = await SaleReturn.findById(first._id).select("+clientRequestHash").lean();
        assert.equal(clientRequestHash, fingerprint({
            saleId: idKey(sale._id), items: [[idKey(sugar._id), 1]], reason: null, note: null, restock: null, reasonCode: null, refundAccountId: null,
        }));
    });

    test("a plain line refunds quantity x price, as before", () => {
        const sale = { subtotal: 100, discount: 7 };
        const line = { quantity: 3, sellingPrice: 19.99, lineTotal: 59.97 };
        assert.deepEqual(returnedMoney({ sale, line, before: 1, quantity: 0.333 }), { gross: lineAmount(0.333, 19.99), discountShare: round2((7 * 6.66) / 100) });
    });
});

describe("the price of a whole bag on the product", () => {
    const put = (who, item, b) => who.api.put(`/items/${id(item)}`, b);
    const BAG = { name: "bag", size: 50 };

    test("fixed products only, never below cost, and only checked when something changed", async () => {
        const { ctx, sugar } = await shop({ kg: 0 });
        const below = (res) => assert.equal(refused(res, 400, "BUSINESS_RULE", "pack.price").message, "Selling price can't be lower than cost price");
        below(await put(ctx, sugar, { pack: { ...BAG, price: 6999.99 } }));
        assert.equal(ok(await put(ctx, sugar, { pack: { ...BAG, price: 7000 } })).pack.price, 7000);
        below(await put(ctx, sugar, { pack: { ...BAG, size: 51, price: 7000 } }));
        below(await put(ctx, sugar, { costPrice: 141, pack: { ...BAG, price: 7000 } }));
        // Raised by a delivery: the product can still be edited, the bag price only upwards.
        await stockIn(ctx, sugar._id, 1, 150);
        ok(await put(ctx, sugar, { name: "Sugar fine", pack: { name: "packet", size: 50, price: 7000 } }));
        below(await put(ctx, sugar, { pack: { name: "packet", size: 50, price: 7100 } }));
        // 7,000 / 48 a kg, kept in full: 48 of them are 7,000, not 7,000.0000001.
        const small = await createItem(ctx, { unit: "kg", costPrice: 7000 / 48, sellingPrice: 160, pack: { name: "bag", size: 48, price: 7000 } });
        assert.equal((await raw(small)).pack.price, 7000);

        for (const type of [{ dailyRate: true }, { openPrice: true }]) {
            const base = { categoryId: id(ctx.category), name: `T ${++n}`, unit: "kg", costPrice: 100, sellingPrice: 160 };
            refused(await ctx.api.post("/items", { ...base, ...type, pack: { ...BAG, price: 7700 } }), 400, "BUSINESS_RULE", "pack.price");
            const item = ok(await ctx.api.post("/items", { ...base, ...type, pack: { ...BAG, price: null } }), 201);
            refused(await put(ctx, item, { pack: { ...BAG, price: 7700 } }), 400, "BUSINESS_RULE", "pack.price");
            assert.deepEqual((await raw(item)).pack, BAG);
        }
        below(await ctx.api.post("/items", { categoryId: id(ctx.category), name: "Low", unit: "kg", costPrice: 140, sellingPrice: 160, pack: { ...BAG, price: 6000 } }));
    });

    test("daily or open removes only the price; a new loose price leaves it alone", async () => {
        for (const [on, off] of [[{ dailyRate: true }, { dailyRate: false }], [{ openPrice: true }, { openPrice: false }]]) {
            const { ctx, sugar } = await shop({ kg: 0 });
            ok(await put(ctx, sugar, { sellingPrice: 175 }));
            assert.equal((await raw(sugar)).pack.price, 7700);
            refused(await put(ctx, sugar, { ...on, pack: { ...BAG, price: 7700 } }), 400, "BUSINESS_RULE", "pack.price");
            assert.deepEqual(ok(await put(ctx, sugar, on)).pack, BAG);
            assert.deepEqual((await raw(sugar)).pack, BAG);
            assert.equal(ok(await put(ctx, sugar, { ...off, pack: { ...BAG, price: 7800 } })).pack.price, 7800);
            const both = await put(ctx, sugar, { ...on, unit: "litre" });
            assert.equal("pack" in ok(both), false);
        }
    });

    test("the right of the selling price; the catalog has the price, without the cost", async () => {
        const { ctx, sugar, cashier } = await shop();
        assert.equal((await put(cashier, sugar, { pack: { ...BAG, price: 7800 } })).status, 403);
        ok(await ctx.api.put(`/permissions/users/${cashier.user._id}`, { permissions: { items: { edit: true } } }));
        const before = ok(await cashier.api.get("/pos/catalog"));
        assert.deepEqual(before.items[0].pack, { ...BAG, price: 7700 });
        const edited = await put(cashier, sugar, { pack: { ...BAG, price: 7800 } });
        assert.doesNotMatch(JSON.stringify(ok(edited)), /cost/i);
        assert.doesNotMatch(refused(await put(cashier, sugar, { pack: { ...BAG, price: 1 } }), 400, "BUSINESS_RULE", "pack.price").message, /7000|140/);
        const delta = ok(await cashier.api.get(`/pos/catalog?since=${before.serverTime}`));
        assert.equal(delta.items[0].pack.price, 7800);
        assert.doesNotMatch(JSON.stringify(delta), /cost/i);
        // A sale answer of someone without cost rights
        const sold = ok(await send(cashier, ctx, [bags(sugar, 1, 7800), byAmount(sugar, 0.312, 50)]), 201);
        assert.doesNotMatch(JSON.stringify(sold), /cost|batchAllocations|7000/i);
    });
});

test("readOfflineLines leaves ordinary lines alone", () => {
    const items = [{ itemId: "a", quantity: 1, sellingPrice: 5 }];
    assert.deepEqual(readOfflineLines({ items, quantities: [1], paymentType: "cash", amountPaid: 5, discount: 0 }), items);
});

test("a busy day of loose, amount and bag sales with returns empties the lots to zero", async () => {
    const { ctx, sugar, cashier } = await shop({ kg: 150, costPrice: 7000 / 50 });
    const sale = await saved(await send(cashier, ctx, [bags(sugar), byAmount(sugar, 0.312, 50), plain(sugar, 0.25)]));
    ok(await back(ctx, sale, [{ itemId: id(sugar), quantity: 12.5, saleLineId: id(sale.items[0]) }, { itemId: id(sugar), quantity: 0.1, saleLineId: id(sale.items[1]) }]), 201);
    ok(await send(cashier, ctx, bags(sugar, 2)), 201);
    ok(await send(cashier, ctx, plain(sugar, await stockOf(ctx, sugar))), 201);
    assert.equal(await stockOf(ctx, sugar), 0);
    assert.equal((await ledgerState(ctx.org._id)).net("inventory", ctx.branch._id), 0);
    assert.equal(await StockBatch.countDocuments({ organizationId: ctx.org._id, remainingQuantity: { $gt: 0 } }), 0);
    await assertChecks(ctx);
});
