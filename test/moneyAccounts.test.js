// General ledger Phase 1 (Database): Account model, optional money-account
// fields on the source collections, index plan and the drawer backfill.
// Runs on the in-memory replica set only (see helpers.js).
import { test, before, after, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp } from "./helpers.js";
import Account, {
    ACCOUNT_TYPES, ACCOUNT_GROUPS, MONEY_KINDS, LOCKED_AFTER_FIRST_USE,
    drawerAccountDoc, drawerSystemKey, isDrawerKey, moneyGroupFor, defaultMoneyBranchId,
} from "../src/Schemas/account.js";
import Branch from "../src/Schemas/branch.js";
import Sale from "../src/Schemas/sale.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import SupplierLedger from "../src/Schemas/supplierLedger.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import Expense from "../src/Schemas/expense.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";
import SaleReturn from "../src/Schemas/saleReturn.js";
import { INDEX_MODELS, indexPlan } from "../src/db/indexModels.js";
import {
    planMoneyAccountBackfill, backfillMoneyAccounts, describeTarget, BRANCH_PROJECTION,
} from "../src/db/backfillMoneyAccounts.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const oid = () => new mongoose.Types.ObjectId();
const raw = (model, _id) => model.collection.findOne({ _id });
const user = oid();

let codeN = 0;
const money = (overrides = {}) => ({
    organizationId: oid(), code: `M-${++codeN}`, name: "Meezan current", isMoney: true, moneyKind: "bank",
    createdBy: user, ...overrides,
});

describe("Account schema: money accounts", () => {
    test("enums are the ones in the plan", () => {
        assert.deepEqual([...ACCOUNT_TYPES], ["asset", "liability", "equity", "income", "expense"]);
        assert.deepEqual([...MONEY_KINDS], ["cash", "bank", "jazzcash", "easypaisa", "other"]);
        assert.equal(ACCOUNT_GROUPS.length, 16);
        for (const g of ["cash", "bank", "wallet", "receivable", "payable", "ho_current", "contra_sales", "cogs"]) {
            assert.ok(ACCOUNT_GROUPS.includes(g), g);
        }
        assert.deepEqual([...LOCKED_AFTER_FIRST_USE], ["branchId", "type"]);
    });

    test("a bank account saves with last4; type and group come from moneyKind; no systemKey, no balance", async () => {
        const doc = await Account.create(money({ last4: " 1234 " }));
        const r = await raw(Account, doc._id);
        assert.equal(r.type, "asset");
        assert.equal(r.group, "bank");
        assert.equal(r.last4, "1234");
        assert.equal(r.isSystem, false);
        assert.equal(r.isActive, true);
        assert.equal(r.branchId, null); // HO
        assert.equal("systemKey" in r, false);
        assert.equal("balance" in r, false);
        assert.ok(r.createdAt instanceof Date);
    });

    test("moneyKind decides the group (wallets, other) and overrides a typed type/group", async () => {
        for (const [kind, group] of [["cash", "cash"], ["jazzcash", "wallet"], ["easypaisa", "wallet"], ["other", "other"]]) {
            const doc = await Account.create(money({ moneyKind: kind, type: "liability", group: "sales" }));
            assert.equal(doc.group, group, kind);
            assert.equal(doc.type, "asset", kind);
            assert.equal(moneyGroupFor(kind), group);
        }
    });

    test("last4 must be exactly 4 digits; never a full number", async () => {
        for (const bad of ["123", "12345", "12a4", "1234567890123456", "PK36SCBL0000001123456702", "-123"]) {
            await assert.rejects(Account.create(money({ last4: bad })), /last4/, bad);
        }
        const empty = await Account.create(money({ last4: "" }));
        assert.equal(empty.last4, null);
        const num = await Account.create(money({ last4: 4321 }));
        assert.equal(num.last4, "4321");
    });

    test("last4 is not allowed on cash or on non-money accounts", async () => {
        await assert.rejects(Account.create(money({ moneyKind: "cash", last4: "1234" })), /last4/);
        await assert.rejects(Account.create({
            organizationId: oid(), code: "1200", name: "Customer dues", type: "asset", group: "receivable", last4: "1234",
        }), /last4/);
    });

    test("bad enums and missing kind are rejected", async () => {
        await assert.rejects(Account.create(money({ moneyKind: "paypal" })), /moneyKind/);
        await assert.rejects(Account.create(money({ moneyKind: null })), /moneyKind/);
        await assert.rejects(Account.create({ organizationId: oid(), code: "X", name: "X", type: "asset", group: "piggy" }), /group/);
        await assert.rejects(Account.create({ organizationId: oid(), code: "X", name: "X", type: "assets", group: "other" }), /type/);
        await assert.rejects(Account.create({ organizationId: oid(), code: "X", name: "X", group: "other" }), /type/);
        // A non-money account (Phase 2 chart) needs type + group and no moneyKind.
        await assert.rejects(Account.create({
            organizationId: oid(), code: "X", name: "X", type: "asset", group: "receivable", moneyKind: "bank",
        }), /moneyKind/);
        const ar = await Account.create({ organizationId: oid(), code: "1200", name: "Customer dues", type: "asset", group: "receivable" });
        assert.equal(ar.isMoney, false);
        assert.equal(ar.moneyKind, null);
    });

    test("required fields, trimming and lengths", async () => {
        await assert.rejects(Account.create(money({ code: "  " })), /code/);
        await assert.rejects(Account.create(money({ name: "" })), /name/);
        await assert.rejects(Account.create(money({ name: "x".repeat(81) })), /name/);
        await assert.rejects(Account.create(money({ organizationId: undefined })), /organizationId/);
        const d = await Account.create(money({ code: " B-7 ", name: "  JazzCash shop  ", moneyKind: "jazzcash" }));
        assert.equal(d.code, "B-7");
        assert.equal(d.name, "JazzCash shop");
    });
});

