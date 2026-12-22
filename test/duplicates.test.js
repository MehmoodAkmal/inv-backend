// QA Phase 1 fixes, step B1: duplicate customers, suppliers and money accounts,
// reactivate for customers and suppliers, cashier default customers.create.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser, addBranch } from "./helpers.js";
import { SYSTEM_DEFAULTS, resolvePermissions } from "../src/utils/permissionDefaults.js";
import { nameKey, cleanName, nameRegex } from "../src/utils/duplicates.js";

const M = (name) => mongoose.model(name);
before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const bid = (ctx) => ctx.branch._id.toString();
const addCustomer = (api, ctx, body) => api.post("/customers", { branchId: bid(ctx), ...body });

describe("name helpers", () => {
    test("nameKey / cleanName / nameRegex", () => {
        assert.equal(nameKey("  Ali   KHAN "), "ali khan");
        assert.equal(cleanName("  Ali   Khan "), "Ali Khan");
        assert.ok(nameRegex("Ali Khan").test("  ali   khan "));
        assert.ok(!nameRegex("Ali Khan").test("Ali Khan Sons"));
        assert.ok(nameRegex("A.B (x)").test("a.b (x)"));
        assert.ok(!nameRegex("A.B").test("AxB"));
    });
});

describe("customers: duplicate rules", () => {
    test("same name + same phone is blocked, with case and spacing variants", async () => {
        const ctx = await seedOrg();
        const first = await addCustomer(ctx.api, ctx, { name: "Ali Khan", phone: "0300-1234567" });
        assert.equal(first.status, 201, first.body.message);
        for (const name of ["ali khan", "  ALI   KHAN  ", "Ali Khan"]) {
            const dup = await addCustomer(ctx.api, ctx, { name, phone: "+92 300 1234567" });
            assert.equal(dup.status, 409, name);
            assert.equal(dup.body.code, "DUPLICATE");
            assert.equal(dup.body.reason, "same_name_phone");
            assert.ok(dup.body.errors.name);
            assert.equal(dup.body.existingId, first.body.data._id);
        }
        // confirmDuplicate does not override a same-name-same-phone block
        const forced = await addCustomer(ctx.api, ctx, { name: "Ali Khan", phone: "03001234567", confirmDuplicate: true });
        assert.equal(forced.status, 409);
        assert.equal(forced.body.reason, "same_name_phone");
        assert.equal(await M("Customer").countDocuments({ organizationId: ctx.org._id }), 1);
    });

    test("same name, different phone is allowed", async () => {
        const ctx = await seedOrg();
        await addCustomer(ctx.api, ctx, { name: "Ali Khan", phone: "03001234567" });
        const other = await addCustomer(ctx.api, ctx, { name: "Ali Khan", phone: "03211234567" });
        assert.equal(other.status, 201, other.body.message);
    });

    test("same name with a phone missing warns; confirmDuplicate saves anyway", async () => {
        const ctx = await seedOrg();
        await addCustomer(ctx.api, ctx, { name: "Bashir", phone: "03001234567" });

        const noPhone = await addCustomer(ctx.api, ctx, { name: "bashir" });
        assert.equal(noPhone.status, 409);
        assert.equal(noPhone.body.code, "DUPLICATE");
        assert.equal(noPhone.body.reason, "same_name");
        const retry = await addCustomer(ctx.api, ctx, { name: "bashir", confirmDuplicate: true });
        assert.equal(retry.status, 201, retry.body.message);

        // The stored one without a phone also warns when the new one has a phone
        await addCustomer(ctx.api, ctx, { name: "Chand" });
        const withPhone = await addCustomer(ctx.api, ctx, { name: "Chand", phone: "03451234567" });
        assert.equal(withPhone.status, 409);
        assert.equal(withPhone.body.reason, "same_name");
        const ok = await addCustomer(ctx.api, ctx, { name: "Chand", phone: "03451234567", confirmDuplicate: true });
        assert.equal(ok.status, 201);
    });

    test("an inactive customer counts, and the message says to turn it back on", async () => {
        const ctx = await seedOrg();
        const first = await addCustomer(ctx.api, ctx, { name: "Dawood", phone: "03001234567" });
        await ctx.api.delete(`/customers/${first.body.data._id}`);
        const dup = await addCustomer(ctx.api, ctx, { name: "DAWOOD", phone: "03001234567" });
        assert.equal(dup.status, 409);
        assert.equal(dup.body.reason, "same_name_phone");
        assert.equal(dup.body.existingInactive, true);
        assert.match(dup.body.message, /turn it back on/i);
        const warn = await addCustomer(ctx.api, ctx, { name: "Dawood" });
        assert.equal(warn.status, 409);
        assert.match(warn.body.message, /turn it back on/i);
    });

    test("covers every branch of the organization, never another organization", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        await addCustomer(ctx.api, ctx, { name: "Eesa", phone: "03001234567" });
        const inB2 = await ctx.api.post("/customers", { branchId: b2._id.toString(), name: "Eesa", phone: "03001234567" });
        assert.equal(inB2.status, 409);

        const other = await seedOrg();
        const fine = await addCustomer(other.api, other, { name: "Eesa", phone: "03001234567" });
        assert.equal(fine.status, 201, fine.body.message);
    });

    test("saved name is trimmed with spaces collapsed", async () => {
        const ctx = await seedOrg();
        const res = await addCustomer(ctx.api, ctx, { name: "  Farhan   Ali " });
        assert.equal(res.body.data.name, "Farhan Ali");
    });

    test("update to a duplicate name is refused; unchanged name or other edits are fine", async () => {
        const ctx = await seedOrg();
        await addCustomer(ctx.api, ctx, { name: "Ghulam", phone: "03001234567" });
        const b = await addCustomer(ctx.api, ctx, { name: "Hamid", phone: "03211234567" });
        const id = b.body.data._id;

        const rename = await ctx.api.put(`/customers/${id}`, { name: "ghulam", phone: "0300 1234567" });
        assert.equal(rename.status, 409);
        assert.equal(rename.body.reason, "same_name_phone");

        const onlyName = await ctx.api.put(`/customers/${id}`, { name: "GHULAM" });
        assert.equal(onlyName.status, 200, "same name, different stored phone is allowed");

        const sameName = await ctx.api.put(`/customers/${id}`, { name: "GHULAM", address: "Lahore" });
        assert.equal(sameName.status, 200);
        assert.equal(sameName.body.data.address, "Lahore");
    });

    test("update: a missing phone warns and can be confirmed; renaming to its own name works", async () => {
        const ctx = await seedOrg();
        await addCustomer(ctx.api, ctx, { name: "Iqbal" });
        const b = await addCustomer(ctx.api, ctx, { name: "Javed", phone: "03001234567" });
        const id = b.body.data._id;
        const warn = await ctx.api.put(`/customers/${id}`, { name: "Iqbal" });
        assert.equal(warn.status, 409);
        assert.equal(warn.body.reason, "same_name");
        const ok = await ctx.api.put(`/customers/${id}`, { name: "Iqbal", confirmDuplicate: true });
        assert.equal(ok.status, 200, ok.body.message);
        assert.ok(!("confirmDuplicate" in ok.body.data));
        // A name used by nobody else can change case freely (own record is skipped)
        const solo = await addCustomer(ctx.api, ctx, { name: "Zafar", phone: "03001230000" });
        const own = await ctx.api.put(`/customers/${solo.body.data._id}`, { name: "zafar" });
        assert.equal(own.status, 200, own.body.message);
    });

    test("PUT ignores isActive", async () => {
        const ctx = await seedOrg();
        const c = await addCustomer(ctx.api, ctx, { name: "Kamal" });
        await ctx.api.delete(`/customers/${c.body.data._id}`);
        const res = await ctx.api.put(`/customers/${c.body.data._id}`, { isActive: true });
        assert.equal(res.status, 200);
        assert.equal((await M("Customer").findById(c.body.data._id).lean()).isActive, false);
    });
});

