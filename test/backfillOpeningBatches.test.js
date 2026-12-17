// General ledger 2c (Database): npm run backfill:opening-batches (fillBatchGaps)
// and DayClose.handedToAccountId. In-memory replica set only.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import Item from "../src/Schemas/item.js";
import DayClose from "../src/Schemas/dayClose.js";
import { isFoundBatch } from "../src/services/ledger/rules.js";
import { planOpeningBatches, fillBatchGaps, GOLIVE_PREFIX } from "../src/db/backfillOpeningBatches.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const NOW = new Date("2026-12-17T10:00:00.000Z");

async function mkItem(ctx, name, costPrice) {
    return Item.create({
        organizationId: ctx.org._id, categoryId: ctx.category._id, name, costPrice, sellingPrice: costPrice * 2,
    });
}
const mkStock = (ctx, item, quantity, branch = ctx.branch) =>
    Stock.create({ organizationId: ctx.org._id, branchId: branch._id, itemId: item._id, quantity });
const mkLot = (ctx, item, qty, cost, createdAt, branch = ctx.branch) =>
    StockBatch.collection.insertOne({
        organizationId: ctx.org._id, branchId: branch._id, itemId: item._id, batchNumber: "B-1",
        costPrice: cost, initialQuantity: qty, remainingQuantity: qty, status: "active",
        createdBy: ctx.admin._id, createdAt, updatedAt: createdAt,
    });
const sumLots = async (ctx, item, branch = ctx.branch) => {
    const rows = await StockBatch.find({ organizationId: ctx.org._id, branchId: branch._id, itemId: item._id, status: "active" }).lean();
    return rows.reduce((s, b) => s + b.remainingQuantity, 0);
};

describe("planOpeningBatches (pure)", () => {
    const o = oid(); const b = oid(); const admin = oid();
    const adminByOrg = new Map([[String(o), admin]]);

    test("gap = stock minus lots, fractional exact; excess reported; covered rows unchanged", () => {
        const i1 = oid(); const i2 = oid(); const i3 = oid(); const i4 = oid();
        const items = [
            { _id: i1, name: "A", costPrice: 10 }, { _id: i2, name: "B", costPrice: 0 },
            { _id: i3, name: "C", costPrice: 5 }, { _id: i4, name: "D", costPrice: 5 },
        ];
        const stocks = [
            { organizationId: o, branchId: b, itemId: i1, quantity: 10.3 },
            { organizationId: o, branchId: b, itemId: i2, quantity: 4 },
            { organizationId: o, branchId: b, itemId: i3, quantity: 5 },
            { organizationId: o, branchId: b, itemId: i4, quantity: 2 },
        ];
        const oldest = new Date("2026-01-01T00:00:00Z");
        const lots = [
            { _id: { o, b, i: i1 }, units: 0.1 + 0.2, oldest },     // float noise
            { _id: { o, b, i: i3 }, units: 5, oldest },              // covered
            { _id: { o, b, i: i4 }, units: 3, oldest },              // excess 1
        ];
        const plan = planOpeningBatches({ stocks, lots, items, adminByOrg, now: NOW });
        assert.equal(plan.create.length, 2);
        const a = plan.create.find((c) => String(c.itemId) === String(i1));
        assert.equal(a.gap, 10); // 10.3 - 0.30000000000000004, noise removed
        assert.equal(a.value, 100);
        assert.equal(a.createdAt.getTime(), oldest.getTime() - 1);
        const z = plan.create.find((c) => String(c.itemId) === String(i2));
        assert.equal(z.gap, 4);
        assert.equal(z.createdAt.getTime(), NOW.getTime());
        assert.deepEqual(plan.warnings.zeroCost.map((c) => c.itemName), ["B"]);
        assert.equal(plan.unchanged, 1);
        assert.deepEqual(plan.excess.map((e) => [e.itemName, e.excess]), [["D", 1]]);
        assert.equal(plan.totals.batches, 2);
        assert.equal(plan.totals.value, 100);
    });

    test("a gap below 1 unit is kept exactly; no admin or missing item skips with a warning", () => {
        const i1 = oid(); const i2 = oid(); const o2 = oid();
        const plan = planOpeningBatches({
            stocks: [
                { organizationId: o, branchId: b, itemId: i1, quantity: 0.35 },
                { organizationId: o2, branchId: b, itemId: i1, quantity: 1 },
                { organizationId: o, branchId: b, itemId: i2, quantity: 1 },
            ],
            lots: [], items: [{ _id: i1, name: "A", costPrice: 2 }], adminByOrg, now: NOW,
        });
        assert.equal(plan.create.length, 1);
        assert.equal(plan.create[0].gap, 0.35);
        assert.equal(plan.warnings.missingItem, 1);
        assert.deepEqual(plan.warnings.noAdmin, [String(o2)]);
    });
});