describe("drawer helper", () => {
    test("drawerAccountDoc is a complete, valid system cash account", async () => {
        const organizationId = oid();
        const branchId = oid();
        const doc = drawerAccountDoc({ organizationId, branchId, branchName: " Saddar " });
        assert.equal(doc.systemKey, `drawer:${branchId}`);
        assert.equal(doc.systemKey, drawerSystemKey(branchId));
        assert.ok(isDrawerKey(doc.systemKey));
        assert.ok(!isDrawerKey("ar") && !isDrawerKey(undefined));
        assert.equal(doc.code, `DRAWER-${branchId}`);
        assert.equal(doc.name, "Cash drawer (Saddar)");
        assert.equal(doc.moneyKind, "cash");
        assert.equal(doc.group, "cash");
        assert.equal(doc.type, "asset");
        assert.equal(doc.isSystem, true);
        assert.equal(doc.isMoney, true);
        assert.equal(String(doc.branchId), String(branchId));
        // valid without any hook (bulkWrite skips middleware)
        await new Account(doc).validate();
        assert.equal(drawerAccountDoc({ organizationId, branchId }).name, "Cash drawer");
        assert.ok(drawerAccountDoc({ organizationId, branchId, branchName: "x".repeat(200) }).name.length <= 80);
    });

    test("default placement: bank at HO, wallets and other at the branch", () => {
        const b = oid();
        assert.equal(defaultMoneyBranchId("bank", b), null);
        for (const k of ["jazzcash", "easypaisa", "other", "cash"]) assert.equal(defaultMoneyBranchId(k, b), b);
        assert.equal(defaultMoneyBranchId("jazzcash", undefined), null);
    });
});

