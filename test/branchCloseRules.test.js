// QA Phase 1 fixes, step A5 (items 1, 15, 21): a branch can only be closed
// when it holds nothing, a closed branch can be reopened, branch names are
// unique, and a rename renames the branch's cash drawer.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, staffUser } from "./helpers.js";
import { M, id } from "./reportFixtures.js";
import Account, { drawerSystemKey } from "../src/Schemas/account.js";
import { ensureDrawer } from "../src/services/moneyAccountService.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `branch-rules-${Date.now()}-${++n}` });
const codes = (res) => res.body.blockers.map((b) => b.code).sort();

/** An org that may have 5 active branches: Main (empty) and Gulberg (empty). */
async function shop(maxBranches = 5) {
    const ctx = await seedOrg();
    await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { maxBranches } });
    const gul = await addBranch(ctx, "Gulberg");
    // Branches made through the API get a drawer; these were made directly.
    await ensureDrawer(ctx.branch);
    await ensureDrawer(gul);
    return { ctx, gul };
}
const close = (ctx, branch) => ctx.api.delete(`/branches/${id(branch)}`);
const check = async (ctx, branch) => (await ctx.api.get(`/branches/${id(branch)}/close-check`)).body.data;
const drawerOf = (ctx, branch) => Account.findOne({ organizationId: ctx.org._id, systemKey: drawerSystemKey(branch._id ?? branch) }).lean();
const startWith = (ctx, openingLines) => startLedger({
    organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date("2026-05-01T07:00:00Z"), openingLines,
});

