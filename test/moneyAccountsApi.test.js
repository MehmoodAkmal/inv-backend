// General ledger Phase 1 (Backend): money accounts API, resolveMoneyAccount,
// the optional money-account field on the 7 money endpoints (saved inside the
// existing transaction, unchanged by an idempotent replay), and the cash
// drawer made with every new branch.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, addBranch, staffUser } from "./helpers.js";
import { M, id, line, cash } from "./reportFixtures.js";
import Account, { drawerSystemKey } from "../src/Schemas/account.js";
import { resolveMoneyAccount, ensureDrawer } from "../src/services/moneyAccountService.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let keyN = 0;
const key = () => ({ "Idempotency-Key": `money-acc-${Date.now()}-${++keyN}` });
const oid = (x) => new mongoose.Types.ObjectId(id(x));
const raw = (model, _id) => M(model).collection.findOne({ _id: oid(_id) });

async function addAccount(ctx, body) {
    const res = await ctx.api.post("/money-accounts", body);
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}

/** An org with a second branch, a JazzCash at the main branch, a bank at HO, one at branch 2 and an inactive one. */
async function setup() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second Branch");
    const jazz = await addAccount(ctx, { name: "JazzCash 0300", moneyKind: "jazzcash", branchId: id(ctx.branch), last4: "4567" });
    const bank = await addAccount(ctx, { name: "Meezan", moneyKind: "bank", branchId: null, last4: "1234" });
    const other = await addAccount(ctx, { name: "Easypaisa B2", moneyKind: "easypaisa", branchId: id(b2) });
    const off = await addAccount(ctx, { name: "Old wallet", moneyKind: "other", branchId: id(ctx.branch) });
    await M("Account").updateOne({ _id: oid(off) }, { $set: { isActive: false } });
    return { ctx, b2, jazz, bank, other, off };
}

describe("resolveMoneyAccount", () => {
    test("valid branch account and valid Head office account; nothing or the drawer → null", async () => {
        const { ctx, jazz, bank } = await setup();
        const base = { organizationId: ctx.org._id, branchId: ctx.branch._id };
        assert.equal(String((await resolveMoneyAccount({ ...base, accountId: id(jazz) })).moneyAccountId), id(jazz));
        assert.equal(String((await resolveMoneyAccount({ ...base, accountId: id(bank) })).moneyAccountId), id(bank));
        assert.deepEqual(await resolveMoneyAccount({ ...base, accountId: null }), { moneyAccountId: null, fallback: false, branchId: base.branchId });
        const drawer = await ensureDrawer(ctx.branch._id);
        assert.deepEqual(await resolveMoneyAccount({ ...base, accountId: id(drawer) }), { moneyAccountId: null, fallback: false, branchId: base.branchId });
    });

    test("another branch's account, an inactive one, a missing or foreign one → 400 BUSINESS_RULE online", async () => {
        const { ctx, other, off, b2 } = await setup();
        const foreign = await seedOrg();
        const theirs = await addAccount(foreign, { name: "Their bank", moneyKind: "bank" });
        const drawer2 = await ensureDrawer(b2._id);
        const base = { organizationId: ctx.org._id, branchId: ctx.branch._id };
        for (const [acc, msg] of [
            [id(other), /another branch/], [id(drawer2), /another branch/], [id(off), /turned off/],
            [id(theirs), /not found/], [String(new mongoose.Types.ObjectId()), /not found/], ["nope", /not found/],
        ]) {
            await assert.rejects(resolveMoneyAccount({ ...base, accountId: acc }), (err) => {
                assert.equal(err.status, 400);
                assert.equal(err.code, "BUSINESS_RULE");
                assert.equal(err.field, "moneyAccountId");
                assert.match(err.message, msg);
                return true;
            });
        }
        await assert.rejects(resolveMoneyAccount({ ...base, accountId: id(off), field: "refundAccountId" }),
            (err) => err.field === "refundAccountId");
    });

    test("offline: an invalid account is never refused, it falls back to the drawer", async () => {
        const { ctx, other, off } = await setup();
        const base = { organizationId: ctx.org._id, branchId: ctx.branch._id, offline: true };
        for (const acc of [id(other), id(off), "garbage", String(new mongoose.Types.ObjectId())]) {
            assert.deepEqual(await resolveMoneyAccount({ ...base, accountId: acc }), { moneyAccountId: null, fallback: true, branchId: base.branchId });
        }
    });
});