describe("fillBatchGaps (in-memory DB)", () => {
    test("dry run writes nothing; real run fills the gap exactly; re-run changes nothing", async () => {
        const ctx = await seedOrg();
        const old = new Date("2026-03-01T08:00:00Z");
        const noLots = await mkItem(ctx, "No lots", 12.5);
        const partial = await mkItem(ctx, "Partial", 40);
        const fraction = await mkItem(ctx, "Fraction", 7);
        const covered = await mkItem(ctx, "Covered", 9);
        await mkStock(ctx, noLots, 10);
        await mkStock(ctx, partial, 7.75); await mkLot(ctx, partial, 3.5, 35, old);
        await mkStock(ctx, fraction, 0.35);
        await mkStock(ctx, covered, 5); await mkLot(ctx, covered, 5, 9, old);

        const dry = await fillBatchGaps({ organizationId: ctx.org._id, dryRun: true, now: NOW });
        assert.equal(dry.totals.batches, 3);
        assert.equal(dry.result, null);
        assert.equal(await StockBatch.countDocuments({ organizationId: ctx.org._id }), 2); // untouched

        const real = await fillBatchGaps({ organizationId: ctx.org._id, now: NOW });
        assert.equal(real.result.insertedCount, 3);
        const created = await StockBatch.find({ organizationId: ctx.org._id, batchNumber: /^GOLIVE-/ }).lean();
        assert.equal(created.length, 3);
        for (const c of created) {
            assert.ok(c.batchNumber.startsWith(GOLIVE_PREFIX));
            assert.ok(!c.batchNumber.startsWith("OPENING-") && !c.batchNumber.startsWith("GAPFILL-"));
            assert.equal(isFoundBatch(c.batchNumber, 0), false);
            assert.equal(isFoundBatch(c.batchNumber, NOW), false);
            assert.equal(c.status, "active");
            assert.equal(String(c.createdBy), String(ctx.admin._id));
            assert.equal(c.note, "Opening batch (ledger start)");
            assert.equal(c.initialQuantity, c.remainingQuantity);
        }
        const byItem = (it) => created.find((c) => String(c.itemId) === String(it._id));
        assert.equal(byItem(noLots).remainingQuantity, 10);
        assert.equal(byItem(noLots).costPrice, 12.5);
        assert.equal(byItem(partial).remainingQuantity, 4.25);
        assert.equal(byItem(partial).costPrice, 40);                 // item's current cost, not the lot's
        assert.ok(byItem(partial).createdAt < old);                  // FIFO sells it first
        assert.equal(byItem(fraction).remainingQuantity, 0.35);
        assert.equal(await sumLots(ctx, partial), 7.75);
        assert.equal(await sumLots(ctx, noLots), 10);
        assert.equal(await sumLots(ctx, fraction), 0.35);
        assert.equal(await sumLots(ctx, covered), 5);

        const again = await fillBatchGaps({ organizationId: ctx.org._id, now: new Date(NOW.getTime() + 60000) });
        assert.equal(again.totals.batches, 0);
        assert.equal(again.result, null);
        assert.equal(await StockBatch.countDocuments({ organizationId: ctx.org._id }), 5);
    });

    test("--org scope leaves other orgs alone; a branch is filled separately; depleted lots do not count", async () => {
        const a = await seedOrg();
        const b = await seedOrg();
        const ia = await mkItem(a, "A", 3); const ib = await mkItem(b, "B", 3);
        await mkStock(a, ia, 6); await mkStock(b, ib, 6);
        // a depleted lot must not cover stock
        await StockBatch.collection.insertOne({
            organizationId: a.org._id, branchId: a.branch._id, itemId: ia._id, batchNumber: "OLD", costPrice: 3,
            initialQuantity: 6, remainingQuantity: 0, status: "depleted", createdBy: a.admin._id,
            createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
        });
        const out = await fillBatchGaps({ organizationId: a.org._id, now: NOW });
        assert.equal(out.totals.batches, 1);
        assert.equal(await StockBatch.countDocuments({ organizationId: b.org._id }), 0);
        assert.equal(await sumLots(a, ia), 6);
    });

    test("works inside a transaction session (Start calls it this way)", async () => {
        const ctx = await seedOrg();
        const it = await mkItem(ctx, "Tx", 11);
        await mkStock(ctx, it, 2.5);
        const session = await mongoose.startSession();
        try {
            await session.withTransaction(async () => {
                const out = await fillBatchGaps({ organizationId: ctx.org._id, session, now: NOW });
                assert.equal(out.totals.batches, 1);
            });
        } finally { await session.endSession(); }
        assert.equal(await sumLots(ctx, it), 2.5);
    });
});