describe("unique keys", () => {
    test("one drawer per branch per org; another org may reuse the key", async () => {
        const organizationId = oid();
        const branchId = oid();
        await Account.create(drawerAccountDoc({ organizationId, branchId }));
        await assert.rejects(
            Account.create({ ...drawerAccountDoc({ organizationId, branchId }), code: "OTHER-CODE" }),
            (err) => err.code === 11000 && /systemKey/.test(err.message),
        );
        await Account.create(drawerAccountDoc({ organizationId: oid(), branchId }));
    });

    test("many user accounts without systemKey (null is stored as absent)", async () => {
        const organizationId = oid();
        const a = await Account.create(money({ organizationId, systemKey: null }));
        const b = await Account.create(money({ organizationId, systemKey: "" }));
        const c = await Account.create(money({ organizationId }));
        for (const d of [a, b, c]) assert.equal("systemKey" in await raw(Account, d._id), false);
    });

    test("code is unique per org", async () => {
        const organizationId = oid();
        await Account.create(money({ organizationId, code: "BANK-1" }));
        await assert.rejects(Account.create(money({ organizationId, code: "BANK-1" })), (e) => e.code === 11000);
        await Account.create(money({ code: "BANK-1" }));
    });

    test("systemKey, isSystem and isMoney are immutable", async () => {
        const organizationId = oid();
        const d = await Account.create(drawerAccountDoc({ organizationId, branchId: oid() }));
        const key = d.systemKey;
        d.systemKey = "hacked";
        d.isSystem = false;
        d.isMoney = false;
        d.name = "Renamed drawer";
        await d.save();
        const r = await raw(Account, d._id);
        assert.equal(r.systemKey, key);
        assert.equal(r.isSystem, true);
        assert.equal(r.isMoney, true);
        assert.equal(r.name, "Renamed drawer");
        await Account.updateOne({ _id: d._id }, { $set: { systemKey: "x", isMoney: false } });
        const r2 = await raw(Account, d._id);
        assert.equal(r2.systemKey, key);
        assert.equal(r2.isMoney, true);
    });
});

describe("first-use lock (hook point; enforced from Phase 2)", () => {
    test("a user account can move branch in Phase 1 (no journal lines yet)", async () => {
        const d = await Account.create(money({ moneyKind: "jazzcash", branchId: oid() }));
        d.branchId = null;
        await d.save();
        assert.equal((await raw(Account, d._id)).branchId, null);
    });

    test("once hasJournalLines says yes, branchId/type cannot change on save", async () => {
        const original = Account.hasJournalLines;
        Account.hasJournalLines = async () => true;
        try {
            const d = await Account.create(money({ moneyKind: "easypaisa", branchId: oid() }));
            d.branchId = oid();
            await assert.rejects(d.save(), (e) => e.status === 409 && e.field === "branchId");
            const ar = await Account.create({ organizationId: oid(), code: "1200", name: "AR", type: "asset", group: "receivable" });
            ar.type = "liability";
            await assert.rejects(ar.save(), (e) => e.status === 409 && e.field === "type");
            // other edits still work
            ar.type = "asset";
            ar.name = "Customer dues";
            await ar.save();
        } finally {
            Account.hasJournalLines = original;
        }
    });

    test("a system drawer never moves", async () => {
        const d = await Account.create(drawerAccountDoc({ organizationId: oid(), branchId: oid() }));
        d.branchId = oid();
        await assert.rejects(d.save(), (e) => e.status === 409 && e.code === "BUSINESS_RULE");
    });

    test("update queries cannot touch branchId/type; other fields are fine; replace is blocked", async () => {
        const d = await Account.create(money({ moneyKind: "jazzcash", branchId: oid() }));
        const f = { _id: d._id };
        for (const op of [
            () => Account.updateOne(f, { $set: { branchId: null } }),
            () => Account.updateOne(f, { branchId: null }),
            () => Account.updateMany(f, { $unset: { branchId: 1 } }),
            () => Account.findOneAndUpdate(f, { $set: { type: "liability" } }),
        ]) await assert.rejects(op(), /first-use lock/);
        await assert.rejects(Account.replaceOne(f, money()), /cannot be replaced/);
        await assert.rejects(Account.findOneAndReplace(f, money()), /cannot be replaced/);
        await Account.updateOne(f, { $set: { name: "JC 0300", isActive: false, last4: "9876" } });
        const r = await raw(Account, d._id);
        assert.equal(r.name, "JC 0300");
        assert.equal(r.isActive, false);
        assert.equal(String(r.branchId), String(d.branchId));
    });
});

