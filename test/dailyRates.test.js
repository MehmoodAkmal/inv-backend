// Daily rates, Step 2 (Backend): GET/PUT /rates, the history, the option on a
// product, every way to change a price, the staff floor on sales (the worked
// examples of plans/daily-rates.md section 4) and the offline check.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser } from "./helpers.js";
import Item from "../src/Schemas/item.js";
import RateSheet from "../src/Schemas/rateSheet.js";
import Category from "../src/Schemas/category.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Account from "../src/Schemas/account.js";
import Stock from "../src/Schemas/stock.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import { startLedger } from "../src/services/ledger/startLedger.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const MINUTE = 60_000;
let n = 0;
const key = () => ({ "Idempotency-Key": `rates-${Date.now()}-${++n}` });
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE);
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, field) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
    if (field) assert.ok(res.body.errors?.[field], JSON.stringify(res.body));
};
const raw = (item) => Item.findById(item._id).lean();
const sheets = (ctx) => RateSheet.find({ organizationId: ctx.org._id }).sort({ createdAt: 1 }).lean();
const line = (item, rate, lastRate) => ({ itemId: item._id, rate, lastRate });
const put = (ctx, ...rates) => ctx.api.put("/rates", { rates });
/** Move the newest sheet, so a rate change can be in the past. */
async function backdate(ctx, at) {
    const newest = (await sheets(ctx)).at(-1);
    await RateSheet.collection.updateOne({ _id: newest._id }, { $set: { createdAt: at } });
}
const allow = async (ctx, person, permissions) => ok(await ctx.api.put(`/permissions/users/${person.user._id}`, { permissions }));

const daily = (ctx, overrides = {}) => createItem(ctx, {
    name: `Tomato ${++n}`, unit: "kg", costPrice: 200, sellingPrice: 180, dailyRate: true, ...overrides,
});

/** Tomato (daily, cost 200, rate 180), chicken (daily, 500, 560) and rice (fixed, 300, 330), 100 kg of each. */
async function shop({ ledger = false } = {}) {
    const ctx = await seedOrg();
    if (ledger) await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
    const tomato = await daily(ctx);
    const chicken = await daily(ctx, { name: "Chicken", costPrice: 500, sellingPrice: 560 });
    const rice = await createItem(ctx, { name: "Rice", unit: "kg", costPrice: 300, sellingPrice: 330 });
    for (const [item, cost] of [[tomato, 200], [chicken, 500], [rice, 300]]) await stockIn(ctx, item._id, 100, cost);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, tomato, chicken, rice, cashier, manager };
}

const sale = (ctx, lines, { discount = 0, ...extra } = {}) => ({
    branchId: String(ctx.branch._id), paymentType: "cash", discount,
    items: lines.map(([item, quantity, sellingPrice]) => ({ itemId: item._id, quantity, sellingPrice })),
    // As the Counter adds up: every line rounded to a paisa
    amountPaid: Math.round(lines.reduce((s, [, q, p]) => s + Math.round(q * p * 100), 0) - discount * 100) / 100,
    ...extra,
});
const left = async (ctx, item) => (await Stock.findOne({ branchId: ctx.branch._id, itemId: item._id }).lean()).quantity;

describe("access", () => {
    test("staff get 403 on all three routes, also with Items: Edit", async () => {
        const { ctx, tomato, cashier, manager } = await shop();
        await allow(ctx, manager, { items: { edit: true } });
        for (const { api } of [cashier, manager]) {
            for (const res of [
                await api.get("/rates"), await api.get("/rates/history"),
                await api.put("/rates", { rates: [line(tomato, 190, 180)] }),
            ]) {
                assert.equal(res.status, 403);
                assert.equal(res.body.message, "You do not have permission to perform this action");
            }
        }
        assert.equal((await raw(tomato)).sellingPrice, 180);
    });

    test("another shop's product, one that does not exist and a fixed one look the same: 409, rate null, nothing saved", async () => {
        const mine = await shop();
        const other = await shop();
        const missing = { _id: String(new mongoose.Types.ObjectId()) };
        for (const item of [other.tomato, missing, mine.rice]) {
            const res = await put(mine.ctx, line(mine.tomato, 190, 180), line(item, 5, 5));
            refused(res, 409, "RATES_CHANGED");
            assert.deepEqual(Object.keys(res.body).sort(), ["changed", "code", "message", "success"]);
            assert.deepEqual(res.body.changed, [{ itemId: item._id, rate: null }]);
        }
        assert.equal((await raw(mine.tomato)).sellingPrice, 180);
        assert.equal((await raw(other.tomato)).sellingPrice, 180);

        const names = ok(await mine.ctx.api.get("/rates")).items.map((i) => i.id);
        assert.ok(!names.includes(other.tomato._id));
        assert.deepEqual(ok(await mine.ctx.api.get(`/rates/history?itemId=${other.tomato._id}`)), []);
    });
});

