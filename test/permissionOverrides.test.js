// Per-person access rights: only the differences are stored, so a shop-wide
// role change still reaches a person for every key they have not overridden.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { SYSTEM_DEFAULTS } from "../src/utils/permissionDefaults.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const FAKE_ID = "0123456789abcdef01234567";

async function shop() {
    const ctx = await seedOrg();
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const other = await staffUser(ctx, "cashier", ctx.branch._id);
    return { ctx, cashier, other, url: `/permissions/users/${cashier.user._id}` };
}
const ok = (res) => { assert.equal(res.status, 200, res.body.message); return res.body.data; };
const mine = async (staff) => ok(await staff.api.get("/permissions/me")).permissions;
const records = (userId) => mongoose.model("Permission").find({ userId }).lean();
const setRole = async (ctx, permissions) =>
    ok(await ctx.api.put("/permissions/roles/cashier", { permissions }));

describe("per-person permission overrides", () => {
    test("GET without an override returns the role default and empty overrides", async () => {
        const { ctx, cashier, url } = await shop();
        await setRole(ctx, { expenses: { view: true } });

        const data = ok(await ctx.api.get(url));
        assert.equal(data.user._id, cashier.user._id.toString());
        assert.deepEqual(data.overrides, {});
        assert.equal(data.hasCustomPermissions, false);
        assert.equal(data.roleDefault.expenses.view, true);
        assert.equal(data.roleDefault.sales.view, SYSTEM_DEFAULTS.cashier.sales.view);
        assert.deepEqual(data.permissions, data.roleDefault);
        assert.ok(data.catalog.expenses.includes("view"));
    });

    test("PUT stores only what was sent and returns resolved values plus overrides", async () => {
        const { ctx, cashier, url } = await shop();

        const saved = ok(await ctx.api.put(url, { permissions: { returns: { create: true }, junk: { x: true } } }));
        assert.deepEqual(saved.overrides, { returns: { create: true } });
        assert.equal(saved.permissions.returns.create, true);
        assert.equal(saved.permissions.sales.create, true);

        const [record] = await records(cashier.user._id);
        assert.deepEqual(record.permissions, { returns: { create: true } });

        const data = ok(await ctx.api.get(url));
        assert.deepEqual(data.overrides, { returns: { create: true } });
        assert.equal(data.roleDefault.returns.create, false);
        assert.equal(data.permissions.returns.create, true);
        assert.equal(data.hasCustomPermissions, true);
    });

    test("a role change reaches keys not overridden, and not overridden ones", async () => {
        const { ctx, cashier, other, url } = await shop();
        ok(await ctx.api.put(url, { permissions: { expenses: { view: true } } }));
        assert.equal((await mine(cashier)).expenses.view, true);
        assert.equal((await mine(other)).expenses.view, false);
        assert.equal((await cashier.api.get("/expenses")).status, 200);

        await setRole(ctx, { expenses: { view: false }, stock: { addPurchase: true } });

        const custom = await mine(cashier);
        assert.equal(custom.expenses.view, true, "overridden key stays");
        assert.equal(custom.stock.addPurchase, true, "other keys follow the role");
        const plain = await mine(other);
        assert.equal(plain.expenses.view, false);
        assert.equal(plain.stock.addPurchase, true);
        assert.equal((await other.api.get("/expenses")).status, 403);
    });

    test("an empty PUT and DELETE both remove the record and restore inheritance", async () => {
        const { ctx, cashier, url } = await shop();
        const removers = [
            () => ctx.api.put(url, { permissions: {} }),
            () => ctx.api.put(url, { permissions: { expenses: {} } }),
            () => ctx.api.delete(url),
        ];
        for (const remove of removers) {
            ok(await ctx.api.put(url, { permissions: { expenses: { view: true } } }));
            assert.equal((await mine(cashier)).expenses.view, true);

            const res = await remove();
            assert.equal(res.status, 200, res.body.message);
            if (res.body.data) {
                assert.deepEqual(res.body.data.overrides, {});
                assert.equal(res.body.data.permissions.expenses.view, false);
            }
            assert.equal((await records(cashier.user._id)).length, 0);
            assert.equal((await mine(cashier)).expenses.view, false);
        }

        await setRole(ctx, { expenses: { view: true } });
        assert.equal((await mine(cashier)).expenses.view, true);
        // Nothing to remove is still a success
        ok(await ctx.api.put(url, { permissions: {} }));
    });

    test("bad bodies are 400 with a code and leave the override alone", async () => {
        const { ctx, cashier, url } = await shop();
        ok(await ctx.api.put(url, { permissions: { expenses: { view: true } } }));

        const bodies = [
            {}, { permissions: null }, { permissions: [] }, { permissions: "all" },
            { permissions: { junk: { x: true } } }, { permissions: { sales: { view: "yes" } } },
        ];
        for (const body of bodies) {
            const res = await ctx.api.put(url, body);
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(res.body.errors.permissions);
        }
        assert.deepEqual((await records(cashier.user._id))[0].permissions, { expenses: { view: true } });

        const role = await ctx.api.get("/permissions/roles/admin");
        assert.equal(role.status, 400);
        assert.equal(role.body.code, "VALIDATION_ERROR");
    });

    test("another organization, an admin target and a bad id get 404", async () => {
        const { ctx, cashier, url } = await shop();
        ok(await ctx.api.put(url, { permissions: { expenses: { view: true } } }));
        const stranger = await seedOrg();

        const attempts = [
            [stranger.api, url],
            [ctx.api, `/permissions/users/${ctx.admin._id}`],
            [ctx.api, `/permissions/users/${FAKE_ID}`],
            [ctx.api, "/permissions/users/not-an-id"],
        ];
        for (const [api, path] of attempts) {
            for (const res of [
                await api.get(path),
                await api.put(path, { permissions: {} }),
                await api.delete(path),
            ]) {
                assert.equal(res.status, 404, `${path} ${res.body.message}`);
                assert.equal(res.body.code, "NOT_FOUND");
            }
        }
        assert.equal((await records(cashier.user._id)).length, 1, "nothing was removed");
    });

    test("staff callers get 403", async () => {
        const { ctx, cashier, other, url } = await shop();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        for (const api of [manager.api, cashier.api, other.api]) {
            for (const res of [
                await api.get(url),
                await api.put(url, { permissions: { expenses: { view: true } } }),
                await api.delete(url),
            ]) assert.equal(res.status, 403);
        }
        assert.equal((await records(cashier.user._id)).length, 0);
    });

    test("GET /staff marks only the people with their own settings", async () => {
        const { ctx, cashier, other, url } = await shop();
        const flags = async () => Object.fromEntries(
            ok(await ctx.api.get("/staff")).map((s) => [String(s._id), s.hasCustomPermissions]));
        const a = cashier.user._id.toString();
        const b = other.user._id.toString();

        await setRole(ctx, { expenses: { view: true } });
        assert.deepEqual(await flags(), { [a]: false, [b]: false });

        ok(await ctx.api.put(url, { permissions: { returns: { create: true } } }));
        assert.deepEqual(await flags(), { [a]: true, [b]: false });

        const [row] = ok(await ctx.api.get("/staff")).filter((s) => s._id === a);
        assert.equal(row.branchId.name, "Main Branch");
        assert.equal("password" in row, false);

        // An override kept under an old role no longer applies
        await mongoose.model("User").updateOne({ _id: a }, { $set: { role: "manager" } });
        assert.equal((await flags())[a], false);

        await mongoose.model("User").updateOne({ _id: a }, { $set: { role: "cashier" } });
        ok(await ctx.api.delete(url));
        assert.deepEqual(await flags(), { [a]: false, [b]: false });
    });
});
