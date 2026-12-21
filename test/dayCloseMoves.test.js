// General ledger Phase 5b: day-close expected cash includes owner money
// moves that touch the branch DRAWER (in adds, out subtracts); reversed
// moves, other branches and bank/wallet-only moves do not count.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch } from "./helpers.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { localDateString } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import DayClose from "../src/Schemas/dayClose.js";
import JournalEntry from "../src/Schemas/journalEntry.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const must = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
let n = 0;
const key = () => ({ "Idempotency-Key": `dm-${Date.now()}-${++n}` });
const id = (x) => String(x._id ?? x);
const today = () => localDateString(new Date());

async function shop() {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date("2026-05-01T07:00:00Z"),
        openingLines: [
            { account: { drawerOf: B1._id }, branchId: B1._id, debit: 5000, credit: 0 },
            { account: { drawerOf: B2._id }, branchId: B2._id, debit: 5000, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 10000 },
        ],
    });
    const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }), 201);
    // A wallet that belongs to branch 1 (its branch snapshot equals the drawer's branch).
    const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B1), last4: "2222" }), 201);
    const d1 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B1)}` }).lean();
    const d2 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B2)}` }).lean();
    return { ctx, B1, B2, hbl, jazz, d1, d2 };
}
const move = (ctx, body) => ctx.api.post("/ledger/moves", { day: today(), ...body }, key());
const expected = async (ctx, branch) => must(await ctx.api.get(`/day-close/expected?branchId=${id(branch)}`));
const drawerCheck = async (ctx) => {
    const out = await runChecksSection({ organizationId: ctx.org._id, section: "drawer", query: {} });
    return out.checks.find((c) => c.key === "drawer");
};

