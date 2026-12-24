// Phase 13 step 1 (plans/purchase-bills.md section 2): the Purchase schema,
// purchaseId on lots and supplier rows, and the indexes its queries use.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Purchase, { billNumberKeyOf } from "../src/Schemas/purchase.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";
import { INDEX_MODELS } from "../src/db/indexModels.js";
import { migrateIndexes, migrationPlan } from "../src/db/migrationPlan.js";
import { byKey } from "../src/utils/requestKey.js";
import { BILL_ROW_FIELDS, BILL_SORT, billListFilter, sameBillFilter } from "../src/utils/purchaseQueries.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const line = (o = {}) => ({
    itemId: oid(), name: "Sugar", unit: "kg", quantity: 10, costPrice: 140, amount: 1400, paid: 0, batchId: oid(), ...o,
});
/** A bill whose totals fit its lines. */
const bill = ({ lines = [line()], ...o } = {}) => ({
    organizationId: oid(), branchId: oid(), supplierId: oid(), createdBy: oid(), lines,
    total: lines.reduce((s, l) => s + l.amount, 0), paidAmount: lines.reduce((s, l) => s + l.paid, 0), ...o,
});
const rejects = (doc, re) => assert.rejects(Purchase.create(doc), re);
const raw = (doc) => Purchase.collection.findOne({ _id: doc._id });

describe("purchase bill fields", () => {
    test("the number key is made from the number; without a number both are absent", async () => {
        for (const [typed, stored, key] of [
            ["  inv 45-21 ", "inv 45-21", "INV4521"], ["4521", "4521", "4521"],
            ["a\tb c", "a\tb c", "ABC"], ["بل ۴۵", "بل ۴۵", "بل۴۵"],
            ["INV/4521.", "INV/4521.", "INV4521"], ["inv4521", "inv4521", "INV4521"],
        ]) {
            const saved = await raw(await Purchase.create(bill({ billNumber: typed, billNumberKey: "WRONG" })));
            assert.deepEqual([saved.billNumber, saved.billNumberKey], [stored, key]);
            assert.equal(billNumberKeyOf(typed), key);
        }
        for (const billNumber of [undefined, null, "", "   "]) {
            const saved = await raw(await Purchase.create(bill({ billNumber })));
            assert.equal("billNumber" in saved || "billNumberKey" in saved, false, String(billNumber));
        }
        const dashes = await raw(await Purchase.create(bill({ billNumber: " -- " })));
        assert.deepEqual([dashes.billNumber, "billNumberKey" in dashes], ["--", false], "nothing to compare, still shown");
        const [many] = await Purchase.insertMany([bill({ billNumber: "b 7" })]);
        assert.equal((await raw(many)).billNumberKey, "B7", "insertMany too");
    });

    test("a plain bill: defaults, nothing extra stored, hashes hidden", async () => {
        const made = await Purchase.create(bill({ clientRequestId: "k", clientRequestHash: "h" }));
        const saved = await raw(made);
        assert.deepEqual(Object.keys(saved).sort(), [
            "__v", "_id", "billDate", "branchId", "clientRequestHash", "clientRequestId", "createdAt", "createdBy", "lines",
            "note", "organizationId", "paidAmount", "reversedValue", "supplierId", "total",
        ]);
        assert.deepEqual([saved.billDate, saved.note, saved.reversedValue], [null, null, 0]);
        assert.equal("_id" in saved.lines[0], false);
        assert.equal("clientRequestHash" in (await Purchase.findById(made._id).lean()), false);
        assert.equal((await Purchase.findById(made._id).select("+clientRequestHash").lean()).clientRequestHash, "h");
    });

    test("limits: 1 to 100 lines, each product once, number 50, note 500, key 100", async () => {
        const many = (n) => Array.from({ length: n }, () => line());
        await rejects(bill({ lines: [] }), /1 to 100 lines/);
        await rejects(bill({ lines: many(101) }), /1 to 100 lines/);
        await Purchase.create(bill({ lines: many(100), billNumber: "9".repeat(50), note: "n".repeat(500), clientRequestId: "k".repeat(100) }));
        await rejects(bill({ billNumber: "9".repeat(51) }), /billNumber/);
        await rejects(bill({ note: "n".repeat(501) }), /note/);
        await rejects(bill({ clientRequestId: "k".repeat(101) }), /clientRequestId/);
        const itemId = oid();
        await rejects(bill({ lines: [line({ itemId }), line({ itemId })] }), /each product once/);
        for (const f of ["itemId", "name", "unit", "quantity", "costPrice", "amount", "batchId"]) {
            await rejects(bill({ lines: [line({ [f]: undefined })] }), new RegExp(f === "amount" ? "total" : f));
        }
        for (const f of ["organizationId", "branchId", "createdBy"]) await rejects(bill({ [f]: undefined }), new RegExp(f));
        await rejects(bill({ lines: [line({ quantity: 0 })] }), /quantity/);
    });

    test("the bill date is a real day as text, or null", async () => {
        for (const billDate of ["2026-12-03", "2028-02-29", null]) {
            assert.equal((await raw(await Purchase.create(bill({ billDate })))).billDate, billDate);
        }
        for (const billDate of ["2026-02-30", "2026-13-01", "3 Dec 2026", "2026-12-03T00:00:00Z", ""]) {
            await rejects(bill({ billDate }), /billDate/);
        }
    });

    test("total and paid amount fit the lines to the paisa", async () => {
        const lines = [line({ amount: 0.1, paid: 0.1 }), line({ amount: 0.2, paid: 0.05 })];
        await Purchase.create(bill({ lines, total: 0.3, paidAmount: 0.15 }));
        await rejects(bill({ lines, total: 0.31, paidAmount: 0.15 }), /total/);
        await rejects(bill({ lines, total: 0.3, paidAmount: 0.16 }), /paidAmount/);
        await rejects(bill({ lines: [line({ paid: 1400.01 })] }), /paid more/);
        await rejects(bill({ lines: [line({ paid: 5 })], supplierId: null }), /needs a supplier/);
        await Purchase.create(bill({ supplierId: null, paidFromAccountId: oid() }));
    });
});

