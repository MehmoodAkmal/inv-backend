// General ledger 2c: "Cash with owner" as a real money account: the
// purpose=counter|handover filter of GET /money-accounts and the isSystem guard.
process.env.LEDGER_STRICT = "1";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { id } from "./reportFixtures.js";
import { ensureChart } from "../src/services/ledger/chart.js";
import Account from "../src/Schemas/account.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const must = (res, status = 201) => { assert.equal(res.status, status, res.body?.message); return res.body.data; };

async function setup() {
    const ctx = await seedOrg();
    const B2 = await addBranch(ctx, "Gulshan");
    await ensureChart(ctx.org._id);
    const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
    const jazz = must(await ctx.api.post("/money-accounts", { name: "Jazz B1", moneyKind: "jazzcash", branchId: id(ctx.branch) }));
    const jazz2 = must(await ctx.api.post("/money-accounts", { name: "Jazz B2", moneyKind: "jazzcash", branchId: id(B2) }));
    return { ctx, B2, hbl, jazz, jazz2 };
}
const names = (rows) => rows.map((r) => r.name);

test("GET /money-accounts without purpose is unchanged (it lists Cash with owner too, as before)", async () => {
    const { ctx } = await setup();
    const rows = must(await ctx.api.get(`/money-accounts?branchId=${id(ctx.branch)}`), 200);
    assert.ok(rows[0].isDrawer, "drawer first");
    assert.deepEqual(names(rows).slice(1), ["Jazz B1", "Cash with owner", "HBL"], "the branch's own account, then Head office by name");
});

test("purpose=counter leaves out Cash with owner; the drawer stays first", async () => {
    const { ctx } = await setup();
    const rows = must(await ctx.api.get(`/money-accounts?branchId=${id(ctx.branch)}&purpose=counter`), 200);
    assert.ok(rows[0].isDrawer);
    assert.deepEqual(names(rows).slice(1), ["Jazz B1", "HBL"]);
    assert.ok(!names(rows).includes("Cash with owner"));
    // A cashier can use it for their own branch.
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    const staffRows = must(await cashier.api.get("/money-accounts?purpose=counter"), 200);
    assert.ok(!names(staffRows).includes("Cash with owner"));
});

test("purpose=handover: Cash with owner first, then the branch's accounts, then Head office; no drawer, no other branch", async () => {
    const { ctx } = await setup();
    const rows = must(await ctx.api.get(`/money-accounts?branchId=${id(ctx.branch)}&purpose=handover`), 200);
    assert.deepEqual(names(rows), ["Cash with owner", "Jazz B1", "HBL"]);
    assert.ok(rows.every((r) => !r.isDrawer));
});

test("an unknown purpose is a 400", async () => {
    const { ctx } = await setup();
    const res = await ctx.api.get(`/money-accounts?branchId=${id(ctx.branch)}&purpose=everything`);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "VALIDATION_ERROR");
});

test("isSystem guard: Cash with owner and drawers cannot be turned off or moved; rename and normal accounts still work", async () => {
    const { ctx, B2, hbl } = await setup();
    const all = must(await ctx.api.get("/money-accounts/all"), 200);
    const cwo = all.find((a) => a.name === "Cash with owner");
    assert.equal(cwo.isSystem, true);
    assert.equal(cwo.branchId, null);
    const drawer = all.find((a) => a.isDrawer && a.branchId === id(ctx.branch));

    for (const acct of [cwo, drawer]) {
        const del = await ctx.api.delete(`/money-accounts/${acct._id}`, {});
        assert.equal(del.status, 409);
        assert.equal(del.body.code, "BUSINESS_RULE");
        assert.ok(del.body.errors.isActive);
        const off = await ctx.api.put(`/money-accounts/${acct._id}`, { isActive: false });
        assert.equal(off.status, 409);
        const move = await ctx.api.put(`/money-accounts/${acct._id}`, { branchId: id(B2) });
        assert.equal(move.status, 409);
        assert.ok(move.body.errors.branchId);
        assert.equal((await Account.findById(acct._id).lean()).isActive, true);
    }
    // The drawer keeps its old wording; Cash with owner has the generic one.
    assert.equal((await ctx.api.delete(`/money-accounts/${drawer._id}`, {})).body.message, "The cash drawer of a branch cannot be turned off.");
    assert.equal((await ctx.api.delete(`/money-accounts/${cwo._id}`, {})).body.message, "This is a system account and cannot be turned off.");
    // A rename is fine, and an ordinary account can still be turned off.
    assert.equal((await ctx.api.put(`/money-accounts/${cwo._id}`, { name: "With the owner" })).status, 200);
    assert.equal((await ctx.api.delete(`/money-accounts/${hbl._id}`, {})).status, 200);
});