describe("GET /rates", () => {
    test("active daily products by name, with today's day and how many are not set", async () => {
        const ctx = await seedOrg();
        assert.deepEqual(ok(await ctx.api.get("/rates")), { day: todayLocal(), notSet: 0, items: [] });

        const b = await daily(ctx, { name: "Bhindi" });
        const a = await daily(ctx, { name: "Aloo", costPrice: 50, sellingPrice: 60 });
        const off = await daily(ctx, { name: "Old" });
        await createItem(ctx, { name: "Fixed" });
        ok(await ctx.api.put(`/items/${off._id}`, { isActive: false }));
        await Item.updateOne({ _id: b._id }, { $set: { rateDay: addDays(todayLocal(), -1) } });

        assert.deepEqual(ok(await ctx.api.get("/rates")), {
            day: todayLocal(), notSet: 1,
            items: [
                { id: a._id, name: "Aloo", unit: "kg", costPrice: 50, rate: 60, rateDay: todayLocal() },
                { id: b._id, name: "Bhindi", unit: "kg", costPrice: 200, rate: 180, rateDay: addDays(todayLocal(), -1) },
            ],
        });
    });
});

describe("PUT /rates", () => {
    /** Two daily products last set yesterday, without any history yet. */
    async function yesterday() {
        const ctx = await seedOrg();
        const [a, b] = [await daily(ctx, { name: "Tomato" }), await daily(ctx, { name: "Chicken", sellingPrice: 560 })];
        await Item.updateMany({ organizationId: ctx.org._id }, { $set: { rateDay: addDays(todayLocal(), -1) } });
        await RateSheet.collection.deleteMany({ organizationId: ctx.org._id });
        return { ctx, a, b };
    }

    test("set, keep, a second change the same day, and a repeated request", async () => {
        const { ctx, a, b } = await yesterday();
        const day = todayLocal();
        const body = [line(a, 190, 180), line(b, 560, 560)];
        assert.deepEqual(ok(await put(ctx, ...body)), { day, saved: 2, changed: 1 });
        assert.equal((await raw(a)).sellingPrice, 190);
        for (const item of [a, b]) assert.equal((await raw(item)).rateDay, day);

        assert.deepEqual(ok(await put(ctx, ...body)), { day, saved: 0, changed: 0 }, "a repeat has nothing to save");
        let all = await sheets(ctx);
        assert.equal(all.length, 1);
        assert.equal(all[0].day, day);
        assert.equal(String(all[0].createdBy), String(ctx.admin._id));
        assert.deepEqual(all[0].lines.map((l) => [String(l.itemId), l.itemName, l.rate, l.previousRate]), [
            [a._id, "Tomato", 190, 180], [b._id, "Chicken", 560, 560],
        ]);

        assert.deepEqual(ok(await put(ctx, line(a, 195.5, 190), line(b, 560, 560))), { day, saved: 1, changed: 1 });
        all = await sheets(ctx);
        assert.equal(all.length, 2);
        assert.deepEqual(all[1].lines.map((l) => [l.rate, l.previousRate]), [[195.5, 190]]);
        assert.equal(ok(await ctx.api.get("/rates")).notSet, 0);
    });

    test("a rate below cost is saved", async () => {
        const { ctx, a } = await yesterday();
        ok(await put(ctx, line(a, 1.25, 180)));
        assert.equal((await raw(a)).sellingPrice, 1.25);
    });

    test("somebody else changed one of them: 409 with its rate, and nothing is saved", async () => {
        const { ctx, a, b } = await yesterday();
        ok(await put(ctx, line(a, 185, 180)));
        const res = await put(ctx, line(a, 190, 180), line(b, 570, 560));
        refused(res, 409, "RATES_CHANGED");
        assert.deepEqual(res.body.changed, [{ itemId: a._id, rate: 185 }]);
        assert.equal((await raw(a)).sellingPrice, 185);
        assert.equal((await raw(b)).sellingPrice, 560);
        assert.equal((await sheets(ctx)).length, 1);
    });

    test("400 with the row of each wrong rate", async () => {
        const { ctx, a, b } = await yesterday();
        for (const wrong of [0, -5, 1.999, "abc", null, undefined]) {
            const res = await put(ctx, line(a, 190, 180), line(b, wrong, 560));
            refused(res, 400, "VALIDATION_ERROR", "rates.1.rate");
            assert.equal(res.body.errors["rates.0.rate"], undefined);
        }
        refused(await put(ctx), 400, "VALIDATION_ERROR", "rates");
        refused(await put(ctx, line(a, 1, 180), { ...line(a, 2, 180), itemId: a._id.toUpperCase() }), 400, "VALIDATION_ERROR", "rates.1");
        refused(await put(ctx, { itemId: a._id, rate: 5 }), 400, "VALIDATION_ERROR", "rates.0.lastRate");
        refused(await ctx.api.put("/rates"), 400, "VALIDATION_ERROR", "rates");
        const many = Array.from({ length: 1001 }, () => line({ _id: String(new mongoose.Types.ObjectId()) }, 1, 1));
        refused(await put(ctx, ...many), 400, "VALIDATION_ERROR", "rates");
        assert.equal((await sheets(ctx)).length, 0);
    });

    test("1000 rates fit in one request", async () => {
        const { ctx } = await yesterday();
        const many = Array.from({ length: 1000 }, () => line({ _id: String(new mongoose.Types.ObjectId()) }, 12345.67, 12345.67));
        refused(await put(ctx, ...many), 409, "RATES_CHANGED"); // read and checked, not "too large"
    });

    test("two identical saves at once: both 200, one history record", async () => {
        const { ctx, a, b } = await yesterday();
        const body = [line(a, 190, 180), line(b, 560, 560)];
        const saved = (await Promise.all([put(ctx, ...body), put(ctx, ...body), put(ctx, ...body)])).map((r) => ok(r).saved);
        assert.deepEqual(saved.sort(), [0, 0, 2]);
        assert.equal((await sheets(ctx)).length, 1);
    });

    test("two different saves at once: one 200, one 409, and only the winner's rate", async () => {
        const { ctx, a, b } = await yesterday();
        const all = await Promise.all([190, 195].map((rate) => put(ctx, line(a, rate, 180), line(b, rate + 400, 560))));
        assert.deepEqual(all.map((r) => r.status).sort(), [200, 409]);
        const won = all[0].status === 200 ? 190 : 195;
        assert.equal((await raw(a)).sellingPrice, won);
        assert.equal((await raw(b)).sellingPrice, won + 400);
        const loser = all.find((r) => r.status === 409);
        assert.deepEqual(loser.body.changed, [{ itemId: a._id, rate: won }, { itemId: b._id, rate: won + 400 }]);
        assert.equal((await sheets(ctx)).length, 1);
    });

    test("a write between the read and the save makes it read the products again", async (t) => {
        const { ctx, a } = await yesterday();
        const real = Item.bulkWrite.bind(Item);
        const mock = t.mock.method(Item, "bulkWrite", async (...args) => {
            if (mock.mock.callCount() === 0) await Item.updateOne({ _id: a._id }, { $set: { sellingPrice: 185 } });
            return real(...args);
        });
        const res = await put(ctx, line(a, 190, 180));
        refused(res, 409, "RATES_CHANGED");
        assert.deepEqual(res.body.changed, [{ itemId: a._id, rate: 185 }]);
        assert.equal(mock.mock.callCount(), 1, "the second run stopped at the check");
        assert.equal((await raw(a)).sellingPrice, 185);
        assert.equal((await sheets(ctx)).length, 0);
    });

    test("a failed history insert leaves every price as it was, on every path", async (t) => {
        const { ctx, a, b } = await yesterday();
        t.mock.method(console, "error", () => {});
        t.mock.method(RateSheet, "create", async () => { throw new Error("no space"); });
        const before = [await raw(a), await raw(b)];
        const branchId = String(ctx.branch._id);
        for (const res of [
            await put(ctx, line(a, 190, 180), line(b, 570, 560)),
            await ctx.api.put(`/items/${a._id}`, { sellingPrice: 190 }),
            await ctx.api.post("/stock/add", { itemId: a._id, branchId, quantity: 1, sellingPrice: 190 }),
            await ctx.api.post("/purchases", { branchId, lines: [{ itemId: a._id, quantity: 1, costPrice: 210, sellingPrice: 190 }] }),
            await ctx.api.post("/items", { categoryId: String(ctx.category._id), name: "Never", costPrice: 1, sellingPrice: 2, dailyRate: true }),
        ]) assert.equal(res.status, 500);
        assert.deepEqual([await raw(a), await raw(b)], before);
        assert.equal(await Item.countDocuments({ organizationId: ctx.org._id }), 2);
        assert.equal(await Stock.countDocuments({ organizationId: ctx.org._id }), 0);
    });

    test("the day changes at midnight in Pakistan, not in UTC", async (t) => {
        const { ctx, a } = await yesterday();
        // 18:59 UTC is 23:59 in Karachi; two minutes later it is the next day there
        // Three days back, so neither day is the "yesterday" of the products, also
        // between midnight and 5 in Karachi, when the UTC date is one behind.
        const utcDay = new Date(Date.now() - 3 * 24 * 60 * MINUTE).toISOString().slice(0, 10);
        t.mock.timers.enable({ apis: ["Date"], now: new Date(`${utcDay}T18:59:00Z`) });
        assert.equal(ok(await put(ctx, line(a, 180, 180))).day, utcDay);
        assert.equal(ok(await put(ctx, line(a, 180, 180))).saved, 0);
        assert.equal(ok(await ctx.api.get("/rates")).items.find((i) => i.id === a._id).rateDay, utcDay);

        t.mock.timers.setTime(new Date(`${utcDay}T19:01:00Z`).getTime());
        assert.equal(ok(await ctx.api.get("/rates")).notSet, 2);
        assert.deepEqual(ok(await put(ctx, line(a, 180, 180))), { day: addDays(utcDay, 1), saved: 1, changed: 0 });
    });
});