describe("closing a branch: blockers", () => {
    test("an empty branch closes; the response lists no blockers", async () => {
        const { ctx, gul } = await shop();
        const cc = await check(ctx, gul);
        assert.equal(cc.canClose, true);
        assert.deepEqual(cc.blockers, []);
        const res = await close(ctx, gul);
        assert.equal(res.status, 200, res.body.message);
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, false);
    });

    test("stock above 0 blocks, with item count; stock at 0 does not", async () => {
        const { ctx, gul } = await shop();
        const a = await createItem(ctx);
        const b = await createItem(ctx);
        await stockIn(ctx, a._id, 7, 100, gul._id);
        await stockIn(ctx, b._id, 3, 100, gul._id);
        const res = await close(ctx, gul);
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.equal(res.body.reason, "BRANCH_NOT_EMPTY");
        assert.deepEqual(codes(res), ["STOCK"]);
        assert.equal(res.body.blockers[0].count, 2);
        assert.equal(res.body.blockers[0].quantity, 10);
        assert.match(res.body.message, /2 products still in stock/);
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, true);

        await M("Stock").collection.updateMany({ branchId: gul._id }, { $set: { quantity: 0 } });
        assert.equal((await close(ctx, gul)).status, 200);
    });

    test("a transfer on the way blocks the sender and the receiver; received clears it", async () => {
        const { ctx, gul } = await shop();
        const a = await createItem(ctx);
        await stockIn(ctx, a._id, 10, 100);
        const sent = await ctx.api.post("/transfers", { fromBranchId: id(ctx.branch), toBranchId: id(gul), items: [{ itemId: a._id, quantity: 4 }] }, key());
        assert.equal(sent.status, 201, sent.body.message);
        const r = await close(ctx, gul);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["TRANSFERS_IN_TRANSIT"]);
        assert.equal(r.body.blockers[0].count, 1);
        assert.match(r.body.message, /transfer is still on the way/);
        // the sender is blocked too (it still has stock, so STOCK is listed as well)
        assert.ok(codes(await close(ctx, ctx.branch)).includes("TRANSFERS_IN_TRANSIT"));

        const got = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(got.status, 200, got.body.message);
        await M("Stock").collection.updateMany({ branchId: gul._id }, { $set: { quantity: 0 } });
        assert.equal((await close(ctx, gul)).status, 200);
    });

    test("pending day close blocks; approved or rejected does not", async () => {
        const { ctx, gul } = await shop();
        const dc = await M("DayClose").create({
            organizationId: ctx.org._id, branchId: gul._id, date: "2026-12-20", expectedCash: 0, countedCash: 0,
            difference: 0, leftInDrawer: 0, status: "pending", closedBy: ctx.admin._id,
        });
        const r = await close(ctx, gul);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["PENDING_DAY_CLOSE"]);
        assert.match(r.body.message, /waiting for the owner's approval/);
        await M("DayClose").collection.updateOne({ _id: dc._id }, { $set: { status: "approved" } });
        assert.equal((await close(ctx, gul)).status, 200);
    });

    test("no ledger: the last non-rejected day close decides the drawer", async () => {
        const { ctx, gul } = await shop();
        const mk = (date, left, status) => M("DayClose").create({
            organizationId: ctx.org._id, branchId: gul._id, date, expectedCash: left, countedCash: left,
            difference: 0, leftInDrawer: left, status, closedBy: ctx.admin._id, closedAt: new Date(`${date}T12:00:00Z`),
        });
        await mk("2026-12-18", 0, "approved");
        await mk("2026-12-19", 1250.5, "approved");
        const r = await close(ctx, gul);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["CASH_IN_DRAWER"]);
        assert.equal(r.body.blockers[0].amount, 1250.5);
        // a later REJECTED close is ignored, the earlier one still counts
        await mk("2026-12-20", 0, "rejected");
        assert.deepEqual(codes(await close(ctx, gul)), ["CASH_IN_DRAWER"]);
        // the cash is handed over: a newer approved close leaves 0
        await mk("2026-12-21", 0, "approved");
        assert.equal((await close(ctx, gul)).status, 200);
    });

    test("old close without leftInDrawer falls back to countedCash", async () => {
        const { ctx, gul } = await shop();
        await M("DayClose").collection.insertOne({
            organizationId: ctx.org._id, branchId: gul._id, date: "2026-01-02", expectedCash: 90, countedCash: 90,
            difference: 0, closedBy: ctx.admin._id, closedAt: new Date("2026-01-02T12:00:00Z"),
        });
        assert.deepEqual(codes(await close(ctx, gul)), ["CASH_IN_DRAWER"]);
    });

    test("ledger started: the ledger drawer balance decides, even when the last close says 0", async () => {
        const { ctx, gul } = await shop();
        await startWith(ctx, [
            { account: { drawerOf: gul._id }, branchId: gul._id, debit: 300, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 300 },
        ].map((l, i) => (i === 1 ? { ...l, branchId: gul._id } : l)));
        await M("DayClose").create({
            organizationId: ctx.org._id, branchId: gul._id, date: "2026-12-20", expectedCash: 0, countedCash: 0,
            difference: 0, leftInDrawer: 0, status: "approved", closedBy: ctx.admin._id,
        });
        const r = await close(ctx, gul);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["CASH_IN_DRAWER"]);
        assert.equal(r.body.blockers[0].amount, 300);
    });

    test("ledger started: a drawer at exactly 0 lets the branch close and the Checks stay green", async () => {
        const { ctx, gul } = await shop();
        await startWith(ctx, null);
        assert.equal((await close(ctx, gul)).status, 200);
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books", query: {} });
        for (const c of out.checks) assert.notEqual(c.status, "fail", c.key);
    });

    test("ledger started: a non-drawer money account of the branch with money blocks; empty or inactive does not", async () => {
        const { ctx, gul } = await shop();
        const jazz = (await ctx.api.post("/money-accounts", { name: "JazzCash G", moneyKind: "jazzcash", branchId: id(gul), last4: "1111" })).body.data;
        const hbl = (await ctx.api.post("/money-accounts", { name: "HBL HO", moneyKind: "bank", branchId: null, last4: "2222" })).body.data;
        await startWith(ctx, [
            { account: { moneyAccountId: new mongoose.Types.ObjectId(id(jazz)) }, branchId: gul._id, debit: 500, credit: 0 },
            { account: { moneyAccountId: new mongoose.Types.ObjectId(id(hbl)) }, branchId: null, debit: 900, credit: 0 },
            { account: "opening_balance_equity", branchId: gul._id, debit: 0, credit: 500 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 900 },
        ]);
        const r = await close(ctx, gul);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["MONEY_ACCOUNTS"]);
        const b = r.body.blockers[0];
        assert.equal(b.count, 1); // the Head office bank is not this branch's
        assert.equal(b.amount, 500);
        assert.equal(b.accounts[0].name, "JazzCash G");
        assert.match(r.body.message, /JazzCash G/);
        // turned off with money still in it: not counted (it is not an active account)
        await M("Account").updateOne({ _id: jazz._id ?? jazz }, { $set: { isActive: false } });
        assert.equal((await close(ctx, gul)).status, 200);
    });

    test("only the last active branch can never be closed", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        const r = await close(ctx, ctx.branch);
        assert.equal(r.status, 409);
        assert.deepEqual(codes(r), ["LAST_BRANCH"]);
        assert.match(r.body.message, /only active branch/);
    });

    test("several blockers are all listed; message joins them", async () => {
        const { ctx, gul } = await shop();
        const a = await createItem(ctx);
        await stockIn(ctx, a._id, 2, 100, gul._id);
        await M("DayClose").create({
            organizationId: ctx.org._id, branchId: gul._id, date: "2026-12-20", expectedCash: 5, countedCash: 5,
            difference: 0, leftInDrawer: 5, status: "pending", closedBy: ctx.admin._id,
        });
        const r = await close(ctx, gul);
        assert.deepEqual(codes(r), ["CASH_IN_DRAWER", "PENDING_DAY_CLOSE", "STOCK"]);
    });

    test("customer dues are a warning only: the branch closes and the response carries it", async () => {
        const { ctx, gul } = await shop();
        await M("Customer").create({ organizationId: ctx.org._id, branchId: gul._id, name: "Owes", currentBalance: 700 });
        await M("Customer").create({ organizationId: ctx.org._id, branchId: gul._id, name: "Clear", currentBalance: 0 });
        await M("Customer").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Elsewhere", currentBalance: 99 });
        const cc = await check(ctx, gul);
        assert.equal(cc.canClose, true);
        assert.equal(cc.warnings.length, 1);
        assert.equal(cc.warnings[0].code, "CUSTOMER_DUES");
        assert.equal(cc.warnings[0].count, 1);
        assert.equal(cc.warnings[0].amount, 700);
        const res = await close(ctx, gul);
        assert.equal(res.status, 200);
        assert.equal(res.body.warnings[0].code, "CUSTOMER_DUES");
    });

    test("closing twice: 400; unknown or malformed id: 404", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        const again = await close(ctx, gul);
        assert.equal(again.status, 400);
        assert.match(again.body.message, /already inactive/);
        assert.equal((await ctx.api.delete(`/branches/${new mongoose.Types.ObjectId()}`)).status, 404);
        assert.equal((await ctx.api.get("/branches/nope/close-check")).status, 404);
        assert.equal((await ctx.api.post("/branches/nope/reopen", {})).status, 404);
    });
});

