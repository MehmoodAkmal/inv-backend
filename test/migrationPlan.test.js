// Phase 6: what `npm run migrate:indexes` creates and drops (PERF-P11), and
// that duplicates stop it before anything is changed.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import { INDEX_MODELS } from "../src/db/indexModels.js";
import { migrateIndexes, migrationPlan, planBlocked } from "../src/db/migrationPlan.js";
import { byKey } from "../src/utils/requestKey.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const KEY_INDEX = "organizationId_1_clientRequestId_1";
const names = async (model) => (await M(model).collection.indexes()).map((i) => i.name).sort();
const oid = () => new mongoose.Types.ObjectId();

async function run(options = {}) {
    const lines = [];
    const applied = await migrateIndexes({ ...options, log: (l) => lines.push(l) });
    return { applied, text: lines.join("\n") };
}

describe("migrate:indexes", () => {
    test("the seven missing models are in the list, each once", () => {
        const listed = INDEX_MODELS.map((m) => m.modelName);
        for (const m of ["Expense", "Stock", "Customer", "Branch", "Employee", "Permission", "User"]) assert.ok(listed.includes(m), m);
        assert.equal(new Set(listed).size, listed.length);
    });

    test("on a database with today's indexes: two creates, no drops; the dry run changes nothing", async () => {
        for (const m of ["Expense", "StockAdjustment"]) await M(m).collection.dropIndex(KEY_INDEX);
        const before = await names("Expense");

        const plan = await migrationPlan();
        const create = plan.flatMap((p) => p.create.map((c) => ({ model: p.model, ...c }))).sort((a, b) => a.model.localeCompare(b.model));
        const index = {
            keys: { organizationId: 1, clientRequestId: 1 }, unique: true, expires: false,
            where: { clientRequestId: { $type: "string" } }, duplicates: { groups: 0, examples: [] },
        };
        assert.deepEqual(create, [{ model: "Expense", ...index }, { model: "StockAdjustment", ...index }]);
        assert.deepEqual(plan.flatMap((p) => p.drop), []);

        const dry = await run({ dryRun: true });
        assert.equal(dry.applied, false);
        assert.match(dry.text, /Expense:\n {2}CREATE \{"organizationId":1,"clientRequestId":1\} unique only where/);
        for (const m of ["Stock", "Customer", "Branch", "Employee", "Permission", "User"]) assert.match(dry.text, new RegExp(`^${m}: nothing to do$`, "m"));
        assert.match(dry.text, /Total: create 2, drop 0, blocked 0/);
        assert.deepEqual(await names("Expense"), before);
    });

    test("duplicates block a unique index: shown with record ids, and the real run changes nothing at all", async () => {
        const organizationId = oid();
        const row = () => ({ organizationId, branchId: oid(), category: "misc", amount: 5, date: new Date(), createdBy: oid() });
        const { insertedIds } = await M("Expense").collection.insertMany([
            { ...row(), clientRequestId: "same" }, { ...row(), clientRequestId: "same" },
            row(), row(), // no key: never duplicates
        ]);
        await M("Expense").collection.createIndex({ amount: 1 }); // an index the schema does not have

        const plan = (await migrationPlan()).find((p) => p.model === "Expense");
        assert.equal(plan.create[0].duplicates.groups, 1);
        assert.deepEqual(plan.create[0].duplicates.examples[0].sort(), [String(insertedIds[0]), String(insertedIds[1])].sort());
        assert.equal(planBlocked([plan]), true);

        for (const dryRun of [true, false]) {
            const res = await run({ dryRun });
            assert.equal(res.applied, false);
            assert.match(res.text, /BLOCKED: 1 group/);
            assert.ok(res.text.includes(String(insertedIds[0])));
            assert.match(res.text, /DROP {3}amount_1 \{"amount":1\}/);
            assert.match(res.text, /Total: create 2, drop 1, blocked 1/);
        }
        assert.ok((await names("Expense")).includes("amount_1"), "not dropped");
        assert.equal((await names("StockAdjustment")).includes(KEY_INDEX), false, "other models untouched");

        await M("Expense").collection.deleteOne({ _id: insertedIds[1] });
        const done = await run();
        assert.equal(done.applied, true);
        assert.equal((await names("Expense")).includes("amount_1"), false);
        for (const m of ["Expense", "StockAdjustment"]) assert.ok((await names(m)).includes(KEY_INDEX), m);
        assert.match((await run({ dryRun: true })).text, /Total: create 0, drop 0, blocked 0/);
    });

    test("the key lookup uses the key index, not every record of the shop", async () => {
        const organizationId = oid();
        for (const name of ["Expense", "StockAdjustment", "Sale", "LedgerEntry", "SupplierLedger", "StockBatch", "SaleReturn", "StockTransfer", "Item"]) {
            await M(name).collection.insertMany(Array.from({ length: 200 }, (_, i) => ({
                organizationId, branchId: oid(), itemId: oid(), customerId: oid(), sku: `s${i}`, createdAt: new Date(),
                batchNumber: `b${i}`, ...(i ? {} : { clientRequestId: "k" }),
            })));
            for (const [key, docs] of [["k", 1], ["never used", 0]]) {
                const plan = await M(name).findOne({ organizationId, clientRequestId: byKey(key) }).explain("executionStats");
                assert.equal(plan.executionStats.totalDocsExamined, docs, `${name} ${key}`);
            }
        }
    });

    test("duplicates in the other unique indexes of the new models are found too", async () => {
        const models = [M("User"), M("Stock"), M("Permission")];
        for (const [m, index] of [["User", "email_1"], ["Stock", "organizationId_1_branchId_1_itemId_1"], ["Permission", "organizationId_1_role_1_userId_1"]]) {
            await M(m).collection.dropIndex(index);
        }
        const [organizationId, branchId, itemId] = [oid(), oid(), oid()];
        await M("User").collection.insertMany([{ email: "a@b.c" }, { email: "a@b.c" }]);
        await M("Stock").collection.insertMany([{ organizationId, branchId, itemId }, { organizationId, branchId, itemId }]);
        await M("Permission").collection.insertMany([{ organizationId, role: "cashier", userId: null }, { organizationId, role: "cashier", userId: null }]);
        const plan = await migrationPlan(models);
        assert.deepEqual(plan.map((p) => p.create.map((c) => c.duplicates.groups)), [[1], [1], [1]]);
        assert.equal((await run({ dryRun: true, models })).text.includes("a@b.c"), false, "ids only, no personal details");
    });

    test("the script itself: a dry run on an empty database creates nothing, the real run creates all", async () => {
        const [host] = mongoose.connection.getClient().options.hosts;
        const db = mongoose.connection.useDb("migrate_script_test").db;
        const script = fileURLToPath(new URL("../src/db/migrateIndexes.js", import.meta.url));
        const runScript = async (...args) => (await promisify(execFile)(process.execPath, [script, ...args], {
            env: { ...process.env, MONGODB_URI: `mongodb://${host}/migrate_script_test?directConnection=true` },
        })).stdout;
        const collections = async () => (await db.listCollections().toArray()).length;

        const dry = await runScript("--dry-run");
        assert.equal(await collections(), 0);
        assert.match(dry, /Purchase:\n {2}CREATE/);
        assert.match(dry, /LoginAttempt:\n {2}CREATE/);

        await runScript();
        assert.equal(await collections(), INDEX_MODELS.length);
        assert.match(await runScript("--dry-run"), /Total: create 0, drop 0, blocked 0/);
    });
});
