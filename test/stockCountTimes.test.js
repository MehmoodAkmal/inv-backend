// Phase 3: stock counts stay right while the shop is selling (SEC-S5) and when
// offline sales arrive late (PERF-N1). In-memory database only.
//
// Every case has a "real" quantity: what is on the shelf after all events.
// Stock must end there.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser, cashSale } from "./helpers.js";
import { M, id, line } from "./reportFixtures.js";
import { localDateString } from "../src/utils/period.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { movementsSince } from "../src/services/countMovements.js";

before(async () => { await startApp(); });
after(async () => { delete process.env.LEDGER_STRICT; await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `count-times-${Date.now()}-${++keyN}` });
const MIN = 60;             // seconds
const HOUR = 3600;
const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const oid = (x) => new mongoose.Types.ObjectId(id(x));
const must = (res, status = 200) => { assert.equal(res.status, status, res.body.message); return res.body.data; };
const stockQty = async (ctx, itemId, branch = ctx.branch) =>
    (await M("Stock").findOne({ organizationId: ctx.org._id, branchId: branch._id, itemId }).lean())?.quantity ?? 0;
const batchQty = async (ctx, itemId, branch = ctx.branch) =>
    (await M("StockBatch").find({ organizationId: ctx.org._id, branchId: branch._id, itemId }).lean())
        .reduce((s, b) => s + b.remainingQuantity, 0);

/** Start the ledger of a business with no stock yet, and one supplier to owe (assertLedgerInvariants needs a balance). */
async function openBooks(ctx) {
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id,
        openingLines: [
            { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });
    must(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 1000 }), 201);
}
/** A shop with `qty` of one product and the ledger started. */
async function shop(qty = 10, itemData = {}) {
    const ctx = await seedOrg();
    await openBooks(ctx);
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150, ...itemData });
    if (qty) await stockIn(ctx, A._id, qty, 100);
    return { ctx, A };
}
/** A draft count that was started `seconds` ago. Everything that moved until now moved before it. */
async function startCount(ctx, seconds = 2 * HOUR, branch = ctx.branch) {
    await M("StockMovement").collection.updateMany({ organizationId: ctx.org._id }, { $set: { createdAt: new Date(ago(5 * HOUR)) } });
    const count = must(await ctx.api.post("/stock-counts", { branchId: id(branch) }), 201);
    await M("StockCount").collection.updateOne({ _id: oid(count) }, { $set: { createdAt: new Date(ago(seconds)) } });
    return count._id;
}
const put = (ctx, countId, ...lines) => ctx.api.put(`/stock-counts/${countId}/lines`, { lines });
const save = async (ctx, countId, item, qty, last, first = last, extra = {}) => must(await put(ctx, countId, {
    itemId: item._id, countedQuantity: qty,
    ...(last === undefined ? {} : { secondsSinceFirstEdit: first, secondsSinceLastEdit: last }), ...extra,
}));
const submit = async (ctx, countId) => must(await ctx.api.post(`/stock-counts/${countId}/submit`, {}));
const approve = async (ctx, countId) => must(await ctx.api.post(`/stock-counts/${countId}/approve`, {}));
const lineOf = (count, item) => count.lines.find((l) => l.itemId === id(item));
/** Count one product `last` seconds ago, submit and approve. */
async function countNow(ctx, item, qty, last) {
    const c = await startCount(ctx);
    await save(ctx, c, item, qty, last);
    await submit(ctx, c);
    return approve(ctx, c);
}
const offline = async (ctx, item, qty, soldAgo, { branch = ctx.branch, who = ctx, headers = key() } = {}) => must(await who.api.post("/sales", {
    branchId: id(branch), paymentType: "cash", items: [line(item._id, qty, 150)], amountPaid: qty * 150,
    offline: true, ...(soldAgo === null ? {} : { soldAt: ago(soldAgo) }),
}, headers), 201);
const online = async (ctx, item, qty) => must(await ctx.api.post("/sales", cashSale(ctx, item._id, qty)), 201);
const closeMonthOf = async (ctx, secondsAgo) => {
    const monthKey = localDateString(new Date(ago(secondsAgo))).slice(0, 7);
    await M("MonthClose").create({
        organizationId: ctx.org._id, year: +monthKey.slice(0, 4), month: +monthKey.slice(5, 7),
        monthKey, branchId: null, figures: { totals: {} }, closedBy: ctx.admin._id,
    });
};
const review = (who, saleId, body) => who.api.post(`/sales/${saleId}/review`, body);
const queue = async (ctx, status = "pending") => must(await ctx.api.get(`/sales/review?status=${status}`));

/** Run `fn` and return the finds and aggregates it sent, by collection. */
async function queriesOf(fn) {
    const seen = [];
    mongoose.set("debug", (coll, method, ...args) => { if (/^(find|findOne|aggregate|countDocuments)$/.test(method)) seen.push({ coll, method, args }); });
    try { await fn(); } finally { mongoose.set("debug", false); }
    return seen;
}

