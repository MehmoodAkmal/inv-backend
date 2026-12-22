// A2: discount limits per role, free sales, below cost, offline flagged (never
// refused), org settings, and the closed-day flag on the sale response.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser } from "./helpers.js";
import { localDateString } from "../src/utils/period.js";
import { discountLimitFor, overLimit } from "../src/services/discountRules.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `disc-${Date.now()}-${++keyN}` });

// One item: cost 100, price 1000 (so percent maths is easy), 100 in stock.
async function shop() {
    const ctx = await seedOrg();
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 1000 });
    await stockIn(ctx, item._id, 100, 100);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    return { ctx, item, cashier, manager };
}

const body = (ctx, itemId, { qty = 1, price = 1000, discount, offline } = {}) => {
    const subtotal = qty * price;
    return {
        branchId: ctx.branch._id.toString(),
        paymentType: "cash",
        items: [{ itemId, quantity: qty, sellingPrice: price }],
        discount,
        amountPaid: subtotal - (discount || 0),
        ...(offline ? { offline: true } : {}),
    };
};
const stockOf = async (ctx, itemId) =>
    (await mongoose.model("Stock").findOne({ branchId: ctx.branch._id, itemId }).lean()).quantity;
const salesCount = (ctx) => mongoose.model("Sale").countDocuments({ organizationId: ctx.org._id });

describe("pure rules", () => {
    test("defaults and limits by role", () => {
        assert.equal(discountLimitFor("admin", null), null);
        assert.equal(discountLimitFor("manager", {}), 10);
        assert.equal(discountLimitFor("cashier", {}), 5);
        assert.equal(discountLimitFor("cashier", { discountLimitCashier: 0 }), 0);
        assert.equal(discountLimitFor("manager", { discountLimitManager: 25 }), 25);
    });
    test("compared in paisa at the boundary", () => {
        assert.equal(overLimit(1000, 50, 5), false);
        assert.equal(overLimit(1000, 50.01, 5), true);
        assert.equal(overLimit(19.99, 0.99, 5), false); // 4.95%
        assert.equal(overLimit(19.99, 1.01, 5), true);
        assert.equal(overLimit(1000, 0, 0), false);
        assert.equal(overLimit(1000, 0.01, 0), true);
    });
});

describe("online: cashier (default limit 5%)", () => {
    test("exactly 5% is allowed", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 50 }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.totalAmount, 950);
        assert.ok(!res.body.data.needsReview);
    });
    test("above 5% is refused with 403 DISCOUNT_LIMIT and nothing is saved", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 50.01 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "DISCOUNT_LIMIT");
        assert.equal(res.body.limit, 5);
        assert.ok(res.body.errors.discount);
        assert.match(res.body.message, /5%/);
        assert.equal(await stockOf(ctx, item._id), 100);
        assert.equal(await salesCount(ctx), 0);
    });
    test("no discount is always fine", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id));
        assert.equal(res.status, 201);
    });
});

describe("online: manager (default limit 10%)", () => {
    test("10% passes, 10.01% is refused", async () => {
        const { ctx, item, manager } = await shop();
        assert.equal((await manager.api.post("/sales", body(ctx, item._id, { discount: 100 }))).status, 201);
        const res = await manager.api.post("/sales", body(ctx, item._id, { discount: 100.1 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "DISCOUNT_LIMIT");
        assert.equal(res.body.limit, 10);
    });
});

describe("online: owner", () => {
    test("owner has no percent limit (90% is fine, total above cost)", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", body(ctx, item._id, { discount: 850 }));
        assert.equal(res.status, 201, res.body.message);
    });
    test("owner may sell below cost", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", body(ctx, item._id, { discount: 950 })); // total 50 < cost 100
        assert.equal(res.status, 201, res.body.message);
    });
    test("owner cannot discount above the subtotal", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", { ...body(ctx, item._id, { discount: 1001 }), amountPaid: 0 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.discount);
    });
    test("owner cannot discount 100% (total 0)", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", { ...body(ctx, item._id, { discount: 1000 }), amountPaid: 0 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.discount);
        assert.equal(await stockOf(ctx, item._id), 100);
        assert.equal(await salesCount(ctx), 0);
    });
    test("a 150% discount is refused for the owner too", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", { ...body(ctx, item._id, { discount: 1500 }), amountPaid: 0 });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.discount);
    });
    test("cashier at 100% gets the free-sale 400, not a limit error that hides it", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", { ...body(ctx, item._id, { discount: 1000 }), amountPaid: 0 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
    });
});

