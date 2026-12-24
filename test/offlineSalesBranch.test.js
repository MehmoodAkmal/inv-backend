// Phase 2: an offline sale is never lost or misplaced (SEC-S6), and nobody
// approves their own sale (SEC-S8). In-memory database only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, customer, line } from "./reportFixtures.js";
import { localDateString } from "../src/utils/period.js";
import { startLedger } from "../src/services/ledger/startLedger.js";

before(async () => { await startApp(); process.env.LEDGER_STRICT = "1"; });
after(async () => { delete process.env.LEDGER_STRICT; await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `offline-branch-${Date.now()}-${++keyN}` });
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const NOWHERE = "ffffffffffffffffffffffff";

const body = (branchId, itemId, qty = 1, extra = {}) => ({
    ...(branchId ? { branchId: id(branchId) } : {}),
    paymentType: "cash", items: [line(itemId, qty, 150)], amountPaid: qty * 150, offline: true, ...extra,
});
const stockQty = async (ctx, branch, itemId) =>
    (await M("Stock").findOne({ organizationId: ctx.org._id, branchId: branch._id, itemId }).lean())?.quantity ?? 0;
const saved = (res) => M("Sale").findById(res.body.data._id).lean();
const send = async (who, b, headers = key()) => {
    const res = await who.api.post("/sales", b, headers);
    assert.equal(res.status, 201, res.body.message);
    return res;
};

/** Two branches with stock, a cashier and a manager of the first one. */
async function shop() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, A._id, 10, 100);
    await stockIn(ctx, A._id, 7, 100, b2._id);
    return {
        ctx, b1: ctx.branch, b2, A,
        cashier: await staffUser(ctx, "cashier", ctx.branch._id),
        manager: await staffUser(ctx, "manager", ctx.branch._id),
    };
}

describe("how late an offline sale may arrive", () => {
    test("6 days: no flag; 8 and 29 days: saved at the time of sale, late_sync; 31 days: refused", async () => {
        const { ctx, b1, A } = await shop();
        for (const [days, reasons] of [[6, undefined], [8, ["late_sync"]], [29, ["late_sync"]]]) {
            const soldAt = ago(days * DAY);
            const sale = (await send(ctx, body(b1, A._id, 1, { soldAt }))).body.data;
            assert.deepEqual(sale.reviewReasons, reasons, `${days} days`);
            assert.equal(sale.needsReview, Boolean(reasons));
            assert.equal(sale.createdAt, soldAt);
            const moves = await M("StockMovement").find({ refId: sale._id }).lean();
            assert.equal(moves[0].createdAt.toISOString(), soldAt);
        }
        const old = await ctx.api.post("/sales", body(b1, A._id, 1, { soldAt: ago(31 * DAY) }), key());
        assert.equal(old.status, 400);
        assert.equal(old.body.code, "OFFLINE_SALE_TOO_OLD");
        assert.match(old.body.message, /more than 30 days old/);
        assert.equal(await stockQty(ctx, b1, A._id), 7, "the refused sale took no stock");
    });

    test("a sale saved in time is still returned when it is sent again after 30 days", async () => {
        const { ctx, b1, A } = await shop();
        const headers = key();
        const first = await send(ctx, body(b1, A._id, 1, { soldAt: ago(DAY) }), headers);
        const again = await ctx.api.post("/sales", body(b1, A._id, 1, { soldAt: ago(40 * DAY) }), headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data._id, first.body.data._id);
    });

    test("29 days old in a closed month: recorded at sync time, real time kept, late_sync", async () => {
        const { ctx, b1, A } = await shop();
        const soldAt = ago(29 * DAY);
        const monthKey = localDateString(new Date(soldAt)).slice(0, 7);
        await M("MonthClose").create({
            organizationId: ctx.org._id, year: +monthKey.slice(0, 4), month: +monthKey.slice(5, 7),
            monthKey, branchId: null, figures: { totals: {} }, closedBy: ctx.admin._id,
        });
        const t0 = Date.now();
        const sale = (await send(ctx, body(b1, A._id, 1, { soldAt }))).body.data;
        assert.ok(Date.parse(sale.createdAt) >= t0 - 1000);
        assert.equal(sale.soldAtOriginal, soldAt);
        assert.match(sale.offlineNote, new RegExp(`closed month ${monthKey}`));
        assert.deepEqual(sale.reviewReasons, ["late_sync"]);
    });

    test("29 days old on an approved day: kept on that day, day_closed and late_sync; the close is not changed", async () => {
        const { ctx, b1, A } = await shop();
        const soldAt = ago(29 * DAY);
        const close = await M("DayClose").create({
            organizationId: ctx.org._id, branchId: b1._id, date: localDateString(new Date(soldAt)),
            expectedCash: 500, countedCash: 500, difference: 0, closedBy: ctx.admin._id, status: "approved",
        });
        const sale = (await send(ctx, body(b1, A._id, 1, { soldAt }))).body.data;
        assert.equal(sale.createdAt, soldAt);
        assert.equal(sale.afterDayClose, true);
        assert.deepEqual(sale.reviewReasons, ["day_closed", "late_sync"]);
        const after = await M("DayClose").findById(close._id).lean();
        assert.equal(after.expectedCash, 500);
        assert.equal(after.status, "approved");
    });

    test("FIFO and the books: oldest lot first; the entry is dated when it was sold, never before the ledger started", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 1, 80);
        await stockIn(ctx, A._id, 5, 100);
        const startedAt = new Date(Date.now() - 20 * DAY);
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: startedAt });

        const inside = (await send(ctx, body(ctx.branch, A._id, 2, { soldAt: ago(10 * DAY) }))).body.data;
        assert.deepEqual(inside.items[0].batchAllocations.map((b) => [b.quantity, b.costPrice]), [[1, 80], [1, 100]]);
        const early = (await send(ctx, body(ctx.branch, A._id, 1, { soldAt: ago(29 * DAY) }))).body.data;

        const entryOf = (s) => M("JournalEntry").findOne({ sourceType: "sale", sourceId: s._id }).lean();
        assert.equal((await entryOf(inside)).date.toISOString(), inside.createdAt);
        assert.equal((await entryOf(early)).date.toISOString(), startedAt.toISOString());
    });
});