describe("money accounts API", () => {
    test("owner: create, list all (branch + Head office, drawers made), rename, last4, move, turn off", async () => {
        const { ctx, b2, jazz, bank } = await setup();
        assert.equal(jazz.group, "wallet");
        assert.equal(jazz.last4, "4567");
        assert.equal(jazz.isDrawer, false);
        assert.equal(bank.branchId, null);

        const all = await ctx.api.get("/money-accounts/all");
        assert.equal(all.status, 200);
        const drawers = all.body.data.filter((a) => a.isDrawer);
        assert.deepEqual(drawers.map((d) => d.branchId).sort(), [id(ctx.branch), id(b2)].sort());
        assert.equal(all.body.data.find((a) => a._id === id(jazz)).branchName, "Main Branch");
        assert.equal(all.body.data.find((a) => a._id === id(bank)).branchName, null);
        assert.ok(all.body.data.some((a) => a.isActive === false), "inactive accounts are listed for the owner");
        for (const a of all.body.data) assert.equal("balance" in a, false);

        const ren = await ctx.api.put(`/money-accounts/${id(jazz)}`, { name: "JazzCash shop", last4: "" });
        assert.equal(ren.status, 200, ren.body.message);
        assert.equal(ren.body.data.name, "JazzCash shop");
        assert.equal(ren.body.data.last4, null);

        const moved = await ctx.api.put(`/money-accounts/${id(jazz)}`, { branchId: null });
        assert.equal(moved.status, 200, moved.body.message);
        assert.equal(moved.body.data.branchId, null);
        const back = await ctx.api.put(`/money-accounts/${id(jazz)}`, { branchId: id(b2) });
        assert.equal(back.body.data.branchId, id(b2));

        const offRes = await ctx.api.delete(`/money-accounts/${id(bank)}`);
        assert.equal(offRes.status, 200, offRes.body.message);
        assert.equal(offRes.body.data.isActive, false);
        assert.equal((await ctx.api.delete(`/money-accounts/${id(bank)}`)).status, 400);
        const on = await ctx.api.put(`/money-accounts/${id(bank)}`, { isActive: true });
        assert.equal(on.body.data.isActive, true);
    });

    test("validation: kind, name, last4 rules (cash has none), unknown branch", async () => {
        const ctx = await seedOrg();
        let res = await ctx.api.post("/money-accounts", { name: "X", moneyKind: "crypto" });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.ok(res.body.errors.moneyKind);
        assert.ok(res.body.errors.name);

        res = await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", last4: "12345678" });
        assert.equal(res.status, 400);
        assert.match(res.body.errors.last4, /exactly 4 digits/);

        res = await ctx.api.post("/money-accounts", { name: "Cash with owner", moneyKind: "cash", last4: "1234" });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.last4);

        res = await ctx.api.post("/money-accounts", { name: "Cash with owner", moneyKind: "cash" });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.branchId, null);

        res = await ctx.api.put(`/money-accounts/${res.body.data._id}`, { last4: "1234" });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.last4);

        res = await ctx.api.post("/money-accounts", { name: "Wallet", moneyKind: "jazzcash", branchId: String(new mongoose.Types.ObjectId()) });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.branchId);

        assert.equal((await ctx.api.put(`/money-accounts/${String(new mongoose.Types.ObjectId())}`, { name: "Zz" })).status, 404);
        assert.equal((await ctx.api.put("/money-accounts/not-an-id", { name: "Zz" })).status, 404);
        assert.equal((await ctx.api.put(`/money-accounts/${String(new mongoose.Types.ObjectId())}`, {})).status, 400);
    });

    test("a cash drawer can be renamed but never turned off or moved", async () => {
        const ctx = await seedOrg();
        const drawer = await ensureDrawer(ctx.branch._id);
        let res = await ctx.api.delete(`/money-accounts/${id(drawer)}`);
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.isActive);

        res = await ctx.api.put(`/money-accounts/${id(drawer)}`, { isActive: false });
        assert.equal(res.status, 409);
        assert.ok(res.body.errors.isActive);

        res = await ctx.api.put(`/money-accounts/${id(drawer)}`, { branchId: null });
        assert.equal(res.status, 409);
        assert.ok(res.body.errors.branchId);

        res = await ctx.api.put(`/money-accounts/${id(drawer)}`, { name: "Galla", isActive: true });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.name, "Galla");
        const r = await raw("Account", drawer._id);
        assert.equal(r.isActive, true);
        assert.equal(String(r.branchId), id(ctx.branch));
    });

    test("picker: cashier sees own branch + Head office only, active only, drawer first, no balances or last4", async () => {
        const { ctx, b2, jazz, bank, other, off } = await setup();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const res = await cashier.api.get("/money-accounts");
        assert.equal(res.status, 200, res.body.message);
        const rows = res.body.data;
        assert.equal(rows[0].isDrawer, true);
        assert.equal(rows[0].branchId, id(ctx.branch));
        const ids = rows.map((r) => r._id);
        assert.ok(ids.includes(id(jazz)));
        assert.ok(ids.includes(id(bank)));
        assert.ok(!ids.includes(id(other)), "another branch's account is not listed");
        assert.ok(!ids.includes(id(off)), "inactive accounts are not listed");
        for (const r of rows) {
            assert.deepEqual(Object.keys(r).sort(), ["_id", "branchId", "isDrawer", "moneyKind", "name"]);
        }

        // Same answer when asking for the own branch explicitly; another branch → 403.
        assert.equal((await cashier.api.get(`/money-accounts?branchId=${id(ctx.branch)}`)).status, 200);
        assert.equal((await cashier.api.get(`/money-accounts?branchId=${id(b2)}`)).status, 403);

        // Owner: branchId required on the picker.
        assert.equal((await ctx.api.get("/money-accounts")).status, 400);
        const ownerB2 = await ctx.api.get(`/money-accounts?branchId=${id(b2)}`);
        assert.equal(ownerB2.status, 200);
        assert.ok(ownerB2.body.data.some((r) => r._id === id(other)));
        assert.ok(!ownerB2.body.data.some((r) => r._id === id(jazz)));
    });

    test("permissions: staff only GET the picker; owner-only routes are 403; no sales.create → 403", async () => {
        const { ctx, jazz } = await setup();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        for (const who of [cashier, manager]) {
            assert.equal((await who.api.get("/money-accounts/all")).status, 403);
            assert.equal((await who.api.post("/money-accounts", { name: "Mine", moneyKind: "jazzcash" })).status, 403);
            assert.equal((await who.api.put(`/money-accounts/${id(jazz)}`, { name: "Hacked" })).status, 403);
            assert.equal((await who.api.delete(`/money-accounts/${id(jazz)}`)).status, 403);
        }
        await M("Permission").create({ organizationId: ctx.org._id, role: "cashier", userId: null, permissions: { sales: { create: false } } });
        assert.equal((await cashier.api.get("/money-accounts")).status, 403);
    });

    test("a new branch gets its cash drawer in the same transaction", async () => {
        const ctx = await seedOrg();
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches: 5 } });
        const res = await ctx.api.post("/branches", { name: "Saddar" });
        assert.equal(res.status, 201, res.body.message);
        const drawer = await Account.findOne({ organizationId: ctx.org._id, systemKey: drawerSystemKey(res.body.data._id) }).lean();
        assert.ok(drawer);
        assert.equal(drawer.isMoney, true);
        assert.equal(drawer.moneyKind, "cash");
        assert.equal(drawer.name, "Cash drawer (Saddar)");
        assert.equal(String(drawer.createdBy), id(ctx.admin));

        // Over the plan limit: no branch and no drawer.
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches: 2 } });
        const before = await Account.countDocuments({ organizationId: ctx.org._id });
        const refused = await ctx.api.post("/branches", { name: "Clifton" });
        assert.equal(refused.status, 400);
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id }), before);

        // ensureDrawer is idempotent: never a second drawer.
        await ensureDrawer(res.body.data._id);
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id, systemKey: drawerSystemKey(res.body.data._id) }), 1);
    });
});