describe("selling while counting", () => {
    test("count 10, sell 3, submit, approve: 7, and the line says what moved", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        await save(ctx, c, A, 10, 20 * MIN);
        await online(ctx, A, 3);
        const l = lineOf(await submit(ctx, c), A);
        assert.equal(l.expectedQuantity, 10);
        assert.equal(l.difference, 0);
        assert.equal(l.movedAfterCount, -3);
        assert.equal(l.countAgain, false);
        const done = await approve(ctx, c);
        assert.equal(done.changedSinceSubmit, 0);
        assert.equal(await stockQty(ctx, A._id), 7);
        assert.equal(await M("StockAdjustment").countDocuments({ itemId: A._id }), 0);
    });

    test("sold between Submit and Approve, with a real difference: 8 counted, 3 sold: 5", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        await save(ctx, c, A, 8, 20 * MIN);
        await submit(ctx, c);
        await online(ctx, A, 3);
        const done = await approve(ctx, c);
        assert.equal(done.changedSinceSubmit, 0, "still 2 missing, as the owner saw");
        assert.deepEqual([lineOf(done, A).expectedQuantity, lineOf(done, A).appliedChange], [10, -2]);
        assert.equal(await stockQty(ctx, A._id), 5);
    });

    test("more sold after counting than was counted: stock stops at zero", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        await save(ctx, c, A, 2, 20 * MIN);
        await online(ctx, A, 3);
        await submit(ctx, c);
        const l = lineOf(await approve(ctx, c), A);
        assert.deepEqual([l.expectedQuantity, l.difference, l.movedAfterCount, l.appliedChange], [10, -8, -3, -7]);
        assert.match(l.resultNote, /clamped to 7/);
        assert.equal(await stockQty(ctx, A._id), 0);
        await assertLedgerInvariants(ctx.org._id, { branchIds: [ctx.branch._id] });
    });

    test("weighed goods: no float noise", async () => {
        const { ctx, A } = await shop(1.1, { unit: "kg" });
        const c = await startCount(ctx);
        await save(ctx, c, A, 1, 20 * MIN);
        await online(ctx, A, 0.1);
        await online(ctx, A, 0.2);
        const l = lineOf(await submit(ctx, c), A);
        assert.deepEqual([l.expectedQuantity, l.difference, l.movedAfterCount], [1.1, -0.1, -0.3]);
        await approve(ctx, c);
        assert.equal(await stockQty(ctx, A._id), 0.7);
    });
});

describe("an offline sale that arrives late", () => {
    // 10 in the books, 3 sold offline an hour ago. Real: 7 in every case.
    const cases = [
        ["sold before counting", 7, HOUR, 0, 10 * MIN],
        ["sold after counting", 10, 10 * MIN, -3, 30 * MIN],
    ];
    for (const [name, counted, soldAgo, moved, countedAgo] of cases) {
        for (const closed of [false, true]) {
            const label = `${name}${closed ? ", in a closed month" : ""}`;
            test(`${label}, arrives before Submit: 7, no flag`, async () => {
                const { ctx, A } = await shop();
                if (closed) await closeMonthOf(ctx, soldAgo);
                const c = await startCount(ctx);
                await save(ctx, c, A, counted, countedAgo);
                const sale = await offline(ctx, A, 3, soldAgo);
                assert.equal(Boolean(sale.soldAtOriginal), closed);
                const l = lineOf(await submit(ctx, c), A);
                assert.deepEqual([l.expectedQuantity, l.difference, l.movedAfterCount], [counted, 0, moved]);
                const done = await approve(ctx, c);
                assert.equal(done.changedSinceSubmit, 0);
                assert.equal(await stockQty(ctx, A._id), 7);
                assert.equal(sale.needsReview, false);
            });

            test(`${label}, arrives between Submit and Approve: 7, no flag`, async () => {
                const { ctx, A } = await shop();
                if (closed) await closeMonthOf(ctx, soldAgo);
                const c = await startCount(ctx);
                await save(ctx, c, A, counted, countedAgo);
                assert.equal(lineOf(await submit(ctx, c), A).difference, counted - 10);
                const sale = await offline(ctx, A, 3, soldAgo);
                const done = await approve(ctx, c);
                assert.equal(done.changedSinceSubmit, counted === 7 ? 1 : 0);
                assert.deepEqual([lineOf(done, A).difference, lineOf(done, A).movedAfterCount], [0, moved]);
                assert.equal(await stockQty(ctx, A._id), 7);
                assert.equal(sale.needsReview, false);
            });

            test(`${label}, arrives after Approve: ${counted === 7 ? "flagged" : "7, no flag"}`, async () => {
                const { ctx, A } = await shop();
                if (closed) await closeMonthOf(ctx, soldAgo);
                await countNow(ctx, A, counted, countedAgo);
                const sale = await offline(ctx, A, 3, soldAgo);
                if (counted === 10) {
                    assert.equal(sale.needsReview, false);
                    assert.equal(await stockQty(ctx, A._id), 7);
                    return;
                }
                assert.deepEqual(sale.reviewReasons, ["sold_before_count"]);
                assert.equal(await stockQty(ctx, A._id), 4, "taken off twice until the owner decides");
                must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
                assert.equal(await stockQty(ctx, A._id), 7);
            });
        }
    }

    test("an offline sale without a time counts as sold when it arrived: never flagged", async () => {
        const { ctx, A } = await shop();
        await countNow(ctx, A, 10, 10 * MIN);
        assert.equal((await offline(ctx, A, 3, null)).needsReview, false);
        assert.equal(await stockQty(ctx, A._id), 7);
    });

    test("not flagged: not counted, another product, another branch, rejected or still open count, count without times", async () => {
        const { ctx, A } = await shop(20);
        const B = await createItem(ctx, { costPrice: 100 });
        await stockIn(ctx, B._id, 10, 100);
        const b2 = await addBranch(ctx);
        await stockIn(ctx, A._id, 10, 100, b2._id);

        await countNow(ctx, B, 10, 10 * MIN);                       // A is in it, but was not counted
        const other = await startCount(ctx, 2 * HOUR, b2);          // the other branch
        await save(ctx, other, A, 10, 10 * MIN);
        await submit(ctx, other); await approve(ctx, other);
        const rejected = await startCount(ctx);
        await save(ctx, rejected, A, 20, 10 * MIN);
        await submit(ctx, rejected);
        must(await ctx.api.post(`/stock-counts/${rejected}/reject`, {}));
        const old = await countNow(ctx, A, 20, 10 * MIN);           // approved before this release
        await M("StockCount").collection.updateOne({ _id: oid(old) }, { $unset: { "lines.$[].countedAt": "", "lines.$[].firstCountedAt": "" } });
        const open = await startCount(ctx);
        await save(ctx, open, A, 20, 10 * MIN);

        const sale = await offline(ctx, A, 1, HOUR);
        assert.equal(sale.needsReview, false);
        assert.ok(!("countedItems" in sale));
        assert.deepEqual((await offline(ctx, B, 1, HOUR)).reviewReasons, ["sold_before_count"], "the counted one is");
    });
});