describe("an offline sale stays with the branch that sold it", () => {
    test("staff now in another branch: saved where it was sold, flagged, that branch's stock and day are used", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        const soldAt = ago(2 * DAY);
        await M("DayClose").create({
            organizationId: ctx.org._id, branchId: b2._id, date: localDateString(new Date(soldAt)),
            expectedCash: 0, countedCash: 0, difference: 0, closedBy: ctx.admin._id, status: "approved",
        });
        const res = await send(cashier, body(b2, A._id, 2, { soldAt }));
        const sale = await saved(res);
        assert.equal(String(sale.branchId), id(b2));
        assert.deepEqual(sale.reviewReasons, ["day_closed", "other_branch"]);
        assert.equal(sale.reviewStatus, "pending");
        assert.equal(sale.afterDayClose, true);
        assert.equal(await stockQty(ctx, b2, A._id), 5);
        assert.equal(await stockQty(ctx, b1, A._id), 10, "own branch untouched");
        const move = await M("StockMovement").findOne({ refId: sale._id }).lean();
        assert.equal(String(move.branchId), id(b2));
    });

    test("own branch, or no branch sent: no other_branch flag; the owner is never flagged", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        for (const [who, branch, where] of [[cashier, b1, b1], [cashier, null, b1], [ctx, b2, b2]]) {
            const sale = await saved(await send(who, body(branch, A._id)));
            assert.equal(String(sale.branchId), id(where));
            assert.equal(sale.reviewReasons, undefined);
        }
    });

    test("another shop's branch and a made-up one: same answer, saved in the own branch and flagged", async () => {
        const { ctx, b1, A, cashier } = await shop();
        const other = await seedOrg();
        const seen = [];
        for (const branch of [other.branch, NOWHERE]) {
            const res = await send(cashier, body(branch, A._id));
            const sale = await saved(res);
            assert.equal(String(sale.branchId), id(b1));
            assert.deepEqual(sale.reviewReasons, ["other_branch"]);
            seen.push({ message: res.body.message, note: res.body.data.offlineNote, keys: Object.keys(res.body.data).sort() });
        }
        assert.deepEqual(seen[0], seen[1]);
        assert.equal(await M("Sale").countDocuments({ branchId: other.branch._id }), 0);
        assert.equal(await stockQty(ctx, b1, A._id), 8);

        // The owner has no own branch to fall back on: refused, again the same way.
        const [a, b] = [
            await ctx.api.post("/sales", body(other.branch, A._id), key()),
            await ctx.api.post("/sales", body(NOWHERE, A._id), key()),
        ];
        assert.equal(a.status, 400);
        assert.deepEqual(a.body, b.body);
    });

    test("a branch closed since: accepted and flagged branch_closed, online still refused", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        await M("Branch").updateOne({ _id: b2._id }, { $set: { isActive: false } });

        const owner = await saved(await send(ctx, body(b2, A._id)));
        assert.equal(String(owner.branchId), id(b2));
        assert.deepEqual(owner.reviewReasons, ["branch_closed"]);
        const staff = await saved(await send(cashier, body(b2, A._id, 9)));
        assert.deepEqual(staff.reviewReasons, ["short_stock", "other_branch", "branch_closed"]);

        // The person's own branch is the closed one.
        await M("Branch").updateOne({ _id: b1._id }, { $set: { isActive: false } });
        const own = await saved(await send(cashier, body(b1, A._id)));
        assert.deepEqual(own.reviewReasons, ["branch_closed"]);

        const online = await ctx.api.post("/sales", body(b2, A._id, 1, { offline: false }), key());
        assert.equal(online.status, 400);
        assert.equal(online.body.message, "Branch not found or inactive");
    });

    test("staff without a branch: the sale is kept where it was sold; without one it is refused", async () => {
        const { ctx, b2, A } = await shop();
        const nobody = await staffUser(ctx, "cashier", null);
        const sale = await saved(await send(nobody, body(b2, A._id)));
        assert.equal(String(sale.branchId), id(b2));
        assert.deepEqual(sale.reviewReasons, ["other_branch"]);
        for (const b of [body(null, A._id), body(NOWHERE, A._id), body(b2, A._id, 1, { offline: false })]) {
            const res = await nobody.api.post("/sales", b, key());
            assert.equal(res.status, 400);
            assert.equal(res.body.message, "No branch assigned to your account");
        }
    });

    test("an online sale with another branchId is still locked to the own branch, no flag", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        const res = await send(cashier, body(b2, A._id, 1, { offline: false }));
        const sale = await saved(res);
        assert.equal(String(sale.branchId), id(b1));
        assert.equal(sale.needsReview, false);
        assert.equal(await stockQty(ctx, b2, A._id), 7);
    });

    test("credit sale to a customer of either branch: saved, balance right, books balanced", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        for (const home of [b1, b2]) {
            const c = await customer(ctx, home._id, `Buyer of ${home.name}`);
            const res = await send(cashier, body(b2, A._id, 2, { paymentType: "credit", customerId: id(c), amountPaid: 100 }));
            assert.equal((await M("Customer").findById(c._id).lean()).currentBalance, 200);
            const rows = await M("LedgerEntry").find({ referenceSaleId: res.body.data._id }).lean();
            assert.equal(rows.length, 2);
            assert.ok(rows.every((r) => String(r.branchId) === id(b2)));
            const entry = await M("JournalEntry").findOne({ sourceType: "sale", sourceId: res.body.data._id }).lean();
            const total = (side) => entry.lines.reduce((s, l) => s + l[side], 0);
            assert.equal(total("debit"), total("credit"));
        }
    });

    test("money account: the saved branch's own is kept, any other falls back to that branch's drawer", async () => {
        const { ctx, b1, b2, A, cashier } = await shop();
        const make = async (branch, name) => {
            const res = await ctx.api.post("/money-accounts", { name, moneyKind: "bank", branchId: id(branch) });
            assert.equal(res.status, 201, res.body.message);
            return res.body.data._id;
        };
        const [bank1, bank2] = [await make(b1, "Bank one"), await make(b2, "Bank two")];

        const kept = await saved(await send(cashier, body(b2, A._id, 1, { moneyAccountId: bank2 })));
        assert.equal(String(kept.moneyAccountId), bank2);
        assert.equal(kept.moneyAccountFallback, undefined);

        const wrong = await saved(await send(cashier, body(b2, A._id, 1, { moneyAccountId: bank1 })));
        assert.equal(wrong.moneyAccountId, undefined);
        assert.equal(wrong.moneyAccountFallback, true);

        // Fell back to the own branch, with an account of the other one.
        const moved = await saved(await send(cashier, body(NOWHERE, A._id, 1, { moneyAccountId: bank2 })));
        assert.equal(String(moved.branchId), id(b1));
        assert.equal(moved.moneyAccountFallback, true);
    });
});