describe("suppliers: duplicate rules", () => {
    test("block, warn, confirm, inactive, other org", async () => {
        const ctx = await seedOrg();
        const first = await ctx.api.post("/suppliers", { name: "Kissan Seeds", phone: "0300 1234567" });
        assert.equal(first.status, 201, first.body.message);

        const block = await ctx.api.post("/suppliers", { name: "  kissan   seeds", phone: "+923001234567", confirmDuplicate: true });
        assert.equal(block.status, 409);
        assert.equal(block.body.code, "DUPLICATE");
        assert.equal(block.body.reason, "same_name_phone");

        const diff = await ctx.api.post("/suppliers", { name: "Kissan Seeds", phone: "03211234567" });
        assert.equal(diff.status, 201, "different phone is a different supplier");

        const warn = await ctx.api.post("/suppliers", { name: "KISSAN SEEDS" });
        assert.equal(warn.status, 409);
        assert.equal(warn.body.reason, "same_name");
        const forced = await ctx.api.post("/suppliers", { name: "KISSAN SEEDS", confirmDuplicate: true });
        assert.equal(forced.status, 201);

        await ctx.api.delete(`/suppliers/${first.body.data._id}`);
        const inactive = await ctx.api.post("/suppliers", { name: "Kissan Seeds", phone: "03001234567" });
        assert.equal(inactive.status, 409);
        assert.match(inactive.body.message, /turn it back on/i);
        assert.equal(inactive.body.existingInactive, true);

        const other = await seedOrg();
        const ok = await other.api.post("/suppliers", { name: "Kissan Seeds", phone: "03001234567" });
        assert.equal(ok.status, 201);
    });

    test("update to a duplicate name is refused", async () => {
        const ctx = await seedOrg();
        await ctx.api.post("/suppliers", { name: "Alpha", phone: "03001234567" });
        const b = await ctx.api.post("/suppliers", { name: "Beta", phone: "03001234567" });
        const res = await ctx.api.put(`/suppliers/${b.body.data._id}`, { name: "alpha" });
        assert.equal(res.status, 409);
        assert.equal(res.body.reason, "same_name_phone");
        const fine = await ctx.api.put(`/suppliers/${b.body.data._id}`, { address: "Multan" });
        assert.equal(fine.status, 200);
        const unknown = await ctx.api.put("/suppliers/000000000000000000000000", { name: "Zed" });
        assert.equal(unknown.status, 404);
    });
});