describe("explain(): the new indexes serve the planned lookups", () => {
    const organizationId = oid();
    const branchA = oid();
    const branchB = oid();

    before(async () => {
        const docs = [drawerAccountDoc({ organizationId, branchId: branchA }), drawerAccountDoc({ organizationId, branchId: branchB })];
        for (let i = 0; i < 30; i += 1) docs.push(money({ organizationId, moneyKind: i % 2 ? "jazzcash" : "bank", branchId: i % 3 ? branchA : null }));
        for (let i = 0; i < 30; i += 1) docs.push({ organizationId, code: `C-${i}`, name: `Chart ${i}`, type: "expense", group: "expense" });
        await Account.insertMany(docs);
    });

    const winning = (ex) => JSON.stringify(ex.queryPlanner.winningPlan);

    test("drawer lookup by systemKey uses the partial unique index", async () => {
        const ex = await Account.find({ organizationId, systemKey: drawerSystemKey(branchA) }).explain("executionStats");
        assert.match(winning(ex), /organizationId_1_systemKey_1/);
        assert.equal(ex.executionStats.totalDocsExamined, 1);
    });

    test("backfill's existing-drawer read ($in on org and key) uses it too", async () => {
        const ex = await Account.find({
            organizationId: { $in: [organizationId] },
            systemKey: { $in: [drawerSystemKey(branchA), drawerSystemKey(branchB)] },
        }).explain("executionStats");
        assert.match(winning(ex), /organizationId_1_systemKey_1/);
        assert.equal(ex.executionStats.totalDocsExamined, 2);
    });

    test("money accounts a branch may use come from the { organizationId, isMoney, branchId } index", async () => {
        const ex = await Account.find({ organizationId, isMoney: true, branchId: { $in: [branchA, null] }, isActive: true })
            .explain("executionStats");
        assert.match(winning(ex), /organizationId_1_isMoney_1_branchId_1/);
        const st = ex.executionStats;
        assert.equal(st.nReturned, 1 + 30); // drawer A + all 30 user money accounts (branch A or HO)
        assert.equal(st.totalDocsExamined, st.nReturned); // no chart rows, no branch-B drawer
    });
});