describe("every other way stock moves", () => {
    // [name, what happens (returns the change on the shelf), change in the books that moved no goods]
    const events = {
        "stock in": async ({ ctx, A }) => { await stockIn(ctx, A._id, 4, 100); return 4; },
        "stock in from a supplier": async ({ ctx, A }) => {
            const s = must(await ctx.api.post("/suppliers", { name: `S${++keyN}` }), 201);
            must(await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(ctx.branch), quantity: 4, costPrice: 100, supplierId: s._id }), 201);
            return 4;
        },
        "transfer out": async ({ ctx, A, b2 }) => {
            must(await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: A._id, quantity: 2 }] }), 201);
            return -2;
        },
        "transfer in, partly received": async ({ ctx, A, b2 }) => {
            const t = must(await ctx.api.post("/transfers", { fromBranchId: id(b2), toBranchId: id(ctx.branch), items: [{ itemId: A._id, quantity: 5 }] }), 201);
            must(await ctx.api.post(`/transfers/${t._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 4 }] }));
            return 4;
        },
        "transfer sent and cancelled": async ({ ctx, A, b2 }) => {
            const t = must(await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: A._id, quantity: 2 }] }), 201);
            must(await ctx.api.post(`/transfers/${t._id}/cancel`, {}));
            return 0;
        },
        "return back on the shelf": async ({ ctx, A, oldSale }) => {
            must(await ctx.api.post(`/sales/${oldSale._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }] }), 201);
            return 1;
        },
        "damaged return, written off": async ({ ctx, A, oldSale }) => {
            must(await ctx.api.post(`/sales/${oldSale._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }], reason: "Damaged" }), 201);
            return 0;
        },
        "adjustment, damaged": async ({ ctx, A }) => {
            must(await ctx.api.post("/stock/adjustments", { itemId: A._id, branchId: id(ctx.branch), quantityChange: -2, reason: "damaged" }), 201);
            return -2;
        },
        "adjustment, found": async ({ ctx, A }) => {
            must(await ctx.api.post("/stock/adjustments", { itemId: A._id, branchId: id(ctx.branch), quantityChange: 2, reason: "found" }), 201);
            return 2;
        },
    };
    for (const [name, event] of Object.entries(events)) {
        for (const when of ["before counting", "before Submit", "before Approve"]) {
            test(`${name}, ${when}`, async () => {
                const { ctx, A } = await shop(13);
                const b2 = await addBranch(ctx);
                await stockIn(ctx, A._id, 10, 100, b2._id);
                const oldSale = await online(ctx, A, 3); // 10 left
                const s = { ctx, A, b2, oldSale };
                const c = await startCount(ctx);
                let shelf = 10;
                if (when === "before counting") {
                    shelf += await event(s);
                    await save(ctx, c, A, shelf, 0);
                } else {
                    await save(ctx, c, A, 10, 10 * MIN);
                }
                if (when === "before Submit") shelf += await event(s);
                await submit(ctx, c);
                if (when === "before Approve") shelf += await event(s);
                const done = await approve(ctx, c);
                assert.equal(lineOf(done, A).difference, 0, "nothing was missing");
                assert.equal(done.changedSinceSubmit, 0);
                assert.equal(await stockQty(ctx, A._id), shelf);
                assert.equal(await batchQty(ctx, A._id), shelf);
                await assertLedgerInvariants(ctx.org._id, { branchIds: [ctx.branch._id, b2._id] });
            });
        }
    }

    test("a hand-made count_correction after counting corrects the books only: not applied twice", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        await save(ctx, c, A, 8, 10 * MIN);
        must(await ctx.api.post("/stock/adjustments", { itemId: A._id, branchId: id(ctx.branch), quantityChange: -2, reason: "count_correction" }), 201);
        assert.deepEqual([lineOf(await submit(ctx, c), A).difference, lineOf(await approve(ctx, c), A).movedAfterCount], [0, 0]);
        assert.equal(await stockQty(ctx, A._id), 8);
    });
});

describe("two overlapping counts", () => {
    test("both counted before either is approved, with a sale after: applied once, in both orders", async () => {
        for (const order of [[0, 1], [1, 0]]) {
            const { ctx, A } = await shop();
            const counts = [await startCount(ctx), await startCount(ctx)];
            await save(ctx, counts[0], A, 8, 20 * MIN);
            await save(ctx, counts[1], A, 8, 10 * MIN);
            await online(ctx, A, 1);
            for (const c of counts) assert.equal(lineOf(await submit(ctx, c), A).difference, -2);
            const first = await approve(ctx, counts[order[0]]);
            const second = await approve(ctx, counts[order[1]]);
            assert.equal(first.changedSinceSubmit, 0);
            assert.equal(second.changedSinceSubmit, 1);
            assert.equal(lineOf(second, A).difference, 0);
            assert.equal(await stockQty(ctx, A._id), 7);
        }
    });

    test("a sale between the two countings: each count sees its own side of it", async () => {
        const { ctx, A } = await shop();
        const [c1, c2] = [await startCount(ctx), await startCount(ctx)];
        await save(ctx, c1, A, 8, 40 * MIN);
        await offline(ctx, A, 3, 30 * MIN);
        await save(ctx, c2, A, 5, 20 * MIN);
        assert.equal(lineOf(await submit(ctx, c1), A).movedAfterCount, -3);
        assert.equal(lineOf(await submit(ctx, c2), A).movedAfterCount, 0);
        await approve(ctx, c2);
        assert.equal(await stockQty(ctx, A._id), 5);
        await approve(ctx, c1);
        assert.equal(await stockQty(ctx, A._id), 5);
    });

    test("two approvals at the same moment", async () => {
        const { ctx, A } = await shop();
        const [c1, c2] = [await startCount(ctx), await startCount(ctx)];
        for (const c of [c1, c2]) { await save(ctx, c, A, 8, 10 * MIN); await submit(ctx, c); }
        await Promise.all([approve(ctx, c1), approve(ctx, c2)]);
        assert.equal(await stockQty(ctx, A._id), 8);
        assert.equal(await M("StockAdjustment").countDocuments({ itemId: A._id }), 1);
    });
});

describe("the times of a line", () => {
    const secondsAgo = (iso) => Math.round((Date.now() - Date.parse(iso)) / 1000);
    const near = (iso, s) => assert.ok(Math.abs(secondsAgo(iso) - s) <= 3, `${secondsAgo(iso)} is not about ${s}`);

    test("old app without times: counted at Submit, today's result", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        const saved = lineOf(await save(ctx, c, A, 10), A);
        assert.deepEqual([saved.countedAt, saved.firstCountedAt, saved.countAgain, saved.movedAfterCount], [null, null, false, 0]);
        await online(ctx, A, 3); // the old problem of an old app: it did not say when it counted
        const sub = await submit(ctx, c);
        const l = lineOf(sub, A);
        assert.equal(l.countedAt, sub.submittedAt);
        assert.equal(l.firstCountedAt, sub.submittedAt);
        assert.deepEqual([l.expectedQuantity, l.difference], [7, 3]);
        await online(ctx, A, 2); // but the wait for Approve is safe
        assert.equal(lineOf(await approve(ctx, c), A).difference, 3);
        assert.equal(await stockQty(ctx, A._id), 8);
    });

    test("a count submitted before this release: taken as counted at Submit", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        await save(ctx, c, A, 8);
        const sub = await submit(ctx, c);
        await M("StockCount").collection.updateOne({ _id: oid(c) },
            { $unset: { "lines.$[].countedAt": "", "lines.$[].firstCountedAt": "", "lines.$[].movedAfterCount": "", "lines.$[].countAgain": "" } });
        const seen = lineOf(must(await ctx.api.get(`/stock-counts/${c}`)), A);
        assert.deepEqual([seen.countedAt, seen.firstCountedAt, seen.movedAfterCount, seen.countAgain], [null, null, 0, false]);
        await online(ctx, A, 3);
        const l = lineOf(await approve(ctx, c), A);
        assert.deepEqual([l.countedAt, l.movedAfterCount], [sub.submittedAt, -3]);
        assert.equal(await stockQty(ctx, A._id), 5);
    });

    test("clamped, kept, replaced, recounted and cleared", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx, HOUR);
        const at = async (...args) => { const l = lineOf(await save(ctx, c, A, ...args), A); return [l.firstCountedAt, l.countedAt]; };
        let [first, last] = await at(5, 100, 999999999);
        near(first, HOUR); near(last, 100);
        [first, last] = await at(6, 10, 20);
        near(first, HOUR); near(last, 10);
        [first, last] = await at(7, 5, 20, { recount: true });
        near(first, 20); near(last, 5);
        [first, last] = await at(8, 5, 200);
        near(first, 200);
        assert.deepEqual(await at(null, 1, 2), [null, null]);
        [first, last] = await at(9, 1, 2);
        near(first, 2);
        assert.deepEqual(await at(9), [null, null], "without times: counted at Submit");
    });

    test("bad times are refused with the field named", async () => {
        const { ctx, A } = await shop();
        const c = await startCount(ctx);
        const base = { itemId: A._id, countedQuantity: 5 };
        const bad = [
            { secondsSinceFirstEdit: 5 }, { secondsSinceLastEdit: 5 }, { recount: true },
            { secondsSinceFirstEdit: 5, secondsSinceLastEdit: 6 }, { secondsSinceFirstEdit: 5.5, secondsSinceLastEdit: 1 },
            { secondsSinceFirstEdit: 5, secondsSinceLastEdit: -1 }, { secondsSinceFirstEdit: null, secondsSinceLastEdit: null },
        ];
        for (const extra of bad) {
            const res = await put(ctx, c, { ...base, ...extra });
            assert.equal(res.status, 400, JSON.stringify(extra));
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(Object.keys(res.body.errors).every((k) => k.startsWith("lines.0")));
        }
    });

    test("countAgain: moved between the edits, or an offline sale within 5 minutes; it never blocks", async () => {
        const { ctx, A } = await shop(20);
        const run = async (first, last, act) => {
            const c = await startCount(ctx);
            await save(ctx, c, A, 5, last, first);
            await act();
            const l = lineOf(await submit(ctx, c), A);
            must(await ctx.api.post(`/stock-counts/${c}/reject`, {}));
            return l.countAgain;
        };
        assert.equal(await run(20 * MIN, 0 * MIN, () => offline(ctx, A, 1, 10 * MIN)), true, "between first and last edit");
        assert.equal(await run(20 * MIN, 20 * MIN, () => offline(ctx, A, 1, 16 * MIN)), true, "4 minutes after");
        assert.equal(await run(20 * MIN, 20 * MIN, () => offline(ctx, A, 1, 24 * MIN)), true, "4 minutes before");
        assert.equal(await run(20 * MIN, 20 * MIN, () => offline(ctx, A, 1, 30 * MIN)), false, "10 minutes before");
        assert.equal(await run(20 * MIN, 20 * MIN, () => offline(ctx, A, 1, 10 * MIN)), false, "10 minutes after");
        assert.equal(await run(2 * MIN, 2 * MIN, () => online(ctx, A, 1)), false, "online: the server's own clock");
        assert.equal(await run(20 * MIN, 20 * MIN, async () => {}), false);
    });
});

describe("put the stock back", () => {
    /** 10 in stock (1 at 80, 9 at 100), 7 counted, then a sale of 3 from before the count arrives. */
    async function flagged({ sold = 3, counted = 7 } = {}) {
        const ctx = await seedOrg();
        await openBooks(ctx);
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 1, 80);
        await stockIn(ctx, A._id, 9, 100);
        const approved = await countNow(ctx, A, counted, 10 * MIN);
        const sale = await offline(ctx, A, sold, HOUR);
        return { ctx, A, sale, approved };
    }
    const net = async (ctx, name) => (await assertLedgerInvariants(ctx.org._id, { branchIds: [ctx.branch._id] })).net(name, ctx.branch._id) / 100;

    test("stock, its value and the profit are right; only once; the exact shape", async () => {
        const { ctx, A, sale, approved } = await flagged();
        const before = { cogs: await net(ctx, "cogs"), sd: await net(ctx, "stock_differences") };
        assert.deepEqual(before, { cogs: 300, sd: 280 }, "the loss is in the books twice");
        const [row] = await queue(ctx);
        assert.deepEqual(row.reviewReasons, ["sold_before_count"]);
        assert.deepEqual(row.countedItems, [{ itemId: A._id, itemName: A.name, quantity: 3, countedAt: lineOf(approved, A).countedAt }]);

        const results = await Promise.all([1, 2].map(() => review(ctx, sale._id, { resolution: "stock_put_back", note: "Asif sold them" })));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
        const third = await review(ctx, sale._id, { resolution: "stock_put_back" });
        assert.equal(third.status, 409);
        assert.match(third.body.message, /already reviewed \(stock_put_back\)/);
        const data = results.find((r) => r.status === 200).body.data;
        assert.equal(data.reviewStatus, "stock_put_back");
        assert.equal(data.reviewNote, "Asif sold them");
        assert.equal(data.reviewedBy, id(ctx.admin));
        assert.equal(data.reviewReasons[0], "sold_before_count");

        assert.equal(await stockQty(ctx, A._id), 7);
        assert.equal(await batchQty(ctx, A._id), 7);
        assert.equal(await net(ctx, "inventory"), 700);
        assert.equal(await net(ctx, "cogs"), 300);
        assert.equal(await net(ctx, "stock_differences"), -20, "980 bought - 700 left = 280 used, once");
        const adjs = await M("StockAdjustment").find({ itemId: A._id, quantityChange: 3 }).lean();
        assert.equal(adjs.length, 1);
        assert.deepEqual([adjs[0].reason, adjs[0].status, adjs[0].costValue, adjs[0].stockCountId], ["count_correction", "applied", 300, null]);

        assert.equal((await queue(ctx)).length, 0);
        const [done] = await queue(ctx, "reviewed");
        assert.equal(done.reviewStatus, "stock_put_back");
        assert.deepEqual(done.countedItems, row.countedItems, "still sent after the review");
        const repost = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(repost.missing.length + repost.drift.length, 0, "the repair tool finds the same entries");
    });

    test("goods from lots with different costs go back at those costs, in that order", async () => {
        const ctx = await seedOrg();
        await openBooks(ctx);
        const A = await createItem(ctx, { costPrice: 120, sellingPrice: 150 });
        await stockIn(ctx, A._id, 1, 80);
        await stockIn(ctx, A._id, 9, 100);
        await countNow(ctx, A, 10, 10 * MIN);
        const sale = await offline(ctx, A, 3, HOUR); // 1 at 80, 2 at 100
        must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
        const adj = await M("StockAdjustment").findOne({ itemId: A._id }).lean();
        assert.deepEqual(adj.batchAllocations.map((b) => [b.quantity, b.costPrice]), [[1, 80], [2, 100]]);
        assert.equal(adj.costValue, 280);
        assert.equal(await net(ctx, "inventory"), 980);
        assert.equal((await M("StockMovement").findOne({ refId: adj._id }).lean()).quantity, 3);
    });

    test("short quantity: only what was really taken goes back; nothing taken: an empty list, nothing to put back", async () => {
        const { ctx, A, sale } = await flagged({ sold: 5, counted: 3 });
        assert.deepEqual(sale.reviewReasons, ["short_stock", "sold_before_count"]);
        assert.equal((await queue(ctx))[0].countedItems[0].quantity, 3);
        const none = await offline(ctx, A, 2, HOUR); // nothing left at all
        assert.deepEqual((await queue(ctx)).find((s) => s._id === none._id).countedItems, []);
        const refused = await review(ctx, none._id, { resolution: "stock_put_back" });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.code, "BUSINESS_RULE");
        assert.equal((await M("Sale").findById(none._id).lean()).reviewStatus, "pending");

        must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
        assert.equal(await stockQty(ctx, A._id), 3);
        must(await review(ctx, none._id, { resolution: "accepted", leaveStock: true }));
        assert.equal(await stockQty(ctx, A._id), 3);
        await assertLedgerInvariants(ctx.org._id);
    });

    test("two lines of one product, and a product that was not counted: one put-back, the other stays", async () => {
        const { ctx, A } = await shop();
        const B = await createItem(ctx, { costPrice: 50 });
        await stockIn(ctx, B._id, 5, 50);
        await countNow(ctx, A, 7, 10 * MIN);
        const sale = must(await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "cash", offline: true, soldAt: ago(HOUR), amountPaid: 620,
            items: [line(A._id, 1, 150), line(B._id, 1, 150), line(A._id, 2, 160)],
        }, key()), 201);
        assert.deepEqual((await queue(ctx))[0].countedItems.map((i) => [i.itemId, i.quantity]), [[A._id, 3]]);
        must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
        assert.deepEqual([await stockQty(ctx, A._id), await stockQty(ctx, B._id)], [7, 4]);
        assert.equal(await M("StockAdjustment").countDocuments({ organizationId: ctx.org._id, quantityChange: { $gt: 0 } }), 1);
    });

    test("a return before or after the put-back: the goods come back once each", async () => {
        for (const returnFirst of [true, false]) {
            const { ctx, A, sale } = await flagged();
            const giveBack = async () => must(await ctx.api.post(`/sales/${sale._id}/returns`, { items: [{ itemId: A._id, quantity: 1 }] }), 201);
            if (returnFirst) await giveBack();
            must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
            if (!returnFirst) await giveBack();
            assert.equal(await stockQty(ctx, A._id), 8, "7 on the shelf + 1 returned");
            assert.equal(await net(ctx, "inventory"), 800);
            assert.equal(await net(ctx, "cogs"), 200);
        }
    });

    test("during another open count: not applied twice, whether that count was submitted or not", async () => {
        for (const submitFirst of [true, false]) {
            const { ctx, A, sale } = await flagged();
            const c = await startCount(ctx);
            await save(ctx, c, A, 7, 5 * MIN);
            if (submitFirst) assert.equal(lineOf(await submit(ctx, c), A).difference, 3);
            must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
            if (!submitFirst) await submit(ctx, c);
            const done = await approve(ctx, c);
            assert.equal(done.changedSinceSubmit, submitFirst ? 1 : 0);
            assert.equal(await stockQty(ctx, A._id), 7);
            await assertLedgerInvariants(ctx.org._id);
        }
    });

    test("counted again and approved after the sale arrived: that count already set it right, nothing to put back", async () => {
        const { ctx, A, sale } = await flagged();
        await countNow(ctx, A, 7, 5 * MIN); // 4 -> 7
        assert.equal(await stockQty(ctx, A._id), 7);
        assert.deepEqual((await queue(ctx))[0].countedItems, []);
        assert.equal((await review(ctx, sale._id, { resolution: "stock_put_back" })).status, 400);
        assert.equal(await stockQty(ctx, A._id), 7, "not 10");
        must(await review(ctx, sale._id, { resolution: "accepted", leaveStock: true }));
        assert.equal((await queue(ctx, "reviewed"))[0].countedItems.length, 1);
    });

    test("put-back and approval of another count at the same moment", async () => {
        const { ctx, A, sale } = await flagged();
        const c = await startCount(ctx);
        await save(ctx, c, A, 7, 5 * MIN);
        await submit(ctx, c);
        const [putBack] = await Promise.all([review(ctx, sale._id, { resolution: "stock_put_back" }), approve(ctx, c)]);
        assert.ok([200, 400].includes(putBack.status), putBack.body.message);
        assert.equal(await stockQty(ctx, A._id), 7);
    });

    test("a branch closed since: the stock still goes back", async () => {
        const { ctx, A, sale } = await flagged();
        await M("Branch").updateOne({ _id: ctx.branch._id }, { $set: { isActive: false } });
        must(await review(ctx, sale._id, { resolution: "stock_put_back" }));
        assert.equal(await stockQty(ctx, A._id), 7);
    });
});

describe("who decides, and how", () => {
    async function flaggedByStaff(extra = 0) {
        const { ctx, A } = await shop();
        await countNow(ctx, A, 7, 10 * MIN);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        return { ctx, A, cashier, manager, sale: await offline(ctx, A, 3 + extra, HOUR, { who: cashier }) };
    }

    test("an old app's accept is refused and the sale stays pending; leaveStock leaves stock alone", async () => {
        const { ctx, A, sale } = await flaggedByStaff();
        for (const body of [{ resolution: "accepted" }, { resolution: "accepted", leaveStock: false, note: "ok" }]) {
            const res = await review(ctx, sale._id, body);
            assert.equal(res.status, 409);
            assert.equal(res.body.code, "APP_UPDATE_NEEDED");
            assert.equal(res.body.message, "Please update the app to decide this sale");
        }
        assert.equal((await M("Sale").findById(sale._id).lean()).reviewStatus, "pending");
        const data = must(await review(ctx, sale._id, { resolution: "accepted", leaveStock: true, note: "count was wrong" }));
        assert.equal(data.reviewStatus, "accepted");
        assert.equal(await stockQty(ctx, A._id), 4);
        assert.equal((await queue(ctx, "reviewed"))[0].countedItems[0].quantity, 3);
        assert.equal((await review(ctx, sale._id, { resolution: "stock_put_back" })).status, 409);
    });

    test("stock_corrected: only with short_stock, and then with leaveStock", async () => {
        const plain = await flaggedByStaff();
        assert.equal((await review(plain.ctx, plain.sale._id, { resolution: "stock_corrected", leaveStock: true })).status, 400);
        const short = await flaggedByStaff(6);
        assert.deepEqual((await queue(short.ctx))[0].reviewReasons, ["short_stock", "sold_before_count"]);
        assert.equal((await review(short.ctx, short.sale._id, { resolution: "stock_corrected" })).body.code, "APP_UPDATE_NEEDED");
        must(await review(short.ctx, short.sale._id, { resolution: "stock_corrected", leaveStock: true }));
    });

    test("only the owner; a manager gets 403 for every choice", async () => {
        const { ctx, A, manager, sale } = await flaggedByStaff();
        for (const body of [{ resolution: "stock_put_back" }, { resolution: "accepted" }, { resolution: "accepted", leaveStock: true }, { resolution: "stock_corrected", leaveStock: true }]) {
            const res = await review(manager, sale._id, body);
            assert.equal(res.status, 403);
            assert.equal(res.body.code, "REVIEW_OWNER_ONLY");
        }
        assert.equal((await manager.api.get("/sales/review")).body.data[0].countedItems.length, 1, "the manager of the branch sees it");
        assert.equal(await stockQty(ctx, A._id), 4);
    });

    test("stock_put_back is refused for any other sale, and with leaveStock", async () => {
        const { ctx, A } = await shop();
        const late = await offline(ctx, A, 1, 8 * 24 * HOUR);
        assert.deepEqual(late.reviewReasons, ["late_sync"]);
        assert.ok(!("countedItems" in (await queue(ctx))[0]));
        const res = await review(ctx, late._id, { resolution: "stock_put_back" });
        assert.equal(res.status, 400);
        assert.equal(res.body.errors.resolution, res.body.message);
        assert.equal((await review(ctx, late._id, { resolution: "stock_put_back", leaveStock: true })).status, 400);
        must(await review(ctx, late._id, { resolution: "accepted" }));
        const { ctx: other } = await shop();
        assert.equal((await review(other, late._id, { resolution: "stock_put_back" })).status, 404);
    });

    test("sold in another branch: the seller does not learn about that branch's count", async () => {
        const { ctx, A } = await shop();
        const b2 = await addBranch(ctx);
        const cashier = await staffUser(ctx, "cashier", b2._id);
        await countNow(ctx, A, 7, 10 * MIN);
        const res = await offline(ctx, A, 3, HOUR, { who: cashier });
        assert.deepEqual(res.reviewReasons, ["other_branch"]);
        assert.ok(!("countedItems" in res));
        assert.deepEqual((await M("Sale").findById(res._id).lean()).reviewReasons, ["other_branch", "sold_before_count"]);
    });

    test("a repeat of the sale is not taken or flagged twice", async () => {
        const { ctx, A } = await shop();
        await countNow(ctx, A, 7, 10 * MIN);
        const headers = key();
        const sale = await offline(ctx, A, 3, HOUR, { headers });
        const again = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "cash", items: [line(A._id, 3, 150)], amountPaid: 450, offline: true, soldAt: ago(HOUR),
        }, headers);
        assert.equal(again.status, 200);
        assert.equal(again.body.data._id, sale._id);
        assert.equal(await stockQty(ctx, A._id), 4);
    });
});

describe("how much the server reads", () => {
    test("Submit and Approve: one movements query for the whole count, on the existing index", async () => {
        const ctx = await seedOrg();
        const items = [];
        for (let i = 0; i < 12; i += 1) {
            const it = await createItem(ctx, { costPrice: 100 });
            await stockIn(ctx, it._id, 10, 100);
            items.push(it);
        }
        // Old history that must not be read.
        const template = await M("StockMovement").findOne({ organizationId: ctx.org._id }).lean();
        await M("StockMovement").collection.insertMany(Array.from({ length: 3000 }, (_, i) => ({
            ...template, _id: new mongoose.Types.ObjectId(), itemId: oid(items[i % 12]), createdAt: new Date(ago(10 * 24 * HOUR + i)),
        })));
        const c = await startCount(ctx);
        must(await put(ctx, c, ...items.map((it) => ({ itemId: it._id, countedQuantity: 9, secondsSinceFirstEdit: 10 * MIN, secondsSinceLastEdit: 10 * MIN }))));
        await online(ctx, items[0], 1);
        await offline(ctx, items[1], 1, 2 * MIN);

        const count = await M("StockCount").findById(c).lean();
        for (const step of [submit, approve]) {
            const seen = (await queriesOf(() => step(ctx, c))).filter((q) => q.method !== "findOne");
            const times = (coll) => seen.filter((q) => q.coll === coll).length;
            assert.deepEqual([times("stockmovements"), times("stocks"), times("sales")], [1, 1, 1], step.name);
            const filter = seen.find((q) => q.coll === "stockmovements").args[0];
            assert.deepEqual(Object.keys(filter).sort(), Object.keys(movementsSince(filter)).sort());
        }

        const plan = await M("StockMovement").find(movementsSince({
            organizationId: ctx.org._id, branchId: ctx.branch._id, itemIds: count.lines.map((l) => l.itemId),
            since: new Date(ago(15 * MIN)),
        })).lean().explain("executionStats");
        const text = JSON.stringify(plan.queryPlanner.winningPlan);
        assert.match(text, /IXSCAN/);
        assert.match(text, /organizationId_1_branchId_1_itemId_1_createdAt_-1/);
        assert.ok(!text.includes("COLLSCAN"));
        const { totalKeysExamined: keys, totalDocsExamined: docs, nReturned } = plan.executionStats;
        console.log(`movements query: ${keys} keys, ${docs} documents, ${nReturned} returned, 3,000 old movements in the branch`);
        assert.equal(docs, nReturned);
        assert.ok(keys <= nReturned + 2 * items.length + 2, `${keys} keys`);
    });

    test("an online sale never looks at counts; an offline one at most once", async () => {
        const { ctx, A } = await shop(20);
        await countNow(ctx, A, 20, 10 * MIN);
        const reads = async (fn) => (await queriesOf(fn)).filter((q) => q.coll === "stockcounts").length;
        assert.equal(await reads(() => online(ctx, A, 1)), 0);
        assert.equal(await reads(() => offline(ctx, A, 1, null)), 0);
        assert.equal(await reads(() => offline(ctx, A, 1, MIN)), 1);
        assert.equal(await reads(() => offline(ctx, A, 1, HOUR)), 1);
        assert.equal(await reads(() => queue(ctx)), 1, "the whole review page");
    });
});