describe("immutability", () => {
    test("a saved bill changes only by an undo, which is set once", async () => {
        const made = await Purchase.create(bill());
        const f = { _id: made._id, organizationId: made.organizationId };
        const undo = { at: new Date(), by: oid(), reason: "wrong bill", value: 1000, clientRequestId: "u", clientRequestHash: "h" };
        const bad = [
            () => Purchase.updateOne(f, { $set: { total: 1 } }),
            () => Purchase.updateOne(f, { total: 1 }),
            () => Purchase.updateOne(f, { $inc: { total: 1 } }),
            () => Purchase.updateOne(f, { $set: { undo } }), // no undo: null in the filter
            () => Purchase.updateOne(f, { $inc: { reversedValue: 1 } }, { upsert: true }),
            () => Purchase.updateOne(f, { $unset: { undo: 1 } }),
            () => Purchase.updateMany(f, { $inc: { reversedValue: 1 } }),
            () => Purchase.replaceOne(f, bill()),
            () => Purchase.deleteOne(f),
            () => Purchase.findOneAndDelete(f),
            () => Purchase.deleteMany(f),
            () => { made.note = "x"; return made.save(); },
        ];
        for (const run of bad) await assert.rejects(async () => run(), /immutable/, String(run));

        await Purchase.updateOne(f, { $inc: { reversedValue: 400 } });
        const once = { ...f, undo: null };
        const done = await Purchase.findOneAndUpdate(once, { $inc: { reversedValue: 1000 }, $set: { undo } }, { returnDocument: "after" }).lean();
        assert.equal(done.reversedValue, 1400);
        assert.equal(done.undo.reason, "wrong bill");
        assert.equal((await Purchase.updateOne(once, { $set: { undo } })).matchedCount, 0);
        const kept = await Purchase.findById(made._id).lean();
        assert.deepEqual([kept.total, "clientRequestHash" in kept.undo], [1400, false]);
        assert.equal((await Purchase.findById(made._id).select("+undo.clientRequestHash").lean()).undo.clientRequestHash, "h");
    });

    test("purchaseId is optional on lots and supplier rows, and supplier rows still cannot change", async () => {
        const purchaseId = oid();
        const ids = { organizationId: oid(), branchId: oid(), supplierId: oid(), createdBy: oid() };
        const lot = { ...ids, itemId: oid(), batchNumber: "B1", costPrice: 1, initialQuantity: 1, remainingQuantity: 1 };
        const row = { ...ids, type: "purchase", amount: 1, balanceAfter: 1 };
        for (const [Model, doc] of [[StockBatch, lot], [SupplierLedger, row]]) {
            const [withBill, without] = await Model.insertMany([{ ...doc, purchaseId }, doc]);
            assert.equal(String((await Model.findById(withBill._id).lean()).purchaseId), String(purchaseId));
            assert.equal("purchaseId" in (await Model.collection.findOne({ _id: without._id })), false);
        }
        const saved = await SupplierLedger.findOne({ purchaseId });
        await assert.rejects(SupplierLedger.updateOne({ _id: saved._id }, { $set: { purchaseId: oid() } }), /immutable/);
        saved.purchaseId = oid();
        await assert.rejects(saved.save(), /immutable/);
    });
});