describe("permissions and organization isolation", () => {
    test("manager and cashier cannot close, check or reopen by default (403)", async () => {
        const { ctx, gul } = await shop();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const csh = await staffUser(ctx, "cashier", ctx.branch._id);
        for (const u of [mgr, csh]) {
            assert.equal((await u.api.delete(`/branches/${id(gul)}`)).status, 403);
            assert.equal((await u.api.get(`/branches/${id(gul)}/close-check`)).status, 403);
            assert.equal((await u.api.post(`/branches/${id(gul)}/reopen`, {})).status, 403);
        }
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, true);
    });

    test("a manager given branches.deactivate can close, check and reopen", async () => {
        const { ctx, gul } = await shop();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        await M("Permission").create({
            organizationId: ctx.org._id, role: "manager", userId: mgr.user._id,
            permissions: { branches: { view: true, deactivate: true } },
        });
        const cc = await mgr.api.get(`/branches/${id(gul)}/close-check`);
        assert.equal(cc.status, 200, cc.body.message);
        const res = await mgr.api.delete(`/branches/${id(gul)}`);
        assert.equal(res.status, 200);
        assert.equal((await mgr.api.post(`/branches/${id(gul)}/reopen`, {})).status, 200);
    });

    test("another organization's branch is 404 for check, close and reopen, and stays untouched", async () => {
        const { ctx, gul } = await shop();
        const other = await seedOrg();
        await M("Organization").updateOne({ _id: other.org._id }, { $set: { maxBranches: 5 } });
        assert.equal((await other.api.get(`/branches/${id(gul)}/close-check`)).status, 404);
        assert.equal((await other.api.delete(`/branches/${id(gul)}`)).status, 404);
        assert.equal((await other.api.post(`/branches/${id(gul)}/reopen`, {})).status, 404);
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, true);
        // stock in the other org never counts against ours
        const a = await createItem(other);
        await stockIn(other, a._id, 5, 100);
        assert.equal((await close(ctx, gul)).status, 200);
    });
});