describe("GET /rates/history", () => {
    test("newest first, page by page, and one product at a time", async () => {
        const ctx = await seedOrg();
        const a = await daily(ctx, { name: "Tomato" });
        const b = await daily(ctx, { name: "Chicken", sellingPrice: 560 });
        ok(await put(ctx, line(a, 190, 180), line(b, 570, 560)));
        ok(await put(ctx, line(a, 200, 190)));

        const first = await ctx.api.get("/rates/history?limit=2");
        assert.equal(ok(first).length, 2);
        assert.deepEqual(first.body.pagination, { hasMore: true });
        const [newest] = first.body.data;
        assert.deepEqual(Object.keys(newest).sort(), ["by", "createdAt", "day", "id", "lines"]);
        assert.deepEqual(newest.by, { firstName: "Owner", lastName: "Test" });
        assert.equal(newest.day, todayLocal());
        assert.deepEqual(newest.lines, [{ itemId: a._id, name: "Tomato", rate: 200, previousRate: 190 }]);

        const next = await ctx.api.get(`/rates/history?limit=2&before=${encodeURIComponent(first.body.data.at(-1).createdAt)}`);
        assert.deepEqual(ok(next).map((s) => s.lines), [
            [{ itemId: b._id, name: "Chicken", rate: 560, previousRate: null }],
            [{ itemId: a._id, name: "Tomato", rate: 180, previousRate: null }],
        ]);
        assert.deepEqual(next.body.pagination, { hasMore: false });

        const only = ok(await ctx.api.get(`/rates/history?itemId=${b._id}`));
        assert.deepEqual(only.map((s) => s.lines.map((l) => [l.name, l.rate])), [[["Chicken", 570]], [["Chicken", 560]]]);
        refused(await ctx.api.get("/rates/history?limit=0"), 400, "VALIDATION_ERROR", "limit");
        refused(await ctx.api.get("/rates/history?itemId=x"), 400, "VALIDATION_ERROR", "itemId");
    });
});