describe("no way to read another branch", () => {
    test("the answer never tells what the other branch has in stock, its costs or its day close", async () => {
        const { ctx, b2, A, manager } = await shop();
        await M("DayClose").create({
            organizationId: ctx.org._id, branchId: b2._id, date: localDateString(new Date()),
            expectedCash: 0, countedCash: 0, difference: 0, closedBy: ctx.admin._id, status: "approved",
        });
        const enough = await send(manager, body(b2, A._id, 2));
        const short = await send(manager, body(b2, A._id, 1000));
        for (const res of [enough, short]) {
            const d = res.body.data;
            assert.deepEqual(d.reviewReasons, ["other_branch"]);
            for (const f of ["afterDayClose", "reviewStatus", "moneyAccountFallback", "offlineNote"]) assert.ok(!(f in d), f);
            for (const f of ["shortQuantity", "batchAllocations", "costPriceAtSale", "listPrice"]) assert.ok(!(f in d.items[0]), f);
        }
        assert.deepEqual(Object.keys(enough.body.data).sort(), Object.keys(short.body.data).sort());
        assert.equal(short.body.data.totalAmount, 150000);
        assert.deepEqual((await saved(short)).reviewReasons, ["short_stock", "day_closed", "other_branch"], "stored in full");

        assert.equal((await manager.api.get(`/sales/${short.body.data._id}`)).status, 404);
        assert.equal((await manager.api.get("/sales/review")).body.data.length, 0);
    });

    test("same key after the branch changed: the same sale, once, not in full", async () => {
        const { ctx, b1, b2, A } = await shop();
        const before = await staffUser(ctx, "cashier", b1._id);
        const headers = key();
        const b = body(b1, A._id, 12); // 10 in stock: 2 short
        const first = await send(before, b, headers);
        assert.equal(first.body.data.items[0].shortQuantity, 2, "in their own branch they see it in full");

        const jwt = (await import("jsonwebtoken")).default;
        await M("User").updateOne({ _id: before.user._id }, { $set: { branchId: b2._id } });
        const token = jwt.sign(
            { id: before.user._id, role: "cashier", organizationId: ctx.org._id, branchId: b2._id },
            process.env.ACCESS_SECRET, { expiresIn: "1h" });
        const auth = { ...headers, Authorization: `Bearer ${token}` };
        const again = await before.api.post("/sales", b, auth);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data._id, first.body.data._id);
        assert.equal(again.body.data.branchId, id(b1));
        assert.equal(again.body.data.totalAmount, 1800);
        assert.ok(!("shortQuantity" in again.body.data.items[0]));
        assert.ok(!("reviewReasons" in again.body.data));
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 1);
        assert.equal(await stockQty(ctx, b2, A._id), 7);
        assert.deepEqual((await saved(first)).reviewReasons, ["short_stock"], "a repeat changes nothing");
    });

    test("someone else's key from another branch, offline or online: only the id comes back", async () => {
        const { ctx, b2, A, cashier } = await shop();
        const headers = key();
        const first = await send(ctx, body(b2, A._id, 3), headers);
        for (const offline of [true, false]) {
            const res = await cashier.api.post("/sales", body(null, A._id, 1, { offline }), headers);
            assert.equal(res.status, 200, res.body.message);
            assert.deepEqual(res.body.data, { _id: first.body.data._id });
        }
        const owner = await ctx.api.post("/sales", body(b2, A._id, 3), headers);
        assert.equal(owner.body.data.items[0].quantity, 3, "the owner sees it in full");
    });
});