describe("reopening a branch", () => {
    test("reopen turns the branch on and keeps the same drawer", async () => {
        const { ctx, gul } = await shop();
        const before = await drawerOf(ctx, gul);
        assert.equal((await close(ctx, gul)).status, 200);
        const res = await ctx.api.post(`/branches/${id(gul)}/reopen`, {});
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.isActive, true);
        assert.equal(res.body.data.name, "Gulberg");
        const after = await drawerOf(ctx, gul);
        assert.equal(String(after._id), String(before._id));
        assert.equal(await M("Account").countDocuments({ organizationId: ctx.org._id, systemKey: drawerSystemKey(gul._id) }), 1);
    });

    test("reopen an active branch: 400", async () => {
        const { ctx, gul } = await shop();
        const res = await ctx.api.post(`/branches/${id(gul)}/reopen`, {});
        assert.equal(res.status, 400);
        assert.match(res.body.message, /already active/);
    });

    test("reopen when the plan is full: 400 with the create-branch text", async () => {
        const { ctx, gul } = await shop(2);
        assert.equal((await close(ctx, gul)).status, 200);
        await addBranch(ctx, "Third"); // fills the plan again: Main + Third = 2
        const res = await ctx.api.post(`/branches/${id(gul)}/reopen`, {});
        assert.equal(res.status, 400);
        assert.match(res.body.message, /Your plan allows 2 active branches and you already have 2/);
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, false);
    });

    test("reopen when another active branch took the name: 409 DUPLICATE on name", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        await addBranch(ctx, "gulberg  ");
        const res = await ctx.api.post(`/branches/${id(gul)}/reopen`, {});
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "DUPLICATE");
        assert.ok(res.body.errors.name);
        assert.equal(res.body.reason, "exists");
        assert.equal((await M("Branch").findById(gul._id).lean()).isActive, false);
    });

    test("a closed branch with the same name does not stop a reopen", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        await M("Branch").create({ organizationId: ctx.org._id, name: "Gulberg", isActive: false });
        assert.equal((await ctx.api.post(`/branches/${id(gul)}/reopen`, {})).status, 200);
    });

    test("reopen recreates a missing drawer", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        await M("Account").deleteOne({ organizationId: ctx.org._id, systemKey: drawerSystemKey(gul._id) });
        assert.equal((await ctx.api.post(`/branches/${id(gul)}/reopen`, {})).status, 200);
        assert.ok(await drawerOf(ctx, gul));
    });
});

describe("duplicate branch names (item 15)", () => {
    test("create: same name in other case or with extra spaces is refused with an inline error", async () => {
        const { ctx } = await shop();
        for (const name of ["Gulberg", "gulberg", "  GULBERG ", "Main   Branch", "main branch"]) {
            const res = await ctx.api.post("/branches", { name });
            assert.equal(res.status, 409, name);
            assert.equal(res.body.code, "DUPLICATE");
            assert.ok(res.body.errors.name);
            assert.equal(res.body.reason, "exists");
            assert.match(res.body.message, /already exists/);
        }
        assert.equal(await M("Branch").countDocuments({ organizationId: ctx.org._id }), 2);
    });

    test("create: a closed branch's name is taken too, and the message says reopen", async () => {
        const { ctx, gul } = await shop();
        assert.equal((await close(ctx, gul)).status, 200);
        const res = await ctx.api.post("/branches", { name: "gulberg" });
        assert.equal(res.status, 409);
        assert.equal(res.body.reason, "exists_inactive");
        assert.match(res.body.message, /closed branch .*Reopen it/);
    });

    test("create: a new name works, is saved trimmed with spaces collapsed; regex characters are literal", async () => {
        const { ctx } = await shop();
        const res = await ctx.api.post("/branches", { name: "  Model   Town (2) " });
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.name, "Model Town (2)");
        const dot = await ctx.api.post("/branches", { name: "Saddar.+" });
        assert.equal(dot.status, 201);
        assert.equal((await ctx.api.post("/branches", { name: "Saddar" })).status, 201); // not matched by "Saddar.+"
    });

    test("create: the same name in another organization is allowed", async () => {
        const { ctx } = await shop();
        const other = await seedOrg();
        await M("Organization").updateOne({ _id: other.org._id }, { $set: { maxBranches: 5 } });
        assert.equal((await other.api.post("/branches", { name: "Gulberg" })).status, 201);
        assert.equal((await other.api.post("/branches", { name: "main branch" })).status, 409); // its own seed branch
        void ctx;
    });

    test("edit: renaming to another branch's name is refused; to its own name (any case) is fine", async () => {
        const { ctx, gul } = await shop();
        const dup = await ctx.api.put(`/branches/${id(gul)}`, { name: " main BRANCH" });
        assert.equal(dup.status, 409);
        assert.equal(dup.body.code, "DUPLICATE");
        assert.ok(dup.body.errors.name);
        assert.equal((await M("Branch").findById(gul._id).lean()).name, "Gulberg");
        assert.equal((await ctx.api.put(`/branches/${id(gul)}`, { name: "GULBERG" })).status, 200);
        assert.equal((await ctx.api.put(`/branches/${id(gul)}`, { address: "Street 1" })).status, 200);
    });

    test("edit: a failed rename changes neither the branch nor the drawer", async () => {
        const { ctx, gul } = await shop();
        await ctx.api.put(`/branches/${id(gul)}`, { name: "Main Branch" });
        assert.equal((await drawerOf(ctx, gul)).name, "Cash drawer (Gulberg)");
    });
});