describe("the option on a product", () => {
    const listed = async (ctx, item) => ok(await ctx.api.get("/rates")).items.find((i) => i.id === item._id);

    test("created as daily: below cost is fine, today is set, one history line", async () => {
        const ctx = await seedOrg();
        const item = await daily(ctx, { openingStock: [{ branchId: String(ctx.branch._id), quantity: 5 }] });
        assert.equal(item.dailyRate, true);
        assert.equal(item.rateDay, todayLocal());
        const [sheet, ...more] = await sheets(ctx);
        assert.equal(more.length, 0);
        assert.deepEqual(sheet.lines, [{ itemId: new mongoose.Types.ObjectId(item._id), itemName: item.name, rate: 180, previousRate: null }]);
    });

    test("a repeated create with the same key makes one product and one history line", async () => {
        const ctx = await seedOrg();
        const headers = key();
        const body = { categoryId: String(ctx.category._id), name: "Once", costPrice: 2, sellingPrice: 1, dailyRate: true };
        const all = await Promise.all([1, 2].map(() => ctx.api.post("/items", body, headers)));
        assert.deepEqual(all.map((r) => r.status).sort(), [200, 201]);
        assert.equal((await sheets(ctx)).length, 1);
    });

    test("a fixed product stores neither field and writes no history", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { dailyRate: false });
        ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: false }));
        ok(await ctx.api.put(`/items/${item._id}`, { sellingPrice: 170 }));
        ok(await ctx.api.post("/stock/add", { itemId: item._id, branchId: String(ctx.branch._id), quantity: 1, sellingPrice: 175 }), 201);
        const doc = await raw(item);
        assert.equal(doc.sellingPrice, 175);
        for (const f of ["dailyRate", "rateDay"]) assert.equal(f in doc, false, f);
        assert.equal((await sheets(ctx)).length, 0);
    });

    test("switched on without a price: today's rate still has to be set", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        const res = ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: true }));
        assert.equal(res.dailyRate, true);
        assert.equal(res.rateDay, undefined);
        assert.equal(res.sellingPrice, 150);
        assert.equal((await listed(ctx, item)).rateDay, null);
        assert.equal(ok(await ctx.api.get("/rates")).notSet, 1);
        assert.equal((await sheets(ctx)).length, 0);
    });

    test("switched on with a price, new or the same: that is today's rate", async () => {
        const ctx = await seedOrg();
        for (const sellingPrice of [90, 150]) {
            const item = await createItem(ctx);
            const res = ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: true, sellingPrice }));
            assert.equal(res.rateDay, todayLocal());
            assert.equal(res.sellingPrice, sellingPrice);
            const l = (await sheets(ctx)).at(-1).lines[0];
            assert.deepEqual([String(l.itemId), l.rate, l.previousRate], [item._id, sellingPrice, 150]);
        }
    });

    test("off and on again: today's rate is not set any more, and no old day comes back", async () => {
        const ctx = await seedOrg();
        const item = await daily(ctx, { sellingPrice: 250 });
        const off = ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: false }));
        assert.equal(off.dailyRate, false);
        assert.equal(off.rateDay, undefined);
        assert.equal(await listed(ctx, item), undefined);
        ok(await ctx.api.put(`/items/${item._id}`, { sellingPrice: 260 })); // a fixed price now: no rate
        assert.equal((await sheets(ctx)).length, 1);
        ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: true }));
        assert.equal((await listed(ctx, item)).rateDay, null);
    });

    test("switched off below cost: 400 on sellingPrice, unless a good price comes with it", async () => {
        const ctx = await seedOrg();
        const item = await daily(ctx);
        const res = await ctx.api.put(`/items/${item._id}`, { dailyRate: false });
        refused(res, 400, "BUSINESS_RULE", "sellingPrice");
        assert.equal(res.body.message, "Selling price can't be lower than cost price");
        refused(await ctx.api.put(`/items/${item._id}`, { dailyRate: false, sellingPrice: 199 }), 400, "BUSINESS_RULE", "sellingPrice");
        assert.equal((await raw(item)).dailyRate, true);
        assert.equal(ok(await ctx.api.put(`/items/${item._id}`, { dailyRate: false, sellingPrice: 200 })).sellingPrice, 200);
        refused(await ctx.api.put(`/items/${item._id}`, { sellingPrice: 199 }), 400, "BUSINESS_RULE", "sellingPrice");
    });

    test("only the owner switches it; staff with Items rights edit the rest", async () => {
        const { ctx, tomato, rice, manager } = await shop();
        await allow(ctx, manager, { items: { create: true, edit: true } });
        const { api } = manager;
        const create = { categoryId: String(ctx.category._id), name: "Mine", costPrice: 1, sellingPrice: 2 };
        refused(await api.post("/items", { ...create, dailyRate: true }), 403, "BUSINESS_RULE", "dailyRate");
        ok(await api.post("/items", { ...create, dailyRate: false }), 201);
        refused(await api.put(`/items/${rice._id}`, { dailyRate: true }), 403, "BUSINESS_RULE", "dailyRate");
        refused(await api.put(`/items/${tomato._id}`, { dailyRate: false }), 403, "BUSINESS_RULE", "dailyRate");
        ok(await api.put(`/items/${rice._id}`, { dailyRate: false }));

        refused(await api.put(`/items/${tomato._id}`, { sellingPrice: 185 }), 403, "BUSINESS_RULE", "sellingPrice");
        const res = ok(await api.put(`/items/${tomato._id}`, { name: "Red tomato", sellingPrice: 180, costPrice: 210, dailyRate: true }));
        assert.deepEqual([res.name, res.sellingPrice, res.costPrice], ["Red tomato", 180, 210]);
        assert.equal((await raw(rice)).dailyRate, undefined);
        assert.equal((await raw(tomato)).dailyRate, true);
    });

    test("staff saving a price while the owner switches the option on are refused", async (t) => {
        const { ctx, rice, manager } = await shop();
        await allow(ctx, manager, { items: { edit: true } });
        const real = Category.findOne.bind(Category);
        let done = false;
        // Runs after updateItem has read the product as a fixed one
        t.mock.method(Category, "findOne", (...args) => {
            const query = real(...args);
            if (done) return query;
            done = true;
            return Item.updateOne({ _id: rice._id }, { $set: { dailyRate: true } }).then(() => query);
        });
        const res = await manager.api.put(`/items/${rice._id}`, { sellingPrice: 400, categoryId: String(ctx.category._id) });
        refused(res, 403, "BUSINESS_RULE", "sellingPrice");
        assert.equal(done, true);
        assert.equal((await raw(rice)).sellingPrice, 330);
    });

    test("the other product checks still apply to a daily product", async () => {
        const { ctx, tomato, rice } = await shop();
        refused(await ctx.api.put(`/items/${tomato._id}`, { sku: rice.sku, sellingPrice: 190 }), 400, "DUPLICATE", "sku");
        refused(await ctx.api.put(`/items/${tomato._id}`, { sellingPrice: 0 }), 400, "BUSINESS_RULE", "sellingPrice");
        assert.equal((await raw(tomato)).sellingPrice, 180);
        const other = await seedOrg();
        assert.equal((await other.api.put(`/items/${tomato._id}`, { sellingPrice: 190 })).status, 404);
    });
});