describe("customers: reactivate", () => {
    test("turns an inactive customer back on", async () => {
        const ctx = await seedOrg();
        const c = await addCustomer(ctx.api, ctx, { name: "Laiq", phone: "03001234567" });
        const id = c.body.data._id;
        const already = await ctx.api.post(`/customers/${id}/reactivate`, {});
        assert.equal(already.status, 400);
        await ctx.api.delete(`/customers/${id}`);
        const res = await ctx.api.post(`/customers/${id}/reactivate`, {});
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.isActive, true);
        assert.equal((await M("Customer").findById(id).lean()).isActive, true);
    });

    test("refused when an ACTIVE customer has the same name and phone; a name-only match can be confirmed", async () => {
        const ctx = await seedOrg();
        const old = await addCustomer(ctx.api, ctx, { name: "Munir", phone: "03001234567" });
        await ctx.api.delete(`/customers/${old.body.data._id}`);
        // Made while the old one was off: the duplicate rule blocks it (inactive counts),
        // so insert it directly to mimic a record created by older code.
        await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "munir", phone: "03001234567" });
        const res = await ctx.api.post(`/customers/${old.body.data._id}/reactivate`, {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "DUPLICATE");
        assert.equal(res.body.reason, "same_name_phone");
        assert.equal((await M("Customer").findById(old.body.data._id).lean()).isActive, false);

        const noPhone = await addCustomer(ctx.api, ctx, { name: "Nadir" });
        await ctx.api.delete(`/customers/${noPhone.body.data._id}`);
        await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Nadir" });
        const warn = await ctx.api.post(`/customers/${noPhone.body.data._id}/reactivate`, {});
        assert.equal(warn.status, 409);
        assert.equal(warn.body.reason, "same_name");
        const confirmed = await ctx.api.post(`/customers/${noPhone.body.data._id}/reactivate`, { confirmDuplicate: true });
        assert.equal(confirmed.status, 200, confirmed.body.message);
    });

    test("needs an active branch", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Closing");
        const c = await ctx.api.post("/customers", { branchId: b2._id.toString(), name: "Omar" });
        await ctx.api.delete(`/customers/${c.body.data._id}`);
        await M("Branch").updateOne({ _id: b2._id }, { $set: { isActive: false } });
        const res = await ctx.api.post(`/customers/${c.body.data._id}/reactivate`, {});
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.branchId);
        await M("Branch").updateOne({ _id: b2._id }, { $set: { isActive: true } });
        assert.equal((await ctx.api.post(`/customers/${c.body.data._id}/reactivate`, {})).status, 200);
    });

    test("permission customers.deactivate, branch scope, other org, bad id", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Other");
        const c = await addCustomer(ctx.api, ctx, { name: "Pervaiz" });
        await ctx.api.delete(`/customers/${c.body.data._id}`);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await cashier.api.post(`/customers/${c.body.data._id}/reactivate`, {})).status, 403);

        const manager = await staffUser(ctx, "manager", b2._id);
        const wrongBranch = await manager.api.post(`/customers/${c.body.data._id}/reactivate`, {});
        assert.equal(wrongBranch.status, 404);
        const ownManager = await staffUser(ctx, "manager", ctx.branch._id);
        assert.equal((await ownManager.api.post(`/customers/${c.body.data._id}/reactivate`, {})).status, 200);

        const other = await seedOrg();
        assert.equal((await other.api.post(`/customers/${c.body.data._id}/reactivate`, {})).status, 404);
        assert.equal((await ctx.api.post("/customers/not-an-id/reactivate", {})).status, 404);
    });
});

