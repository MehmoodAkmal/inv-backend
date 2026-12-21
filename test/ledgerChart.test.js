// General ledger step 2a: the preset chart, ensureChart, systemAccounts and
// the lazy drawer upsert of accountIdFor. In-memory replica set only.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch } from "./helpers.js";
import Account, { drawerSystemKey } from "../src/Schemas/account.js";
import { EXPENSE_CATEGORIES } from "../src/Schemas/expense.js";
import { runInTransaction } from "../src/utils/transaction.js";
import {
    PRESET_CHART, ensureChart, systemAccounts, accountIdFor, normalSide, expenseCategoriesWithoutPreset,
} from "../src/services/ledger/chart.js";
import { expenseAccountKey } from "../src/services/ledger/rules.js";
import { LedgerRuleError } from "../src/services/ledger/errors.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

describe("PRESET_CHART", () => {
    test("every plan account is present with a unique code and key, in English and Urdu", () => {
        assert.equal(new Set(PRESET_CHART.map((r) => r.code)).size, PRESET_CHART.length);
        assert.equal(new Set(PRESET_CHART.map((r) => r.systemKey)).size, PRESET_CHART.length);
        for (const key of ["cash_with_owner", "ar", "inventory", "stock_in_transit", "ho_account", "ap", "owner_capital",
            "drawings", "opening_balance_equity", "sales", "discounts_given", "sales_returns", "cogs",
            "stock_differences", "cash_short_over", "expense:salary"]) {
            assert.ok(PRESET_CHART.some((r) => r.systemKey === key), key);
        }
        for (const row of PRESET_CHART) {
            assert.ok(row.name && row.nameUr, row.systemKey);
        }
        assert.equal(PRESET_CHART.length, 30);
        assert.ok(PRESET_CHART.some((r) => r.systemKey === "bad_debts" && r.code === "6400" && r.type === "expense" && r.group === "expense"));
        for (const key of ["fixed_assets", "accrued_expenses", "loans_payable", "other_income", "bank_charges", "depreciation", "adjustments_expense"]) {
            assert.ok(PRESET_CHART.some((r) => r.systemKey === key), key);
        }
    });

    test("every expense category has a preset account", () => {
        assert.deepEqual(expenseCategoriesWithoutPreset(), []);
        for (const category of EXPENSE_CATEGORIES) {
            const row = PRESET_CHART.find((r) => r.systemKey === expenseAccountKey(category));
            assert.ok(row, category);
            assert.equal(row.type, "expense");
            assert.equal(row.group, "expense");
        }
    });

    test("normal side: assets, expenses and contra-sales are debit-normal", () => {
        const side = (key) => normalSide(PRESET_CHART.find((r) => r.systemKey === key));
        for (const key of ["ar", "inventory", "ho_account", "cogs", "expense:rent", "discounts_given", "sales_returns"]) {
            assert.equal(side(key), "debit", key);
        }
        for (const key of ["ap", "owner_capital", "opening_balance_equity", "sales"]) assert.equal(side(key), "credit", key);
    });
});

describe("ensureChart", () => {
    test("creates the chart and a drawer per active branch; running it again changes nothing", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        const ids = await runInTransaction((session) => ensureChart(ctx.org._id, session));
        const rows = await Account.find({ organizationId: ctx.org._id }).lean();
        assert.equal(rows.length, PRESET_CHART.length + 2);
        assert.ok(ids[drawerSystemKey(ctx.branch._id)] && ids[drawerSystemKey(b2._id)]);

        const cow = rows.find((r) => r.systemKey === "cash_with_owner");
        assert.equal(cow.isMoney, true);
        assert.equal(cow.moneyKind, "cash");
        assert.equal(cow.isSystem, true);
        assert.equal(cow.branchId, null);
        assert.equal(cow.code, "1010");
        const ar = rows.find((r) => r.systemKey === "ar");
        assert.equal(ar.isMoney, false);
        assert.equal(ar.moneyKind, null);

        const again = await runInTransaction((session) => ensureChart(ctx.org._id, session));
        assert.deepEqual(Object.fromEntries(Object.entries(again).map(([k, v]) => [k, String(v)])),
            Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, String(v)])));
        const after2 = await Account.find({ organizationId: ctx.org._id }).lean();
        assert.equal(after2.length, rows.length);
        // $setOnInsert only: an existing account is never touched.
        const ar2 = after2.find((r) => r.systemKey === "ar");
        assert.equal(String(ar2.updatedAt), String(ar.updatedAt));
    });

    test("an inactive branch gets no drawer; another org is untouched", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const off = await addBranch(ctx, "Closed");
        off.isActive = false;
        await off.save();
        await runInTransaction((session) => ensureChart(ctx.org._id, session));
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id, systemKey: drawerSystemKey(off._id) }), 0);
        assert.equal(await Account.countDocuments({ organizationId: other.org._id }), 0);
    });
});

describe("systemAccounts and accountIdFor", () => {
    test("systemAccounts maps systemKey to _id; a rolled-back upsert is never cached", async () => {
        const ctx = await seedOrg();
        await runInTransaction((session) => ensureChart(ctx.org._id, session));
        const map = await systemAccounts(ctx.org._id);
        assert.equal(map.size, PRESET_CHART.length + 1);
        assert.ok(map.get("ar"));

        // A new branch: its drawer is missing, accountIdFor upserts it in-session.
        const b2 = await addBranch(ctx, "Gulshan");
        const key = drawerSystemKey(b2._id);
        assert.equal(map.get(key), undefined);
        await assert.rejects(runInTransaction(async (session) => {
            const id = await accountIdFor(session, ctx.org._id, key);
            assert.ok(id);
            throw new Error("roll back");
        }), /roll back/);
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id, systemKey: key }), 0);
        assert.equal((await systemAccounts(ctx.org._id)).get(key), undefined);

        const id = await runInTransaction((session) => accountIdFor(session, ctx.org._id, key));
        const drawer = await Account.findOne({ organizationId: ctx.org._id, systemKey: key }).lean();
        assert.equal(String(drawer._id), String(id));
        assert.equal(drawer.isMoney, true);
        // Next call: a miss in the old cache, found by the refresh, no second drawer.
        const id2 = await runInTransaction((session) => accountIdFor(session, ctx.org._id, key));
        assert.equal(String(id2), String(id));
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id, systemKey: key }), 1);
    });

    test("a missing preset is created on a miss; an unknown key is a LedgerRuleError", async () => {
        const ctx = await seedOrg();
        const id = await runInTransaction((session) => accountIdFor(session, ctx.org._id, "expense:rent"));
        const row = await Account.findOne({ organizationId: ctx.org._id, systemKey: "expense:rent" }).lean();
        assert.equal(String(row._id), String(id));
        await assert.rejects(
            runInTransaction((session) => accountIdFor(session, ctx.org._id, "nope")),
            (err) => err instanceof LedgerRuleError,
        );
    });
});