describe("DayClose.handedToAccountId", () => {
    const org = oid(); const branch = oid(); const user = oid();
    const WF = { dayCloseWorkflow: true };
    const base = (date, extra = {}) => ({
        organizationId: org, branchId: branch, date, expectedCash: 1000, countedCash: 1000, difference: 0,
        breakdown: { cashSales: 1000 }, closedBy: user, closedAt: new Date(), status: "approved", ...extra,
    });

    test("saves, stays absent when not given, and null is allowed", async () => {
        const acc = oid();
        const withIt = await DayClose.create(base("2026-12-01", { leftInDrawer: 200, handedOver: 800, handedToAccountId: acc }));
        const without = await DayClose.create(base("2026-12-02"));
        const lean = await DayClose.findById(withIt._id).lean();
        assert.equal(String(lean.handedToAccountId), String(acc));
        const lean2 = await DayClose.findById(without._id).lean();
        assert.ok(!("handedToAccountId" in lean2));
        await DayClose.updateOne({ _id: withIt._id }, { $set: { handedToAccountId: null } }, WF);
        assert.equal((await DayClose.findById(withIt._id).lean()).handedToAccountId, null);
    });

    test("a re-close keeps the old value in attempts[] and $sets the new one (or null)", async () => {
        const first = oid(); const second = oid();
        const doc = await DayClose.create(base("2026-12-03", { status: "pending", handedToAccountId: first, handedOver: 500 }));
        await DayClose.updateOne({ _id: doc._id, status: "pending" }, { $set: { status: "rejected", decidedBy: user, decidedAt: new Date() } }, WF);

        const rejected = await DayClose.findById(doc._id).lean();
        const snapshot = { handedOver: rejected.handedOver, handedToAccountId: rejected.handedToAccountId, status: rejected.status };
        await DayClose.findOneAndUpdate(
            { _id: doc._id, status: "rejected" },
            { $push: { attempts: snapshot }, $set: { handedToAccountId: second, handedOver: 600, status: "pending" } },
            { ...WF, returnDocument: "after" },
        );
        let now = await DayClose.findById(doc._id).lean();
        assert.equal(String(now.handedToAccountId), String(second));
        assert.equal(String(now.attempts[0].handedToAccountId), String(first));

        await DayClose.updateOne({ _id: doc._id, status: "pending" }, { $set: { status: "rejected" } }, WF);
        await DayClose.findOneAndUpdate({ _id: doc._id, status: "rejected" },
            { $push: { attempts: { handedToAccountId: second } }, $set: { handedToAccountId: null, status: "pending" } }, WF);
        now = await DayClose.findById(doc._id).lean();
        assert.equal(now.handedToAccountId, null);
        assert.equal(now.attempts.length, 2);
        assert.equal(String(now.attempts[1].handedToAccountId), String(second));
    });

    test("immutability is unchanged: other fields and no workflow option still throw", async () => {
        const doc = await DayClose.create(base("2026-12-04"));
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { handedToAccountId: oid() } }), /immutable/i);
        await assert.rejects(DayClose.updateOne({ _id: doc._id }, { $set: { organizationId: oid() } }, WF), /immutable/i);
    });
});