describe("indexes", () => {
    const KEY = "organizationId_1_clientRequestId_1";
    const NUMBER = "organizationId_1_billNumberKey_1_supplierId_1";
    const LIST = "organizationId_1_createdAt_-1_branchId_1";
    const SUPPLIER = "organizationId_1_supplierId_1_createdAt_-1";

    test("migration on today's database: four creates on Purchase, no drops, nothing else", async () => {
        await Purchase.collection.drop();
        const plan = await migrationPlan();
        assert.equal(INDEX_MODELS.filter((m) => m === Purchase).length, 1);
        assert.deepEqual(plan.filter((p) => p.create.length || p.drop.length).map((p) => p.model), ["Purchase"]);
        const { create, drop } = plan.find((p) => p.model === "Purchase");
        const index = (keys, unique, where) => ({
            keys, unique, where, expires: false, duplicates: unique ? { groups: 0, examples: [] } : null,
        });
        assert.deepEqual(drop, []);
        assert.deepEqual(create, [
            index({ organizationId: 1, clientRequestId: 1 }, true, { clientRequestId: { $type: "string" } }),
            index({ organizationId: 1, billNumberKey: 1, supplierId: 1 }, false, { billNumberKey: { $type: "string" } }),
            index({ organizationId: 1, createdAt: -1, branchId: 1 }, false, null),
            index({ organizationId: 1, supplierId: 1, createdAt: -1 }, false, null),
        ]);

        const lines = [];
        const log = (l) => lines.push(l);
        assert.equal(await migrateIndexes({ dryRun: true, log }), false);
        assert.match(lines.at(-1), /create 4, drop 0, blocked 0/);
        assert.equal(await migrateIndexes({ log }), true);
        assert.deepEqual((await Purchase.collection.indexes()).map((i) => i.name).sort(), ["_id_", KEY, NUMBER, LIST, SUPPLIER].sort());
        lines.length = 0;
        await migrateIndexes({ dryRun: true, log });
        assert.match(lines.at(-1), /create 0, drop 0/);
    });

    test("one key, one bill per shop; bills without a key do not clash", async () => {
        const organizationId = oid();
        await Purchase.create(bill({ organizationId, clientRequestId: "same" }));
        await rejects(bill({ organizationId, clientRequestId: "same" }), /E11000/);
        await Purchase.create(bill({ clientRequestId: "same" }));
        await Purchase.create(bill({ organizationId }));
        await Purchase.create(bill({ organizationId }));
        // The same number twice is allowed: the check is a warning.
        await Purchase.create(bill({ organizationId, billNumber: "1" }));
        await Purchase.create(bill({ organizationId, billNumber: "1" }));
    });

    test("the queries of section 2 on 6,000 bills of two shops", async (t) => {
        await Purchase.collection.deleteMany({});
        const shops = [oid(), oid()];
        const branches = [oid(), oid(), oid()];
        const suppliers = Array.from({ length: 20 }, oid);
        const start = Date.UTC(2026, 0, 1);
        // Every fifth bill has no number. Both shops have the same suppliers and numbers: only the shop tells them apart.
        await Purchase.collection.insertMany(Array.from({ length: 6000 }, (_, i) => {
            const n = i >> 1;
            return {
                ...bill(), organizationId: shops[i % 2], branchId: branches[n % 10 ? 0 : 1 + (n % 20) / 10], supplierId: suppliers[n % 20],
                createdAt: new Date(start + i * 60_000), clientRequestId: `key-${i}`, reversedValue: 0,
                ...(n % 5 ? { billNumber: `inv ${n}`, billNumberKey: `INV${n}` } : {}),
            };
        }));
        const organizationId = shops[0];
        const supplierId = suppliers[7];
        const list = (o, sort = BILL_SORT) => Purchase.find(billListFilter({ organizationId, ...o }), BILL_ROW_FIELDS).sort(sort).limit(21).lean();
        const find = (filter) => Purchase.find(filter).lean();

        /** [index, keys, docs, rows] read, and no other sort than the expected one. */
        const cost = async (label, query, { sorts = false } = {}) => {
            const { executionStats: s, queryPlanner } = await query.explain("executionStats");
            const plan = JSON.stringify(queryPlanner.winningPlan);
            assert.doesNotMatch(plan, /COLLSCAN/, label);
            assert.equal(/"SORT"/.test(plan), sorts, `${label}: sort`);
            const got = [plan.match(/"indexName":"([^"]+)"/)[1], s.totalKeysExamined, s.totalDocsExamined, s.nReturned];
            t.diagnostic(`${label}: ${got.join(", ")}`);
            return got;
        };

        assert.deepEqual(await cost("safe repeat", find({ organizationId, clientRequestId: byKey("key-200") })), [KEY, 1, 1, 1]);
        assert.deepEqual(await cost("safe repeat, new key", find({ organizationId, clientRequestId: byKey("new") })), [KEY, 0, 0, 0]);
        const same = sameBillFilter({ organizationId, supplierId, billNumber: "INV 1007" });
        assert.deepEqual(await cost("already entered", find(same)), [NUMBER, 1, 1, 1]);
        assert.deepEqual(await cost("already entered, other supplier", find({ ...same, supplierId: suppliers[1] })), [NUMBER, 0, 0, 0]);
        assert.deepEqual(await cost("bill list", list({})), [LIST, 21, 21, 21]);
        assert.deepEqual(await cost("one supplier", list({ supplierId })), [SUPPLIER, 21, 21, 21]);
        const search = await cost("search inv 101 (INV101, INV1011 to INV1019 without 1015)", list({ search: "inv 101" }), { sorts: true });
        assert.deepEqual([search[0], search[2], search[3]], [NUMBER, 9, 9]);
        const both = await cost("search of one supplier", list({ search: "inv 10", supplierId }), { sorts: true });
        assert.deepEqual([both[0], both[2], both[3]], [NUMBER, 6, 6]); // 107, 1007, 1027, 1047, 1067, 1087

        const [name, keys, docs] = await cost("bill list, a branch with 5% of the bills", list({ branchId: branches[1] }));
        assert.deepEqual([name, docs], [LIST, 21]);
        assert.ok(keys <= 21 * 20 + 1, `${keys} keys`);

        // Why the helpers exist: these read every bill of the shop.
        const { executionStats: tie } = await list({}, { createdAt: -1, _id: -1 }).explain("executionStats");
        assert.equal(tie.totalDocsExamined, 3000, "_id in the sort");
        const { executionStats: plain } = await find({ organizationId, billNumberKey: "INV1007" }).explain("executionStats");
        assert.equal(plain.totalDocsExamined, 3000, "number without $type");
    });

    test("helpers: rows without lines, undone bills are no duplicate, search text is never a pattern", async () => {
        const [organizationId, supplierId] = [oid(), oid()];
        const made = await Purchase.create(bill({ organizationId, supplierId, billNumber: "a.1|(x", lines: [line(), line(), line()] }));
        const rows = (search) => Purchase.find(billListFilter({ organizationId, search }), BILL_ROW_FIELDS).sort(BILL_SORT).lean();
        const [row] = await rows("A.1 |");
        assert.equal(row.lineCount, 3);
        assert.equal("lines" in row, false);
        assert.equal((await rows("a.")).length, 1);
        assert.equal((await rows("ab")).length, 0);
        for (const none of ["  ", "a", "-a-", "--"]) assert.equal((await rows(none)).length, 1, `"${none}" is no search`);
        assert.equal((await rows("A1-X")).length, 1);

        const same = sameBillFilter({ organizationId, supplierId, billNumber: "A.1|( X" });
        assert.equal(await Purchase.countDocuments(same), 1);
        await Purchase.updateOne({ _id: made._id, undo: null }, { $set: { undo: { at: new Date(), by: oid(), reason: "wrong", value: 0 } } });
        assert.equal(await Purchase.countDocuments(same), 0);
        assert.ok((await rows("a"))[0].undo.at);
        assert.equal(sameBillFilter({ organizationId, supplierId, billNumber: " " }), null);
        assert.equal(sameBillFilter({ organizationId, supplierId: null, billNumber: "1" }), null);
    });
});