describe("branch rename renames the drawer (item 21)", () => {
    test("rename updates the generated drawer name; the account id and key stay", async () => {
        const { ctx, gul } = await shop();
        const d0 = await drawerOf(ctx, gul);
        assert.equal(d0.name, "Cash drawer (Gulberg)");
        const res = await ctx.api.put(`/branches/${id(gul)}`, { name: "  Gulberg   III " });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.name, "Gulberg III");
        const d1 = await drawerOf(ctx, gul);
        assert.equal(String(d1._id), String(d0._id));
        assert.equal(d1.name, "Cash drawer (Gulberg III)");
        // the Money accounts list shows the new name
        const list = await ctx.api.get(`/money-accounts?branchId=${id(gul)}`);
        assert.equal(list.status, 200);
        assert.ok(JSON.stringify(list.body).includes("Cash drawer (Gulberg III)"));
        assert.ok(!JSON.stringify(list.body).includes("Cash drawer (Gulberg)"));
    });

    test("a drawer name the owner customised is kept", async () => {
        const { ctx, gul } = await shop();
        await M("Account").collection.updateOne({ organizationId: ctx.org._id, systemKey: drawerSystemKey(gul._id) }, { $set: { name: "Gulberg till" } });
        assert.equal((await ctx.api.put(`/branches/${id(gul)}`, { name: "Gulberg Two" })).status, 200);
        assert.equal((await drawerOf(ctx, gul)).name, "Gulberg till");
    });

    test("an address-only edit leaves the drawer alone; other branches' and other orgs' drawers are untouched", async () => {
        const { ctx, gul } = await shop();
        const other = await seedOrg();
        const otherDrawer = await M("Account").create({
            organizationId: other.org._id, code: "DRAWER-X", name: "Cash drawer (Gulberg)", type: "asset", group: "cash",
            systemKey: drawerSystemKey(gul._id), isSystem: true, isMoney: true, moneyKind: "cash", branchId: gul._id,
        });
        const mainBefore = await drawerOf(ctx, ctx.branch);
        await ctx.api.put(`/branches/${id(gul)}`, { address: "Somewhere" });
        assert.equal((await drawerOf(ctx, gul)).name, "Cash drawer (Gulberg)");
        await ctx.api.put(`/branches/${id(gul)}`, { name: "Gulberg Renamed" });
        assert.equal((await M("Account").findById(otherDrawer._id).lean()).name, "Cash drawer (Gulberg)");
        const mainAfter = await drawerOf(ctx, ctx.branch);
        assert.equal(mainAfter?.name, mainBefore?.name);
    });

    test("with a started ledger: rename keeps the ledger entries and the Checks green", async () => {
        const { ctx, gul } = await shop();
        await startWith(ctx, [
            { account: { drawerOf: gul._id }, branchId: gul._id, debit: 80, credit: 0 },
            { account: "opening_balance_equity", branchId: gul._id, debit: 0, credit: 80 },
        ]);
        const before = await M("JournalEntry").countDocuments({ organizationId: ctx.org._id });
        assert.equal((await ctx.api.put(`/branches/${id(gul)}`, { name: "Gulberg New" })).status, 200);
        assert.equal(await M("JournalEntry").countDocuments({ organizationId: ctx.org._id }), before);
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books", query: {} });
        for (const c of out.checks) assert.notEqual(c.status, "fail", c.key);
        // the books still show the 80 in the renamed branch's drawer
        const tb = await ctx.api.get("/ledger/trial-balance?branch=all");
        assert.equal(tb.status, 200);
        assert.ok(JSON.stringify(tb.body).includes("Cash drawer (Gulberg New)"));
    });

    test("closing and reopening a renamed branch keeps the renamed drawer", async () => {
        const { ctx, gul } = await shop();
        await ctx.api.put(`/branches/${id(gul)}`, { name: "Gulberg Z" });
        await close(ctx, gul);
        await ctx.api.post(`/branches/${id(gul)}/reopen`, {});
        assert.equal((await drawerOf(ctx, gul)).name, "Cash drawer (Gulberg Z)");
    });
});