describe("suppliers: reactivate", () => {
    test("turns a supplier back on; keeps the balance", async () => {
        const ctx = await seedOrg();
        const s = await ctx.api.post("/suppliers", { name: "Qadir", phone: "03001234567", openingBalance: 500 });
        const id = s.body.data._id;
        assert.equal((await ctx.api.post(`/suppliers/${id}/reactivate`, {})).status, 400);
        await ctx.api.delete(`/suppliers/${id}`);
        const res = await ctx.api.post(`/suppliers/${id}/reactivate`, {});
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.isActive, true);
        assert.equal(res.body.data.currentBalance, 500);
    });

    test("refused against an ACTIVE duplicate; permission suppliers.edit; other org", async () => {
        const ctx = await seedOrg();
        const s = await ctx.api.post("/suppliers", { name: "Rauf", phone: "03001234567" });
        const id = s.body.data._id;
        await ctx.api.delete(`/suppliers/${id}`);
        await M("Supplier").create({ organizationId: ctx.org._id, name: "RAUF", phone: "03001234567" });
        const dup = await ctx.api.post(`/suppliers/${id}/reactivate`, {});
        assert.equal(dup.status, 409);
        assert.equal(dup.body.reason, "same_name_phone");

        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        assert.equal((await manager.api.post(`/suppliers/${id}/reactivate`, {})).status, 403, "manager suppliers.edit is off by default");

        const other = await seedOrg();
        assert.equal((await other.api.post(`/suppliers/${id}/reactivate`, {})).status, 404);
        assert.equal((await ctx.api.post("/suppliers/xyz/reactivate", {})).status, 404);
    });
});

describe("cashier default customers.create", () => {
    test("SYSTEM_DEFAULTS: cashier may create, not edit or deactivate", () => {
        assert.deepEqual(SYSTEM_DEFAULTS.cashier.customers, { view: true, create: true, edit: false, deactivate: false });
        assert.equal(resolvePermissions("cashier", null, null).customers.create, true);
        assert.equal(resolvePermissions("cashier", null, null).customers.edit, false);
    });

    test("a cashier adds a customer (own branch) but cannot edit or deactivate", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const res = await cashier.api.post("/customers", { name: "Counter Customer", phone: "03001234567" });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(String(res.body.data.branchId), bid(ctx));
        assert.equal((await cashier.api.put(`/customers/${res.body.data._id}`, { name: "Changed" })).status, 403);
        assert.equal((await cashier.api.delete(`/customers/${res.body.data._id}`)).status, 403);
        // duplicate rule applies to the cashier too
        const dup = await cashier.api.post("/customers", { name: "counter customer", phone: "0300 1234567" });
        assert.equal(dup.status, 409);
    });

    test("the owner can still switch it off for the org", async () => {
        const ctx = await seedOrg();
        await M("Permission").create({ organizationId: ctx.org._id, role: "cashier", userId: null, permissions: { customers: { create: false } } });
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await cashier.api.post("/customers", { name: "Nope" })).status, 403);
    });
});