describe("optional money-account fields on source collections", () => {
    const org = oid();
    const branch = oid();
    const acc = oid();

    const saleDoc = (extra = {}) => ({
        organizationId: org, branchId: branch, paymentType: "cash", createdBy: user,
        items: [{ itemId: oid(), itemName: "Soap", quantity: 1, sellingPrice: 100, costPriceAtSale: 60, lineTotal: 100 }],
        subtotal: 100, totalAmount: 100, amountPaid: 100, ...extra,
    });
    const returnDoc = (extra = {}) => ({
        organizationId: org, branchId: branch, saleId: oid(), paymentType: "cash",
        items: [{ itemId: oid(), itemName: "Soap", saleLineId: oid(), quantity: 1, sellingPrice: 100, grossAmount: 100, refundAmount: 100, costValue: 60 }],
        subtotal: 100, totalRefund: 100, totalCost: 60, cashRefund: 100, createdBy: user, ...extra,
    });
    const batchDoc = (extra = {}) => ({
        organizationId: org, branchId: branch, itemId: oid(), batchNumber: `b-${oid()}`, costPrice: 10,
        initialQuantity: 5, remainingQuantity: 5, createdBy: user, ...extra,
    });
    const expenseDoc = (extra = {}) => ({ organizationId: org, branchId: branch, category: "misc", amount: 50, createdBy: user, ...extra });
    const ledgerDoc = (extra = {}) => ({
        organizationId: org, branchId: branch, customerId: oid(), type: "payment", amount: 10, balanceAfter: 0, createdBy: user, ...extra,
    });
    const supplierDoc = (extra = {}) => ({
        organizationId: org, supplierId: oid(), branchId: branch, type: "payment", amount: 10, balanceAfter: 0, createdBy: user, ...extra,
    });

    const cases = [
        ["Sale", Sale, saleDoc, ["moneyAccountId", "moneyAccountFallback"], { moneyAccountId: acc, moneyAccountFallback: true }],
        ["SaleReturn", SaleReturn, returnDoc, ["refundAccountId"], { refundAccountId: acc }],
        ["StockBatch", StockBatch, batchDoc, ["paidFromAccountId"], { paidFromAccountId: acc }],
        ["Expense", Expense, expenseDoc, ["moneyAccountId"], { moneyAccountId: acc }],
        ["LedgerEntry", LedgerEntry, ledgerDoc, ["moneyAccountId"], { moneyAccountId: acc }],
        ["SupplierLedger", SupplierLedger, supplierDoc, ["moneyAccountId"], { moneyAccountId: acc }],
    ];

    for (const [name, model, make, fields, values] of cases) {
        test(`${name}: absent by default (no defaults), stored when given`, async () => {
            const plain = await model.create(make());
            const r0 = await raw(model, plain._id);
            for (const f of fields) assert.equal(f in r0, false, `${name}.${f} must not default`);
            const withAcc = await model.create(make(values));
            const r1 = await raw(model, withAcc._id);
            for (const f of fields) assert.equal(String(r1[f]), String(values[f]), `${name}.${f}`);
        });
    }

    test("Sale.moneyAccountFallback is a boolean; a bad id is rejected", async () => {
        await assert.rejects(Sale.create(saleDoc({ moneyAccountId: "not-an-id" })), /moneyAccountId/);
        await assert.rejects(Expense.create(expenseDoc({ moneyAccountId: "nope" })), /moneyAccountId/);
    });

    test("SalaryPayment.payments[].moneyAccountId: absent by default, stored per payout", async () => {
        const doc = await SalaryPayment.create({
            organizationId: org, branchId: branch, employeeId: oid(), month: "2026-12", amount: 300, createdBy: user,
            payments: [
                { amount: 100, paidAt: new Date(), branchId: branch, createdBy: user },
                { amount: 200, paidAt: new Date(), branchId: branch, createdBy: user, moneyAccountId: acc },
            ],
        });
        const r = await raw(SalaryPayment, doc._id);
        assert.equal("moneyAccountId" in r.payments[0], false);
        assert.equal(String(r.payments[1].moneyAccountId), String(acc));
        assert.equal("moneyAccountId" in r, false);
    });

    test("LedgerEntry stays immutable with moneyAccountId (set at create only)", async () => {
        const doc = await LedgerEntry.create(ledgerDoc({ moneyAccountId: acc }));
        const f = { _id: doc._id };
        for (const op of [
            () => LedgerEntry.updateOne(f, { $set: { moneyAccountId: oid() } }),
            () => LedgerEntry.updateMany(f, { $unset: { moneyAccountId: 1 } }),
            () => LedgerEntry.findOneAndUpdate(f, { $set: { moneyAccountId: null } }),
            () => LedgerEntry.deleteOne(f),
            () => LedgerEntry.deleteMany(f),
            () => LedgerEntry.findOneAndDelete(f),
        ]) await assert.rejects(op(), /immutable/);
        assert.equal(String((await raw(LedgerEntry, doc._id)).moneyAccountId), String(acc));
    });

    test("SupplierLedger stays immutable with moneyAccountId (incl. save on an existing doc)", async () => {
        const doc = await SupplierLedger.create(supplierDoc({ moneyAccountId: acc }));
        const f = { _id: doc._id };
        for (const op of [
            () => SupplierLedger.updateOne(f, { $set: { moneyAccountId: oid() } }),
            () => SupplierLedger.updateMany(f, { $unset: { moneyAccountId: 1 } }),
            () => SupplierLedger.findOneAndUpdate(f, { $set: { moneyAccountId: null } }),
            () => SupplierLedger.replaceOne(f, {}),
            () => SupplierLedger.deleteOne(f),
            async () => { const d = await SupplierLedger.findById(doc._id); d.moneyAccountId = oid(); await d.save(); },
        ]) await assert.rejects(op(), /immutable/);
        assert.equal(String((await raw(SupplierLedger, doc._id)).moneyAccountId), String(acc));
    });

    test("old documents (inserted raw) read back without the fields", async () => {
        const { insertedId } = await Sale.collection.insertOne({ ...saleDoc(), createdAt: new Date(), updatedAt: new Date() });
        const s = await Sale.findById(insertedId).lean();
        assert.equal(s.moneyAccountId, undefined);
        assert.equal(s.moneyAccountFallback, undefined);
    });
});