describe("online: below cost", () => {
    test("cashier below cost without any discount is refused 403 BELOW_COST and stock is untouched", async () => {
        const { ctx, item, cashier } = await shop();
        // price edit is not allowed for cashier, so use an owner-priced item at the same cost:
        const cheap = await createItem(ctx, { costPrice: 50, sellingPrice: 80 });
        await stockIn(ctx, cheap._id, 10, 100);
        const res = await cashier.api.post("/sales", body(ctx, cheap._id, { price: 80 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "BELOW_COST");
        assert.equal(await stockOf(ctx, cheap._id), 10);
        assert.equal(await salesCount(ctx), 0);
    });
    test("manager with a limit of 100% and total below cost is refused", async () => {
        const { ctx, item, manager } = await shop();
        await ctx.api.put("/account/organization", { name: "Shop", discountLimitManager: 100 });
        const res = await manager.api.post("/sales", body(ctx, item._id, { discount: 950 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "BELOW_COST");
    });
    test("total exactly at cost is allowed", async () => {
        const { ctx, item, manager } = await shop();
        await ctx.api.put("/account/organization", { name: "Shop", discountLimitManager: 100 });
        const res = await manager.api.post("/sales", body(ctx, item._id, { discount: 900 }));
        assert.equal(res.status, 201, res.body.message);
    });
    test("cost uses the FIFO lots, not the item's current cost", async () => {
        const { ctx, manager } = await shop();
        const it = await createItem(ctx, { costPrice: 10, sellingPrice: 100 });
        await stockIn(ctx, it._id, 5, 90); // oldest lot costs 90
        await stockIn(ctx, it._id, 5, 10);
        const res = await manager.api.post("/sales", body(ctx, it._id, { qty: 1, price: 100, discount: 0 }));
        assert.equal(res.status, 201); // 100 >= 90
        await ctx.api.put("/account/organization", { name: "Shop", discountLimitManager: 100 });
        const res2 = await manager.api.post("/sales", { ...body(ctx, it._id, { qty: 1, price: 100, discount: 15 }), amountPaid: 85 });
        assert.equal(res2.status, 403); // 85 < 90 (second unit from the 90 lot)
        assert.equal(res2.body.code, "BELOW_COST");
    });
});

describe("organization settings", () => {
    test("owner sets limits; cashier then passes at the new limit; profile shows them", async () => {
        const { ctx, item, cashier } = await shop();
        const put = await ctx.api.put("/account/organization", { name: "Shop", discountLimitCashier: 20, discountLimitManager: 30 });
        assert.equal(put.status, 200, put.body.message);
        assert.equal(put.body.organization.discountLimitCashier, 20);
        assert.equal(put.body.organization.discountLimitManager, 30);
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 200 }));
        assert.equal(res.status, 201, res.body.message);
        const prof = await cashier.api.get("/account/profile");
        assert.equal(prof.body.data.organization.discountLimitCashier, 20);
    });
    test("defaults are shown when never set", async () => {
        const { ctx } = await shop();
        const prof = await ctx.api.get("/account/profile");
        assert.equal(prof.body.data.organization.discountLimitCashier, 5);
        assert.equal(prof.body.data.organization.discountLimitManager, 10);
    });
    test("limit 0 means no discount at all", async () => {
        const { ctx, item, cashier } = await shop();
        await ctx.api.put("/account/organization", { name: "Shop", discountLimitCashier: 0 });
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 1 }));
        assert.equal(res.status, 403);
        assert.equal(res.body.code, "DISCOUNT_LIMIT");
    });
    test("validation: over 100, negative, text", async () => {
        const { ctx } = await shop();
        for (const bad of [101, -1, "abc"]) {
            const r = await ctx.api.put("/account/organization", { name: "Shop", discountLimitCashier: bad });
            assert.equal(r.status, 400);
            assert.ok(r.body.errors.discountLimitCashier);
        }
        const r2 = await ctx.api.put("/account/organization", { name: "Shop", discountLimitManager: 100.5 });
        assert.equal(r2.status, 400);
    });
    test("omitting the fields keeps the saved limits", async () => {
        const { ctx } = await shop();
        await ctx.api.put("/account/organization", { name: "Shop", discountLimitCashier: 12 });
        await ctx.api.put("/account/organization", { name: "Shop 2" });
        const prof = await ctx.api.get("/account/profile");
        assert.equal(prof.body.data.organization.discountLimitCashier, 12);
    });
    test("only the owner may change them", async () => {
        const { manager, cashier } = await shop();
        for (const u of [manager, cashier]) {
            const r = await u.api.put("/account/organization", { name: "Shop", discountLimitCashier: 90 });
            assert.equal(r.status, 403);
        }
    });
});