describe("other ways to change a price", () => {
    const ways = {
        "product form": (api, ctx, item, sellingPrice) => api.put(`/items/${item._id}`, { sellingPrice }),
        "stock in": (api, ctx, item, sellingPrice) =>
            api.post("/stock/add", { itemId: item._id, branchId: String(ctx.branch._id), quantity: 1, sellingPrice }),
        "bill": (api, ctx, item, sellingPrice) => api.post("/purchases", {
            branchId: String(ctx.branch._id),
            lines: [{ itemId: ctx.riceId, quantity: 1, costPrice: 300 }, { itemId: item._id, quantity: 1, costPrice: 200, sellingPrice }],
        }),
    };
    for (const [name, change] of Object.entries(ways)) {
        test(`${name}: the owner's new price is today's rate, with history; staff are refused`, async () => {
            const { ctx, tomato, rice, manager } = await shop();
            ctx.riceId = rice._id;
            await allow(ctx, manager, { items: { edit: true } });
            await Item.updateOne({ _id: tomato._id }, { $set: { rateDay: "2026-01-01" } });
            const count = (await sheets(ctx)).length;
            const stock = await left(ctx, tomato);

            const field = name === "bill" ? "lines.1.sellingPrice" : "sellingPrice";
            refused(await change(manager.api, ctx, tomato, 185), 403, "BUSINESS_RULE", field);
            refused(await change(ctx.api, ctx, tomato, 0), 400, "BUSINESS_RULE", field);
            assert.equal(await left(ctx, tomato), stock);

            // The same value is allowed and is not a new rate, for staff and the owner
            for (const api of [manager.api, ctx.api]) assert.ok((await change(api, ctx, tomato, 180)).status < 300);
            assert.equal((await raw(tomato)).rateDay, "2026-01-01");
            assert.equal((await sheets(ctx)).length, count);

            const res = await change(ctx.api, ctx, tomato, 185);
            assert.ok(res.status < 300, JSON.stringify(res.body));
            const doc = await raw(tomato);
            assert.deepEqual([doc.sellingPrice, doc.rateDay], [185, todayLocal()]);
            const all = await sheets(ctx);
            assert.equal(all.length, count + 1);
            assert.deepEqual(all.at(-1).lines.map((l) => [String(l.itemId), l.rate, l.previousRate]), [[tomato._id, 185, 180]]);
        });
    }

    test("a new cost alone keeps the rate and its day, and staff may receive without a price", async () => {
        const { ctx, tomato, manager } = await shop();
        await Item.updateOne({ _id: tomato._id }, { $set: { rateDay: "2026-01-01" } });
        ok(await manager.api.post("/stock/add", { itemId: tomato._id, branchId: String(ctx.branch._id), quantity: 1, costPrice: 230 }), 201);
        const doc = await raw(tomato);
        assert.deepEqual([doc.costPrice, doc.sellingPrice, doc.rateDay], [230, 180, "2026-01-01"]);
    });
});