describe("money accounts: duplicates", () => {
    const add = (api, body) => api.post("/money-accounts", body);

    test("same name + kind + branch + last4 is blocked (case and spacing ignored)", async () => {
        const ctx = await seedOrg();
        const ok = await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: bid(ctx), last4: "1234" });
        assert.equal(ok.status, 201, ok.body.message);
        for (const name of ["meezan", "  MEEZAN "]) {
            const dup = await add(ctx.api, { name, moneyKind: "bank", branchId: bid(ctx), last4: "1234" });
            assert.equal(dup.status, 409, name);
            assert.equal(dup.body.code, "DUPLICATE");
            assert.ok(dup.body.errors.name);
        }
    });

    test("a different last4, kind or branch is allowed; Head office vs branch differ", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: bid(ctx), last4: "1234" });
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: bid(ctx), last4: "9999" })).status, 201);
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: bid(ctx) })).status, 201, "no last4 differs from 1234");
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "other", branchId: bid(ctx), last4: "1234" })).status, 201);
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: b2._id.toString(), last4: "1234" })).status, 201);
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: null, last4: "1234" })).status, 201);
        // no last4 twice in the same branch is a duplicate
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", branchId: bid(ctx) })).status, 409);
        // Head office twice
        assert.equal((await add(ctx.api, { name: "Meezan", moneyKind: "bank", last4: "1234" })).status, 409);
    });

    test("a turned-off account still counts and the message says to turn it back on", async () => {
        const ctx = await seedOrg();
        const a = await add(ctx.api, { name: "Old wallet", moneyKind: "jazzcash", branchId: bid(ctx) });
        await ctx.api.delete(`/money-accounts/${a.body.data.id ?? a.body.data._id}`);
        const dup = await add(ctx.api, { name: "old wallet", moneyKind: "jazzcash", branchId: bid(ctx) });
        assert.equal(dup.status, 409);
        assert.match(dup.body.message, /turned off/i);
        assert.equal(dup.body.reason, "exists_inactive");
    });

    test("another organization may reuse the same account", async () => {
        const ctx = await seedOrg();
        await add(ctx.api, { name: "Meezan", moneyKind: "bank", last4: "1234" });
        const other = await seedOrg();
        assert.equal((await add(other.api, { name: "Meezan", moneyKind: "bank", last4: "1234" })).status, 201);
    });

    test("rename or move into a duplicate is refused; editing something else of an old duplicate is fine", async () => {
        const ctx = await seedOrg();
        const a = await add(ctx.api, { name: "Alfalah", moneyKind: "bank", last4: "1111" });
        const b = await add(ctx.api, { name: "Habib", moneyKind: "bank", last4: "1111" });
        const aId = a.body.data.id ?? a.body.data._id;
        const bId = b.body.data.id ?? b.body.data._id;

        const rename = await ctx.api.put(`/money-accounts/${bId}`, { name: "alfalah" });
        assert.equal(rename.status, 409);
        assert.equal(rename.body.code, "DUPLICATE");
        const move = await ctx.api.put(`/money-accounts/${bId}`, { name: "Alfalah", last4: "1111", branchId: bid(ctx) });
        assert.equal(move.status, 200, "different branch is a different account");
        const own = await ctx.api.put(`/money-accounts/${aId}`, { name: "ALFALAH" });
        assert.equal(own.status, 200, "own name in another case");

        // An old duplicate (inserted directly) can still be turned off / on
        const legacy = await M("Account").create({
            organizationId: ctx.org._id, code: "BANK-legacy", name: "Alfalah", isMoney: true, moneyKind: "bank", last4: "1111",
        });
        const off = await ctx.api.delete(`/money-accounts/${legacy._id}`);
        assert.equal(off.status, 200, off.body.message);
        const edit = await ctx.api.put(`/money-accounts/${legacy._id}`, { last4: "1111" });
        assert.equal(edit.status, 200);
    });

    test("turning an account back on is refused when an active duplicate exists", async () => {
        const ctx = await seedOrg();
        const a = await add(ctx.api, { name: "Askari", moneyKind: "bank", last4: "2222" });
        const aId = a.body.data.id ?? a.body.data._id;
        await ctx.api.delete(`/money-accounts/${aId}`);
        await M("Account").create({
            organizationId: ctx.org._id, code: "BANK-twin", name: "askari", isMoney: true, moneyKind: "bank", last4: "2222",
        });
        const on = await ctx.api.put(`/money-accounts/${aId}`, { isActive: true });
        assert.equal(on.status, 409);
    });
});