describe("day close expected cash with money moves", () => {
    test("no moves: movesIn/movesOut are 0 and the old keys are unchanged", async () => {
        const { ctx, B1 } = await shop();
        const e = await expected(ctx, B1);
        assert.equal(e.expectedCash, 0);
        assert.equal(e.breakdown.movesIn, 0);
        assert.equal(e.breakdown.movesOut, 0);
        assert.equal(e.detail.moveCount, 0);
        for (const k of ["cashSales", "cashRefunds", "customerPaymentsCash", "expensesPaid", "supplierPayments", "salaryPayments", "expensesPaidCash", "notInDrawer"]) {
            assert.ok(k in e.breakdown, k);
        }
    });

    test("bank deposit from the drawer: expected falls, a close counted lower by the deposit has no shortage, Checks drawer is green", async () => {
        const { ctx, B1, hbl, d1 } = await shop();
        must(await move(ctx, { kind: "transfer", amount: 3000, fromAccountId: id(d1), toAccountId: id(hbl) }), 201);
        const e = await expected(ctx, B1);
        assert.equal(e.breakdown.movesOut, 3000);
        assert.equal(e.breakdown.movesIn, 0);
        assert.equal(e.expectedCash, -3000);
        assert.equal(e.detail.moveCount, 1);

        // Opening 5,000 + net -3,000 = 2,000 in the drawer.
        const close = must(await ctx.api.post("/day-close", {
            branchId: id(B1), countedCash: 2000, openingCash: 5000, leftInDrawer: 2000,
        }), 201);
        assert.equal(close.expectedCash, 2000);
        assert.equal(close.difference, 0);
        assert.equal(close.breakdown.movesOut, 3000);
        assert.equal(close.detail.moveCount, 1);
        const stored = await DayClose.findById(close.id).lean();
        assert.equal(stored.breakdown.movesOut, 3000, "the schema keeps the new keys");
        assert.equal(stored.expectedCash, 2000);

        // The detail view returns the same figures.
        const list = must(await ctx.api.get(`/day-close?branchId=${id(B1)}&month=${today().slice(0, 7)}`));
        const rec = list.closes.find((c) => c.date === today());
        assert.equal(rec.expectedCash, 2000);
        assert.equal(rec.breakdown.movesOut, 3000);

        // No true-up: the journal drawer already includes the move.
        const trueUp = await JournalEntry.find({ organizationId: ctx.org._id, sourceType: "day_close" }).lean();
        assert.equal(trueUp.filter((e) => e.lines.some((l) => String(l.accountId) === id(d1) && l.debit > 0 && l.credit === 0)).length, 0);

        const chk = await drawerCheck(ctx);
        assert.notEqual(chk.status, "fail", JSON.stringify(chk));
        assert.equal(chk.status, "ok", JSON.stringify(chk));
    });

    test("without the move in the count, the same deposit would show a shortage (counted at the old figure)", async () => {
        const { ctx, B1, hbl, d1 } = await shop();
        must(await move(ctx, { kind: "transfer", amount: 1000, fromAccountId: id(d1), toAccountId: id(hbl) }), 201);
        const close = must(await ctx.api.post("/day-close", {
            branchId: id(B1), countedCash: 5000, openingCash: 5000, leftInDrawer: 5000, note: "check",
        }), 201);
        assert.equal(close.difference, 1000, "5,000 counted vs 4,000 expected is a surplus of 1,000");
    });

    test("capital into the drawer and drawings from it", async () => {
        const { ctx, B1, d1 } = await shop();
        const owner = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cash_with_owner" }).lean();
        must(await move(ctx, { kind: "capital", amount: 4000, toAccountId: id(d1) }), 201);
        must(await move(ctx, { kind: "drawings", amount: 500, fromAccountId: id(d1) }), 201);
        must(await move(ctx, { kind: "transfer", amount: 250.5, fromAccountId: id(owner), toAccountId: id(d1) }), 201);
        const e = await expected(ctx, B1);
        assert.equal(e.breakdown.movesIn, 4250.5);
        assert.equal(e.breakdown.movesOut, 500);
        assert.equal(e.expectedCash, 3750.5);
        assert.equal(e.detail.moveCount, 3);

        const close = must(await ctx.api.post("/day-close", {
            branchId: id(B1), countedCash: 8750.5, openingCash: 5000, leftInDrawer: 8750.5,
        }), 201);
        assert.equal(close.difference, 0);
        assert.equal((await drawerCheck(ctx)).status, "ok");
    });

    test("drawer to drawer: the sending branch goes down, the receiving branch goes up", async () => {
        const { ctx, B1, B2, d1, d2 } = await shop();
        must(await move(ctx, { kind: "transfer", amount: 700, fromAccountId: id(d1), toAccountId: id(d2) }), 201);
        assert.equal((await expected(ctx, B1)).expectedCash, -700);
        assert.equal((await expected(ctx, B2)).expectedCash, 700);
    });

    test("a reversed move is ignored", async () => {
        const { ctx, B1, hbl, d1 } = await shop();
        const m = must(await move(ctx, { kind: "transfer", amount: 900, fromAccountId: id(d1), toAccountId: id(hbl) }), 201);
        assert.equal((await expected(ctx, B1)).expectedCash, -900);
        must(await ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "entered twice" }));
        const e = await expected(ctx, B1);
        assert.equal(e.expectedCash, 0);
        assert.equal(e.breakdown.movesOut, 0);
        assert.equal(e.detail.moveCount, 0);
    });

    test("a move on another branch is ignored", async () => {
        const { ctx, B1, B2, hbl, d2 } = await shop();
        must(await move(ctx, { kind: "transfer", amount: 800, fromAccountId: id(d2), toAccountId: id(hbl) }), 201);
        const e = await expected(ctx, B1);
        assert.equal(e.expectedCash, 0);
        assert.equal(e.breakdown.movesOut, 0);
        assert.equal((await expected(ctx, B2)).breakdown.movesOut, 800);
    });

    test("a bank / wallet-only move (even a wallet of the same branch) is ignored", async () => {
        const { ctx, B1, hbl, jazz } = await shop();
        // Capital into the branch's own wallet, and a wallet to bank transfer.
        must(await move(ctx, { kind: "capital", amount: 1500, toAccountId: id(jazz) }), 201);
        must(await move(ctx, { kind: "transfer", amount: 400, fromAccountId: id(jazz), toAccountId: id(hbl) }), 201);
        must(await move(ctx, { kind: "drawings", amount: 100, fromAccountId: id(hbl) }), 201);
        const e = await expected(ctx, B1);
        assert.equal(e.expectedCash, 0);
        assert.equal(e.breakdown.movesIn, 0);
        assert.equal(e.breakdown.movesOut, 0);
        assert.equal(e.detail.moveCount, 0);
    });

    test("a move dated on another day is not part of today", async () => {
        const { ctx, B1, hbl, d1 } = await shop();
        const day = "2026-06-10";
        must(await ctx.api.post("/ledger/moves", { day, kind: "transfer", amount: 600, fromAccountId: id(d1), toAccountId: id(hbl) }, key()), 201);
        assert.equal((await expected(ctx, B1)).expectedCash, 0);
        const past = must(await ctx.api.get(`/day-close/expected?branchId=${id(B1)}&date=${day}`));
        assert.equal(past.breakdown.movesOut, 600);
        assert.equal(past.expectedCash, -600);
    });
});