describe("staff sales below cost (worked examples)", () => {
    test("1: 2 kg tomato at the rate is sold, and the real cost and loss are in the books", async () => {
        const { ctx, tomato, cashier } = await shop({ ledger: true });
        const { _id } = ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 180]])), 201);
        const saved = await mongoose.model("Sale").findById(_id).lean();
        assert.equal(saved.totalAmount, 360);
        assert.equal(saved.items[0].costPriceAtSale, 200);
        const cogs = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cogs" }).lean();
        assert.ok(cogs, "the ledger has a cost of goods account");
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceId: saved._id }).lean();
        assert.equal(entry.lines.find((l) => String(l.accountId) === String(cogs._id)).debit, 400);
    });

    test("2: with Rs 10 off it is refused, nothing is taken", async () => {
        const { ctx, tomato, cashier } = await shop();
        refused(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 180]], { discount: 10 })), 403, "BELOW_COST", "discount");
        assert.equal(await left(ctx, tomato), 100);
    });

    test("3 and 4: the discount may use up the profit on the rice and not a rupee more", async () => {
        const { ctx, tomato, rice, manager } = await shop();
        const cart = [[tomato, 2, 180], [rice, 5, 330]];
        refused(await manager.api.post("/sales", sale(ctx, cart, { discount: 151 })), 403, "BELOW_COST", "discount");
        refused(await manager.api.post("/sales", sale(ctx, cart, { discount: 150.01 })), 403, "BELOW_COST", "discount");
        assert.equal(ok(await manager.api.post("/sales", sale(ctx, cart, { discount: 150 })), 201).totalAmount, 1860);
    });

    test("5: tomato and chicken with Rs 40 off is sold", async () => {
        const { ctx, tomato, chicken, cashier } = await shop();
        ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 180], [chicken, 1, 560]], { discount: 40 })), 201);
    });

    test("6: a fixed product below cost is refused as before", async () => {
        const { ctx, tomato, rice, cashier } = await shop();
        await Item.updateOne({ _id: rice._id }, { $set: { sellingPrice: 280 } });
        refused(await cashier.api.post("/sales", sale(ctx, [[rice, 5, 280]])), 403, "BELOW_COST");
        refused(await cashier.api.post("/sales", sale(ctx, [[rice, 5, 280], [tomato, 2, 180]])), 403, "BELOW_COST");
    });

    test("7: a manager who may edit prices can't go below the owner's rate", async () => {
        const { ctx, tomato, manager } = await shop();
        await allow(ctx, manager, { sales: { editPrice: true } });
        refused(await manager.api.post("/sales", sale(ctx, [[tomato, 2, 170]])), 403, "BELOW_COST");
        ok(await manager.api.post("/sales", sale(ctx, [[tomato, 2, 185]])), 201);
    });

    test("9: online at the rate from before a change is refused with today's price, nothing is sold", async () => {
        const { ctx, tomato, cashier } = await shop();
        ok(await put(ctx, line(tomato, 195, 180)));
        const res = await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 180]]));
        assert.equal(res.status, 403);
        assert.equal(res.body.message, `You can't change the price of "${tomato.name}". Its price is 195.`);
        assert.equal(await left(ctx, tomato), 100);
        ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 195]])), 201);
    });

    test("the owner is exempt, and two tomato lines count together", async () => {
        const { ctx, tomato, cashier } = await shop();
        ok(await ctx.api.post("/sales", sale(ctx, [[tomato, 2, 100]], { discount: 50 })), 201);
        const two = [[tomato, 1.5, 180], [tomato, 0.255, 180]];
        ok(await cashier.api.post("/sales", sale(ctx, two)), 201);
        refused(await cashier.api.post("/sales", sale(ctx, two, { discount: 0.01 })), 403, "BELOW_COST");
    });

    test("a daily product without a price yet counts at its full cost", async () => {
        const { ctx, tomato, chicken, cashier } = await shop();
        await Item.updateOne({ _id: tomato._id }, { $set: { sellingPrice: 0 } });
        refused(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 0], [chicken, 1, 560]])), 403, "BELOW_COST");
    });

    test("yesterday's rate still sells", async () => {
        const { ctx, tomato, cashier } = await shop();
        await Item.updateOne({ _id: tomato._id }, { $set: { rateDay: "2026-01-01" } });
        ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 2, 180]])), 201);
    });

    test("weighed quantities at the rate are never refused for rounding", async () => {
        const { ctx, tomato, chicken, cashier } = await shop();
        let last = 180;
        for (const rate of [145, 179.99, 199.99, 200, 133.33, 200.01]) {
            ok(await put(ctx, line(tomato, rate, last)));
            last = rate;
            for (const q of [0.235, 0.001, 1.005, 2.675, 0.333, 1.115]) {
                ok(await cashier.api.post("/sales", sale(ctx, [[tomato, q, rate]])), 201);
                ok(await cashier.api.post("/sales", sale(ctx, [[tomato, q, rate], [chicken, 0.335, 560], [tomato, 0.145, rate]])), 201);
            }
        }
    });

    test("an old price with 3 decimals sells too", async () => {
        const { ctx, tomato, cashier } = await shop();
        await Item.updateOne({ _id: tomato._id }, { $set: { sellingPrice: 180.005 } });
        ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 7.5, 180.005]])), 201);
        const { rate } = ok(await ctx.api.get("/rates")).items.find((i) => i.id === tomato._id);
        assert.equal(ok(await put(ctx, line(tomato, rate, rate))).saved, 0, "keeping it does not end in a 409");
    });
});