describe("offline: never refused, flagged for review", () => {
    test("cashier offline over the limit: accepted, reason discount_high", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 300, offline: true }), key());
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.needsReview, true);
        assert.equal(res.body.data.reviewStatus, "pending");
        assert.deepEqual(res.body.data.reviewReasons, ["discount_high"]);
    });
    test("cashier offline within the limit: not flagged", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id, { discount: 50, offline: true }), key());
        assert.equal(res.status, 201);
        assert.ok(!res.body.data.needsReview);
    });
    test("manager offline below cost: accepted, reason below_cost (and discount_high)", async () => {
        const { ctx, item, manager } = await shop();
        const res = await manager.api.post("/sales", body(ctx, item._id, { discount: 950, offline: true }), key());
        assert.equal(res.status, 201, res.body.message);
        assert.deepEqual(res.body.data.reviewReasons, ["discount_high", "below_cost"]);
    });
    test("cashier offline below cost with no discount: reason below_cost only", async () => {
        const { ctx, cashier } = await shop();
        const cheap = await createItem(ctx, { costPrice: 50, sellingPrice: 80 });
        await stockIn(ctx, cheap._id, 10, 100);
        const res = await cashier.api.post("/sales", body(ctx, cheap._id, { price: 80, offline: true }), key());
        assert.equal(res.status, 201);
        assert.deepEqual(res.body.data.reviewReasons, ["below_cost"]);
    });
    test("cashier offline free sale (100%): accepted and flagged", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales",
            { ...body(ctx, item._id, { discount: 1000, offline: true }), amountPaid: 0 }, key());
        assert.equal(res.status, 201, res.body.message);
        assert.ok(res.body.data.reviewReasons.includes("discount_high"));
    });
    test("owner offline: never flagged for discount or cost", async () => {
        const { ctx, item } = await shop();
        const res = await ctx.api.post("/sales", body(ctx, item._id, { discount: 950, offline: true }), key());
        assert.equal(res.status, 201);
        assert.ok(!res.body.data.needsReview);
    });
    test("review reasons combine with short_stock; replay returns the same sale", async () => {
        const { ctx, item, cashier } = await shop();
        const k = key();
        const b = body(ctx, item._id, { qty: 150, discount: 15000, offline: true });
        const res = await cashier.api.post("/sales", b, k);
        assert.equal(res.status, 201, res.body.message);
        assert.deepEqual(res.body.data.reviewReasons, ["short_stock", "discount_high"]);
        const again = await cashier.api.post("/sales", b, k);
        assert.equal(again.status, 200);
        assert.equal(again.body.data._id, res.body.data._id);
    });
    test("flagged sales show in the review list and can be accepted", async () => {
        const { ctx, item, cashier } = await shop();
        const sale = (await cashier.api.post("/sales", body(ctx, item._id, { discount: 300, offline: true }), key())).body.data;
        const list = await ctx.api.get("/sales/review");
        assert.ok(list.body.data.some((s) => s._id === sale._id && s.reviewReasons.includes("discount_high")));
        const rev = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "accepted" });
        assert.equal(rev.status, 200, rev.body.message);
        const bad = await ctx.api.post(`/sales/${sale._id}/review`, { resolution: "stock_corrected" });
        assert.ok([400, 409].includes(bad.status));
    });
});

describe("closed day notice", () => {
    test("a sale after Close the day carries afterDayClose and the day_closed reason", async () => {
        const { ctx, item, cashier } = await shop();
        await mongoose.model("DayClose").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id,
            date: localDateString(new Date()), expectedCash: 0, countedCash: 0, difference: 0,
            closedBy: ctx.admin._id,
        });
        const res = await cashier.api.post("/sales", body(ctx, item._id));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.afterDayClose, true);
        assert.deepEqual(res.body.data.reviewReasons, ["day_closed"]);
        assert.equal(res.body.data.needsReview, true);
    });
    test("an open day has no afterDayClose flag", async () => {
        const { ctx, item, cashier } = await shop();
        const res = await cashier.api.post("/sales", body(ctx, item._id));
        assert.equal(res.body.data.afterDayClose, undefined);
    });
});