describe("backfill:money-accounts", () => {
    const NOW = new Date("2026-12-16T06:00:00.000Z");

    beforeEach(async () => {
        await Branch.collection.deleteMany({});
        await Account.collection.deleteMany({});
    });

    test("planner (pure): one upsert per branch without a drawer; existing and duplicates skipped", () => {
        const orgA = oid();
        const orgB = oid();
        const b1 = { _id: oid(), organizationId: orgA, name: "Main", isActive: true };
        const b2 = { _id: oid(), organizationId: orgA, name: "Old shop", isActive: false };
        const b3 = { _id: oid(), organizationId: orgB, name: "Main" };
        const existing = [{ organizationId: orgA, systemKey: drawerSystemKey(b1._id) }];
        // a drawer key of b3 under ANOTHER org does not count
        existing.push({ organizationId: orgA, systemKey: drawerSystemKey(b3._id) });

        const plan = planMoneyAccountBackfill([b1, b2, b3, b2], existing, NOW);
        assert.equal(plan.unchanged, 1);
        assert.equal(plan.ops.length, 2);
        assert.deepEqual(plan.create.map((c) => [String(c.branchId), c.isActive]), [[String(b2._id), false], [String(b3._id), true]]);
        assert.equal(plan.create[0].name, "Cash drawer (Old shop)");

        const op = plan.ops[1].updateOne;
        assert.deepEqual(op.filter, { organizationId: orgB, systemKey: drawerSystemKey(b3._id) });
        assert.equal(op.upsert, true);
        assert.equal(op.timestamps, false);
        assert.deepEqual(Object.keys(op.update), ["$setOnInsert"]);
        const set = op.update.$setOnInsert;
        assert.equal(set.isSystem, true);
        assert.equal(set.moneyKind, "cash");
        assert.equal(String(set.branchId), String(b3._id));
        assert.equal(set.createdAt, NOW);

        assert.deepEqual(planMoneyAccountBackfill([], [], NOW), { ops: [], create: [], unchanged: 0 });
    });

    test("dry run writes nothing; real run creates; re-run and dry run again change nothing", async () => {
        const org1 = oid();
        const org2 = oid();
        const [main1, closed1, main2] = await Branch.create([
            { organizationId: org1, name: "Main" },
            { organizationId: org1, name: "Closed", isActive: false },
            { organizationId: org2, name: "Main" },
        ]);
        // main1 already has its drawer (e.g. created by createBranch after deploy), renamed by the owner
        await Account.create({ ...drawerAccountDoc({ organizationId: org1, branchId: main1._id }), name: "Galla" });
        // a user account must not be touched either
        await Account.create(money({ organizationId: org1, code: "BANK-1" }));

        const dry = await backfillMoneyAccounts({ dryRun: true, now: NOW });
        assert.equal(dry.total, 3);
        assert.equal(dry.unchanged, 1);
        assert.equal(dry.create.length, 2);
        assert.equal(dry.result, null);
        assert.equal(await Account.countDocuments({}), 2);

        const real = await backfillMoneyAccounts({ now: NOW });
        assert.equal(real.result.upsertedCount, 2);
        assert.equal(real.result.modifiedCount, 0);
        assert.equal(await Account.countDocuments({}), 4);

        for (const b of [closed1, main2]) {
            const r = await Account.collection.findOne({ organizationId: b.organizationId, systemKey: drawerSystemKey(b._id) });
            assert.ok(r, `drawer of ${b.name}`);
            assert.equal(String(r.branchId), String(b._id));
            assert.equal(r.isSystem, true);
            assert.equal(r.isMoney, true);
            assert.equal(r.type, "asset");
            assert.equal(r.group, "cash");
            assert.equal(r.isActive, true);
            assert.equal(r.last4, null);
            assert.equal(r.createdBy, null);
            assert.equal(r.createdAt.toISOString(), NOW.toISOString());
            assert.equal(r.updatedAt.toISOString(), NOW.toISOString());
            // what was written is a valid Account
            await Account.hydrate(r).validate();
        }
        const kept = await Account.collection.findOne({ systemKey: drawerSystemKey(main1._id) });
        assert.equal(kept.name, "Galla");
        const before = await Account.find({}).lean();

        const again = await backfillMoneyAccounts({ now: new Date() });
        assert.equal(again.create.length, 0);
        assert.equal(again.unchanged, 3);
        assert.equal(again.ops.length, 0);
        assert.equal(again.result, null); // no write at all
        const dryAgain = await backfillMoneyAccounts({ dryRun: true });
        assert.equal(dryAgain.create.length, 0);
        assert.deepEqual(await Account.find({}).lean(), before);
    });

    test("forced re-apply of the same upserts is a no-op (idempotent writes)", async () => {
        const b = await Branch.create({ organizationId: oid(), name: "Main" });
        const { ops } = planMoneyAccountBackfill([b.toObject()], [], NOW);
        await Account.bulkWrite(ops, { ordered: false });
        const first = await Account.collection.findOne({});
        const res = await Account.bulkWrite(ops, { ordered: false });
        assert.equal(res.upsertedCount, 0);
        assert.equal(res.modifiedCount, 0);
        assert.equal(res.matchedCount, 1);
        assert.deepEqual(await Account.collection.findOne({}), first);
        assert.equal(await Account.countDocuments({}), 1);
    });

    test("no branches: nothing read from accounts, nothing written", async () => {
        const out = await backfillMoneyAccounts();
        assert.deepEqual({ total: out.total, ops: out.ops.length, result: out.result }, { total: 0, ops: 0, result: null });
    });

    test("projection is small and the remote guard recognises local targets", () => {
        assert.deepEqual(Object.keys(BRANCH_PROJECTION).sort(), ["isActive", "name", "organizationId"]);
        assert.equal(describeTarget("mongodb://127.0.0.1:27017/dukaan").isLocal, true);
        assert.equal(describeTarget("mongodb+srv://u:p@cluster.example.net/dukaan").isLocal, false);
    });
});