describe("who may review a sale", () => {
    const review = (who, saleId, resolution = "accepted") => who.api.post(`/sales/${saleId}/review`, { resolution });
    const setReasons = (saleId, reviewReasons) => M("Sale").updateOne({ _id: saleId }, { $set: { reviewReasons } });
    const refused = async (res, code, saleId) => {
        assert.equal(res.status, 403, res.body.message);
        assert.equal(res.body.code, code);
        assert.ok(res.body.message);
        const sale = await M("Sale").findById(saleId).lean();
        assert.equal(sale.reviewStatus, "pending");
        assert.equal(sale.reviewedBy, null);
    };

    test("a manager cannot decide their own sale; another manager and the owner can", async () => {
        const { ctx, b1, A, manager } = await shop();
        const make = async () => (await send(manager, body(b1, A._id, 1, { soldAt: ago(8 * DAY) }))).body.data._id;
        const [s1, s2] = [await make(), await make()];
        await refused(await review(manager, s1), "REVIEW_OWN_SALE", s1);
        await refused(await review(manager, s1, "stock_corrected"), "REVIEW_OWN_SALE", s1);

        const second = await staffUser(ctx, "manager", b1._id);
        assert.equal((await review(second, s1)).status, 200);
        assert.equal((await review(ctx, s2)).status, 200);
        assert.equal((await review(manager, s1)).status, 409, "already decided");
    });

    test("discount_high, below_cost and other_branch: only the owner, also with other reasons; the rest a manager may clear", async () => {
        const { ctx, b1, A, cashier, manager } = await shop();
        const saleId = (await send(cashier, body(b1, A._id, 1, { soldAt: ago(8 * DAY) }))).body.data._id;
        for (const r of ["discount_high", "below_cost", "other_branch"]) {
            for (const reasons of [[r], ["short_stock", r]]) {
                await setReasons(saleId, reasons);
                await refused(await review(manager, saleId), "REVIEW_OWNER_ONLY", saleId);
            }
            await refused(await review(manager, saleId, "stock_corrected"), "REVIEW_OWNER_ONLY", saleId);
        }
        assert.equal((await review(ctx, saleId)).status, 200);

        for (const r of ["short_stock", "price_changed", "day_closed", "late_sync", "branch_closed"]) {
            const s = (await send(cashier, body(b1, A._id, 1, { soldAt: ago(8 * DAY) }))).body.data._id;
            await setReasons(s, [r]);
            const res = await review(manager, s);
            assert.equal(res.status, 200, `${r}: ${res.body.message}`);
            assert.equal(res.body.data.reviewedBy, id(manager.user));
        }
    });

    test("the owner may decide their own sale; an owner-only reason wins over own sale; another branch is 404", async () => {
        const { ctx, b1, b2, A, manager } = await shop();
        const own = (await send(ctx, body(b2, A._id, 1, { soldAt: ago(8 * DAY) }))).body.data._id;
        assert.equal((await review(manager, own)).status, 404);
        assert.equal((await review(ctx, own)).status, 200);
        const both = (await send(manager, body(NOWHERE, A._id))).body.data._id;
        assert.equal(String((await M("Sale").findById(both).lean()).branchId), id(b1));
        await refused(await review(manager, both), "REVIEW_OWNER_ONLY", both);
    });

    test("an old flagged sale without reasons: a manager may clear it, but not their own", async () => {
        const { b1, A, cashier, manager } = await shop();
        for (const [who, status] of [[cashier, 200], [manager, 403]]) {
            const s = (await send(who, body(b1, A._id, 1, { soldAt: ago(8 * DAY) }))).body.data._id;
            await M("Sale").collection.updateOne({ _id: (await M("Sale").findById(s))._id }, { $unset: { reviewReasons: "" } });
            assert.equal((await review(manager, s)).status, status);
        }
    });

    test("the review list carries the seller's id and the new reasons", async () => {
        const { ctx, b2, A, cashier } = await shop();
        await send(cashier, body(b2, A._id, 1, { soldAt: ago(8 * DAY) }));
        const [row] = (await ctx.api.get("/sales/review")).body.data;
        assert.equal(row.createdBy._id, id(cashier.user));
        assert.deepEqual(row.reviewReasons, ["late_sync", "other_branch"]);
        assert.equal(row.branchId.name, "Second Branch");
    });
});