describe("offline sales and rate changes", () => {
    /** Tomato went from 180 to 195 an hour ago ("11:00"); it was first set yesterday. */
    async function changedAnHourAgo() {
        const all = await shop();
        const { ctx, tomato } = all;
        // The first history (tomato, then chicken) moves back a day
        await RateSheet.collection.updateMany({ organizationId: ctx.org._id }, { $set: { createdAt: ago(24 * 60) } });
        ok(await put(ctx, line(tomato, 195, 180)));
        await backdate(ctx, ago(60));
        return all;
    }
    const offline = (ctx, lines, soldAt, extra = {}) => sale(ctx, lines, { offline: true, soldAt: soldAt.toISOString(), ...extra });
    const reasons = async (api, body) => ok(await api.post("/sales", body, key()), 201).reviewReasons ?? [];

    test("10: sold at 180 before the change: no flag", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        const data = ok(await cashier.api.post("/sales", offline(ctx, [[tomato, 2, 180]], ago(75)), key()), 201);
        assert.equal(data.needsReview, false);
        assert.equal(data.items[0].listPrice ?? null, null);
    });

    test("11: sold at 180 within 5 minutes of the change: no flag", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        assert.deepEqual(await reasons(cashier.api, offline(ctx, [[tomato, 2, 180]], ago(57))), []);
    });

    test("12: sold at 180 half an hour after the change: price_changed and below_cost", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        const data = ok(await cashier.api.post("/sales", offline(ctx, [[tomato, 2, 180]], ago(30)), key()), 201);
        assert.deepEqual(data.reviewReasons, ["price_changed", "below_cost"]);
        assert.equal(data.items[0].listPrice, 195);
    });

    test("a rate that was never right, and a discount below the old rate, are flagged", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        assert.deepEqual(await reasons(cashier.api, offline(ctx, [[tomato, 2, 170]], ago(75))), ["price_changed", "below_cost"]);
        assert.deepEqual(await reasons(cashier.api, offline(ctx, [[tomato, 2, 180]], ago(75), { discount: 5 })), ["below_cost"]);
    });

    test("a rate set after the sale does not make the sale right, one set in between two changes does", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        ok(await put(ctx, line(tomato, 210, 195)));
        await backdate(ctx, ago(40));
        ok(await put(ctx, line(tomato, 220, 210)));
        await backdate(ctx, ago(20));
        assert.deepEqual(await reasons(cashier.api, offline(ctx, [[tomato, 1, 195]], ago(50))), []);
        assert.deepEqual(await reasons(cashier.api, offline(ctx, [[tomato, 1, 210]], ago(30))), []);
        assert.ok((await reasons(cashier.api, offline(ctx, [[tomato, 1, 210]], ago(50)))).includes("price_changed"));
        assert.ok((await reasons(cashier.api, offline(ctx, [[tomato, 1, 180]], ago(30)))).includes("price_changed"));
    });

    test("another shop's history is never used", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        const other = await seedOrg();
        await RateSheet.create({
            organizationId: other.org._id, day: todayLocal(), createdBy: other.admin._id,
            lines: [{ itemId: tomato._id, itemName: "x", rate: 171, previousRate: 170 }],
        });
        assert.ok((await reasons(cashier.api, offline(ctx, [[tomato, 1, 170]], ago(75)))).includes("price_changed"));
    });

    test("a sale from a month that is closed uses the time it was really made", async () => {
        const { ctx, tomato, cashier } = await changedAnHourAgo();
        const soldAt = ago(75);
        await mongoose.model("MonthClose").collection.insertOne({
            organizationId: ctx.org._id, branchId: null, monthKey: todayLocal(soldAt).slice(0, 7),
        });
        const data = ok(await cashier.api.post("/sales", offline(ctx, [[tomato, 2, 180]], soldAt), key()), 201);
        assert.equal(data.soldAtOriginal, soldAt.toISOString());
        assert.ok(!(data.reviewReasons ?? []).includes("price_changed"));
        assert.ok(!(data.reviewReasons ?? []).includes("below_cost"));
    });

    test("the history is read only when a daily product was sold at another rate", async (t) => {
        const { ctx, tomato, rice, cashier } = await changedAnHourAgo();
        const find = t.mock.method(RateSheet, "find");
        ok(await cashier.api.post("/sales", offline(ctx, [[tomato, 1, 195], [rice, 1, 330]], ago(75)), key()), 201);
        ok(await cashier.api.post("/sales", offline(ctx, [[rice, 1, 320]], ago(75)), key()), 201);
        ok(await cashier.api.post("/sales", { ...offline(ctx, [[tomato, 1, 180]], ago(75)), soldAt: undefined }, key()), 201);
        ok(await cashier.api.post("/sales", sale(ctx, [[tomato, 1, 195]])), 201);
        ok(await ctx.api.post("/sales", offline(ctx, [[tomato, 1, 180]], ago(75)), key()), 201);
        assert.equal(find.mock.callCount(), 0);
        ok(await cashier.api.post("/sales", offline(ctx, [[tomato, 1, 180]], ago(75)), key()), 201);
        assert.equal(find.mock.callCount(), 1);
    });
});

describe("GET /pos/catalog", () => {
    test("a rate stamped just before `since` is sent, a fixed price is not", async () => {
        const { ctx, tomato, chicken, rice } = await shop();
        const since = new Date(Date.now() + MINUTE);
        const stamp = (item, before) => Item.collection.updateOne(
            { _id: new mongoose.Types.ObjectId(item._id) }, { $set: { updatedAt: new Date(since - before) } });
        await stamp(tomato, 3000);
        await stamp(rice, 3000);
        await stamp(chicken, 11_000);
        const data = ok(await ctx.api.get(`/pos/catalog?branchId=${ctx.branch._id}&since=${encodeURIComponent(since.toISOString())}`));
        assert.deepEqual(data.items.map((i) => i.id), [tomato._id]);
        assert.deepEqual(Object.keys(data.items[0]).sort(),
            ["barcode", "categoryId", "categoryName", "id", "name", "reorderLevel", "sellingPrice", "sku", "stock", "unit"]);
    });
});