// Last: drops the Account collection to look like production before this release.
describe("migrate:indexes plan on a database built before this release", () => {
    test("Account is in INDEX_MODELS once", () => {
        assert.ok(INDEX_MODELS.includes(Account));
        assert.equal(new Set(INDEX_MODELS).size, INDEX_MODELS.length);
    });

    test("schema indexes are exactly the three planned ones", () => {
        assert.deepEqual(Account.schema.indexes(), [
            [{ organizationId: 1, code: 1 }, { unique: true }],
            [{ organizationId: 1, systemKey: 1 }, { unique: true, partialFilterExpression: { systemKey: { $exists: true } } }],
            [{ organizationId: 1, isMoney: 1, branchId: 1 }, {}],
        ]);
    });

    test("dry-run: only Account creates (3), nothing dropped; the real run is then stable", async () => {
        await Account.collection.drop();

        const plan = await indexPlan();
        const toCreate = plan.flatMap((p) => p.toCreate.map((spec) => ({ model: p.model, spec })));
        const toDrop = plan.flatMap((p) => p.toDrop.map((name) => ({ model: p.model, name })));
        assert.deepEqual(toDrop, [], "nothing to drop");
        assert.ok(toCreate.every((c) => c.model === "Account"), JSON.stringify(toCreate));
        const keys = toCreate.map((c) => (Array.isArray(c.spec) ? c.spec[0] : c.spec));
        assert.deepEqual(keys, [
            { organizationId: 1, code: 1 },
            { organizationId: 1, systemKey: 1 },
            { organizationId: 1, isMoney: 1, branchId: 1 },
        ]);

        const dropped = await Account.syncIndexes();
        assert.deepEqual(dropped, []);
        const names = (await Account.collection.indexes()).map((i) => i.name).sort();
        assert.deepEqual(names, [
            "_id_", "organizationId_1_code_1", "organizationId_1_isMoney_1_branchId_1", "organizationId_1_systemKey_1",
        ]);
        for (const p of await indexPlan()) {
            assert.deepEqual({ toCreate: p.toCreate, toDrop: p.toDrop }, { toCreate: [], toDrop: [] }, p.model);
        }
    });
});