describe("the 7 money endpoints save the account", () => {
    async function withStock() {
        const s = await setup();
        const A = await createItem(s.ctx, { costPrice: 100, sellingPrice: 250 });
        await stockIn(s.ctx, A._id, 50, 100);
        return { ...s, A };
    }

    async function customerWith(ctx, balance) {
        const res = await ctx.api.post("/customers", { branchId: id(ctx.branch), name: `Cust ${++keyN}`, phone: "0300-1234567", openingBalance: balance });
        assert.equal(res.status, 201, res.body.message);
        return res.body.data;
    }

    async function supplierWith(ctx, balance) {
        const res = await ctx.api.post("/suppliers", { name: `Sup ${++keyN}`, openingBalance: balance });
        assert.equal(res.status, 201, res.body.message);
        return res.body.data;
    }

    test("POST /sales: moneyAccountId saved (also on the at-sale payment entry); another account with the same key → 409; drawer → absent", async () => {
        const { ctx, A, jazz, bank } = await withStock();
        const k = key();
        const res = await ctx.api.post("/sales", { ...cash(ctx.branch, [line(A._id, 2, 250)]), moneyAccountId: id(jazz) }, k);
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("Sale", res.body.data._id)).moneyAccountId), id(jazz));

        const again = await ctx.api.post("/sales", { ...cash(ctx.branch, [line(A._id, 2, 250)]), moneyAccountId: id(bank) }, k);
        assert.equal(again.status, 409, "another account with the same key is another detail");
        assert.equal(again.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal(String((await raw("Sale", res.body.data._id)).moneyAccountId), id(jazz));
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 1);

        const drawer = await ensureDrawer(ctx.branch._id);
        const d = await ctx.api.post("/sales", { ...cash(ctx.branch, [line(A._id, 1, 250)]), moneyAccountId: id(drawer) });
        assert.equal(d.status, 201);
        const dr = await raw("Sale", d.body.data._id);
        assert.equal("moneyAccountId" in dr, false);
        assert.equal("moneyAccountFallback" in dr, false);

        // Credit sale with a part paid: the at-sale payment entry carries it too.
        const cust = await customerWith(ctx, 0);
        const cr = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id,
            items: [line(A._id, 2, 250)], amountPaid: 100, moneyAccountId: id(bank),
        });
        assert.equal(cr.status, 201, cr.body.message);
        assert.equal(String((await raw("Sale", cr.body.data._id)).moneyAccountId), id(bank));
        const atSale = await M("LedgerEntry").findOne({ referenceSaleId: oid(cr.body.data), type: "payment" }).lean();
        assert.equal(String(atSale.moneyAccountId), id(bank));

        // Nothing paid: the account is ignored.
        const none = await ctx.api.post("/sales", {
            branchId: id(ctx.branch), paymentType: "credit", customerId: cust._id,
            items: [line(A._id, 1, 250)], amountPaid: 0, moneyAccountId: id(jazz),
        });
        assert.equal(none.status, 201);
        assert.equal("moneyAccountId" in (await raw("Sale", none.body.data._id)), false);
    });

    test("POST /sales: invalid account online → 400 (nothing sold); offline → saved with the drawer and moneyAccountFallback", async () => {
        const { ctx, A, other, off } = await withStock();
        const bad = await ctx.api.post("/sales", { ...cash(ctx.branch, [line(A._id, 1, 250)]), moneyAccountId: id(other) });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "BUSINESS_RULE");
        assert.match(bad.body.errors.moneyAccountId, /another branch/);
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 0);

        const garbage = await ctx.api.post("/sales", { ...cash(ctx.branch, [line(A._id, 1, 250)]), moneyAccountId: "abc" });
        assert.equal(garbage.status, 400);
        assert.ok(garbage.body.errors.moneyAccountId);

        for (const acc of [id(other), id(off), "not-an-id"]) {
            const res = await ctx.api.post("/sales", {
                ...cash(ctx.branch, [line(A._id, 1, 250)]), offline: true, soldAt: new Date().toISOString(), moneyAccountId: acc,
            }, key());
            assert.equal(res.status, 201, res.body.message);
            const r = await raw("Sale", res.body.data._id);
            assert.equal("moneyAccountId" in r, false);
            assert.equal(r.moneyAccountFallback, true);
        }
    });

    test("POST /sales offline with a valid account keeps it (no fallback flag)", async () => {
        const { ctx, A, bank } = await withStock();
        const res = await ctx.api.post("/sales", {
            ...cash(ctx.branch, [line(A._id, 1, 250)]), offline: true, soldAt: new Date().toISOString(), moneyAccountId: id(bank),
        }, key());
        assert.equal(res.status, 201, res.body.message);
        const r = await raw("Sale", res.body.data._id);
        assert.equal(String(r.moneyAccountId), id(bank));
        assert.equal("moneyAccountFallback" in r, false);
    });

    test("POST /payments: moneyAccountId saved; another account with the same key → 409; invalid → 400 errors.moneyAccountId", async () => {
        const { ctx, jazz, bank, other } = await setup();
        const cust = await customerWith(ctx, 1000);
        const k = key();
        const body = { customerId: cust._id, branchId: id(ctx.branch), amount: 100 };
        const res = await ctx.api.post("/payments", { ...body, moneyAccountId: id(jazz) }, k);
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("LedgerEntry", res.body.data.entry._id)).moneyAccountId), id(jazz));

        const again = await ctx.api.post("/payments", { ...body, moneyAccountId: id(bank) }, k);
        assert.equal(again.status, 409, "another account with the same key is another detail");
        assert.equal(again.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal(String((await raw("LedgerEntry", res.body.data.entry._id)).moneyAccountId), id(jazz));

        const bad = await ctx.api.post("/payments", { ...body, moneyAccountId: id(other) });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "BUSINESS_RULE");
        assert.ok(bad.body.errors.moneyAccountId);
        assert.equal((await M("Customer").findById(cust._id).lean()).currentBalance, 900, "the refused payment changed nothing");

        const plain = await ctx.api.post("/payments", body);
        assert.equal("moneyAccountId" in (await raw("LedgerEntry", plain.body.data.entry._id)), false);
    });

    test("POST /suppliers/:id/payments: moneyAccountId saved; another account with the same key → 409; invalid → 400", async () => {
        const { ctx, jazz, bank, off } = await setup();
        const sup = await supplierWith(ctx, 5000);
        const k = key();
        const body = { amount: 300, branchId: id(ctx.branch) };
        const res = await ctx.api.post(`/suppliers/${sup._id}/payments`, { ...body, moneyAccountId: id(bank) }, k);
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("SupplierLedger", res.body.data.entry._id)).moneyAccountId), id(bank));

        const again = await ctx.api.post(`/suppliers/${sup._id}/payments`, { ...body, moneyAccountId: id(jazz) }, k);
        assert.equal(again.status, 409, "another account with the same key is another detail");
        assert.equal(again.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal(String((await raw("SupplierLedger", res.body.data.entry._id)).moneyAccountId), id(bank));

        const bad = await ctx.api.post(`/suppliers/${sup._id}/payments`, { ...body, moneyAccountId: id(off) });
        assert.equal(bad.status, 400);
        assert.ok(bad.body.errors.moneyAccountId);
    });

    test("POST /stock/add: paidFromAccountId on the batch and the paid-part entry; ignored with nothing paid; used without a supplier", async () => {
        const { ctx, jazz, bank, other } = await setup();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 250 });
        const sup = await supplierWith(ctx, 0);
        const base = { itemId: id(A), branchId: id(ctx.branch), quantity: 10, costPrice: 100 };

        let res = await ctx.api.post("/stock/add", { ...base, supplierId: sup._id, paidAmount: 400, paidFromAccountId: id(bank) });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("StockBatch", res.body.data.batch._id)).paidFromAccountId), id(bank));
        const paidPart = await M("SupplierLedger").findOne({ refId: oid(res.body.data.batch), type: "payment" }).lean();
        assert.equal(String(paidPart.moneyAccountId), id(bank));

        res = await ctx.api.post("/stock/add", { ...base, supplierId: sup._id, paidFromAccountId: id(jazz) });
        assert.equal(res.status, 201, res.body.message);
        assert.equal("paidFromAccountId" in (await raw("StockBatch", res.body.data.batch._id)), false);

        res = await ctx.api.post("/stock/add", { ...base, paidFromAccountId: id(jazz) });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("StockBatch", res.body.data.batch._id)).paidFromAccountId), id(jazz));

        const before = await M("StockBatch").countDocuments({ organizationId: ctx.org._id });
        res = await ctx.api.post("/stock/add", { ...base, supplierId: sup._id, paidAmount: 100, paidFromAccountId: id(other) });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.paidFromAccountId);
        assert.equal(await M("StockBatch").countDocuments({ organizationId: ctx.org._id }), before);
    });

    test("POST/PUT /expenses: moneyAccountId saved, changed, and back to the drawer (removed)", async () => {
        const { ctx, jazz, bank, other } = await setup();
        let res = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 120, moneyAccountId: id(jazz) });
        assert.equal(res.status, 201, res.body.message);
        const exp = res.body.data;
        assert.equal(String((await raw("Expense", exp._id)).moneyAccountId), id(jazz));

        res = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: id(bank) });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(String((await raw("Expense", exp._id)).moneyAccountId), id(bank));

        res = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: null });
        assert.equal(res.status, 200, res.body.message);
        assert.equal("moneyAccountId" in (await raw("Expense", exp._id)), false);

        res = await ctx.api.put(`/expenses/${exp._id}`, { moneyAccountId: id(other) });
        assert.equal(res.status, 400);
        assert.ok(res.body.errors.moneyAccountId);

        res = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 10, moneyAccountId: id(other) });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.moneyAccountId);
    });

    test("POST /salary: moneyAccountId saved on the payout entry; invalid → 400", async () => {
        const { ctx, bank, other } = await setup();
        const emp = await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Ali Raza", monthlySalary: 30000 });
        assert.equal(emp.status, 201, emp.body.message);
        let res = await ctx.api.post("/salary", { employeeId: emp.body.data._id, month: "2026-11", amount: 500, moneyAccountId: id(bank) });
        assert.equal(res.status, 201, res.body.message);
        res = await ctx.api.post("/salary", { employeeId: emp.body.data._id, month: "2026-11", amount: 200 });
        assert.equal(res.status, 200, res.body.message);
        const doc = await raw("SalaryPayment", res.body.data._id);
        assert.equal(String(doc.payments[0].moneyAccountId), id(bank));
        assert.equal("moneyAccountId" in doc.payments[1], false);

        res = await ctx.api.post("/salary", { employeeId: emp.body.data._id, month: "2026-11", amount: 100, moneyAccountId: id(other) });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.moneyAccountId);
        assert.equal((await raw("SalaryPayment", res.body.data?._id ?? doc._id)).payments.length, 2);
    });

    test("POST /sales/:id/returns: refundAccountId saved; same key replays, another account is refused; invalid → 400 errors.refundAccountId", async () => {
        const { ctx, A, jazz, bank, other } = await withStock();
        const sale = await ctx.api.post("/sales", cash(ctx.branch, [line(A._id, 4, 250)]));
        assert.equal(sale.status, 201);
        const k = key();
        const res = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }], refundAccountId: id(jazz) }, k);
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String((await raw("SaleReturn", res.body.data._id)).refundAccountId), id(jazz));

        const again = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }], refundAccountId: id(bank) }, k);
        assert.equal(again.status, 409); // other details with the same key (Phase 6)
        assert.equal(again.body.code, "IDEMPOTENCY_KEY_REUSED");
        const same = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }], refundAccountId: id(jazz) }, k);
        assert.equal(same.status, 200);
        assert.equal(same.body.replayed, true);
        assert.equal(String((await raw("SaleReturn", res.body.data._id)).refundAccountId), id(jazz));

        const bad = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, { items: [{ itemId: id(A), quantity: 1 }], refundAccountId: id(other) });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, "BUSINESS_RULE");
        assert.ok(bad.body.errors.refundAccountId);
        assert.equal(await M("SaleReturn").countDocuments({ organizationId: ctx.org._id }), 1);
    });
});
