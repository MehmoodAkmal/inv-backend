// General ledger Phase 5a: owner money moves. The rule (pure), the books
// (balanced entries, branch partitions, ho_account), the reports (trial
// balance, balance sheet, P&L, account ledger), Checks and repost.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch } from "./helpers.js";
import { assertEntriesBalanced, ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { moneyMoveDraft } from "../src/services/ledger/rules.js";
import { LedgerRuleError } from "../src/services/ledger/errors.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { localDateString } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import MoneyMovement from "../src/Schemas/moneyMovement.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const must = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
let n = 0;
const key = () => ({ "Idempotency-Key": `mv-${Date.now()}-${++n}` });
const id = (x) => String(x._id ?? x);
const today = () => localDateString(new Date());

/** A started ledger (go-live 1 May 2026) with two branches, a bank, a JazzCash and the drawers opened at 5,000. */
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
    const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B1), last4: "2222" }), 201);
    const d1 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B1)}` }).lean();
    const d2 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B2)}` }).lean();
    const owner = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cash_with_owner" }).lean();
    return { ctx, B1, B2, hbl, jazz, d1, d2, owner };
}
const move = (ctx, body, headers = key()) => ctx.api.post("/ledger/moves", { day: today(), ...body }, headers);
/** Net debit in rupees of an account (its systemKey, or its id) in one branch partition (null = Head office). */
const netOf = async (ctx, account, branchId) => {
    const st = await ledgerState(ctx.org._id);
    return st.net(account.systemKey ?? String(account._id), branchId) / 100;
};

describe("moneyMoveDraft (pure)", () => {
    const base = { _id: new mongoose.Types.ObjectId(), amount: 250.5, date: new Date("2026-06-01T07:00:00Z"), note: "rent help", createdBy: new mongoose.Types.ObjectId() };
    const a = new mongoose.Types.ObjectId();
    const b = new mongoose.Types.ObjectId();
    const br = new mongoose.Types.ObjectId();
    const paisa = (d) => d.lines.reduce((s, l) => s + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);

    test("capital: Dr money (its branch) / Cr owner_capital (Head office)", () => {
        const d = moneyMoveDraft({ move: { ...base, kind: "capital", toAccountId: a, toBranchId: br } });
        assert.equal(d.postingKey, `move:${base._id}`);
        assert.equal(d.sourceType, "money_move");
        assert.equal(String(d.sourceId), String(base._id));
        assert.equal(d.memo, "Capital introduced: rent help");
        assert.deepEqual(d.lines, [
            { account: { moneyAccountId: a }, branchId: br, debit: 250.5, credit: 0 },
            { account: "owner_capital", branchId: null, debit: 0, credit: 250.5 },
        ]);
        assert.equal(paisa(d), 0);
    });
    test("drawings: Dr drawings (Head office) / Cr money", () => {
        const d = moneyMoveDraft({ move: { ...base, kind: "drawings", fromAccountId: a, fromBranchId: null } });
        assert.deepEqual(d.lines, [
            { account: "drawings", branchId: null, debit: 250.5, credit: 0 },
            { account: { moneyAccountId: a }, branchId: null, debit: 0, credit: 250.5 },
        ]);
    });
    test("transfer: Dr to / Cr from, each in its own branch", () => {
        const d = moneyMoveDraft({ move: { ...base, kind: "transfer", fromAccountId: a, fromBranchId: br, toAccountId: b, toBranchId: null }, userId: "u" });
        assert.deepEqual(d.lines, [
            { account: { moneyAccountId: b }, branchId: null, debit: 250.5, credit: 0 },
            { account: { moneyAccountId: a }, branchId: br, debit: 0, credit: 250.5 },
        ]);
        assert.equal(d.createdBy, "u");
    });
    test("bad amount, same account, unknown kind and a missing side are rule errors", () => {
        const bad = (m) => assert.throws(() => moneyMoveDraft({ move: { ...base, ...m } }), LedgerRuleError);
        bad({ kind: "capital", amount: 0, toAccountId: a });
        bad({ kind: "capital", amount: -1, toAccountId: a });
        bad({ kind: "capital" });
        bad({ kind: "drawings" });
        bad({ kind: "transfer", fromAccountId: a, toAccountId: a });
        bad({ kind: "transfer", fromAccountId: a });
        bad({ kind: "other", toAccountId: a });
    });
});

describe("the books after moves", () => {
    test("capital, drawings and transfers keep every entry balanced, per branch partition and ho_account at 0", async () => {
        const { ctx, B1, B2, hbl, jazz, d1, d2, owner } = await shop();
        must(await move(ctx, { kind: "capital", amount: 1000, toAccountId: id(d1) }), 201);               // into drawer B1
        must(await move(ctx, { kind: "capital", amount: 2000, toAccountId: id(hbl) }), 201);              // into the HO bank
        must(await move(ctx, { kind: "drawings", amount: 300, fromAccountId: id(d2) }), 201);            // out of drawer B2
        must(await move(ctx, { kind: "transfer", amount: 1500, fromAccountId: id(d1), toAccountId: id(hbl) }), 201);   // deposit B1 -> HO bank
        must(await move(ctx, { kind: "transfer", amount: 400, fromAccountId: id(hbl), toAccountId: id(jazz) }), 201);  // bank -> wallet of B1
        must(await move(ctx, { kind: "transfer", amount: 250, fromAccountId: id(d1), toAccountId: id(d2) }), 201);     // drawer B1 -> drawer B2
        must(await move(ctx, { kind: "transfer", amount: 100, fromAccountId: id(owner), toAccountId: id(d2) }), 201);  // Cash with owner -> drawer B2

        const entries = await JournalEntry.find({ organizationId: ctx.org._id, sourceType: "money_move" }).lean();
        assert.equal(entries.length, 7);
        assertEntriesBalanced(entries);
        const st = await ledgerState(ctx.org._id);
        assert.equal(st.total("ho_account"), 0);
        assert.equal(st.debit, st.credit);

        // Money account balances, per branch partition.
        assert.equal(await netOf(ctx, d1, B1._id), 5000 + 1000 - 1500 - 250);
        assert.equal(await netOf(ctx, d2, B2._id), 5000 - 300 + 250 + 100);
        assert.equal(await netOf(ctx, hbl, null), 2000 + 1500 - 400);
        assert.equal(await netOf(ctx, jazz, B1._id), 400);
        assert.equal(await netOf(ctx, owner, null), -100);
        assert.equal(st.net("owner_capital", null), -300000, "capital 1,000 + 2,000 (credit, HO)");
        assert.equal(st.net("drawings", null), 30000);

        // A drawer to drawer move puts ho_account lines in BOTH branches, and they cancel.
        const has = (e, acct) => e.lines.some((l) => String(l.accountId) === id(acct));
        const dd = entries.find((e) => has(e, d1) && has(e, d2));
        assert.ok(dd, "the cross-branch transfer has two ho_account lines");
        const ho = await Account.findOne({ organizationId: ctx.org._id, systemKey: "ho_account" }).lean();
        const hoLines = dd.lines.filter((l) => String(l.accountId) === id(ho));
        assert.equal(hoLines.length, 2);
        assert.deepEqual(hoLines.map((l) => String(l.branchId)).sort(), [id(B1), id(B2)].sort());
    });

    test("trial balance stays balanced and the General ledger shows the move", async () => {
        const { ctx, hbl, d1 } = await shop();
        const m = must(await move(ctx, { kind: "transfer", amount: 700, fromAccountId: id(d1), toAccountId: id(hbl), note: "bank deposit" }), 201);
        const tb = must(await ctx.api.get(`/ledger/trial-balance?asOf=${today()}&branch=all`));
        assert.equal(tb.balanced, true);
        assert.equal(tb.hoAccountNet, 0);
        const bank = tb.rows.find((r) => r.account.name === "HBL");
        assert.equal(bank.debit, 700);
        const lines = must(await ctx.api.get(`/ledger/accounts/${id(hbl)}/lines?from=${today()}&to=${today()}`));
        const row = lines.rows.find((r) => String(r.entry?._id ?? r.entryId) === m.entryId);
        assert.ok(row, JSON.stringify(lines.rows[0]));
        assert.equal(row.sourceType ?? row.entry?.sourceType, "money_move");
        const entry = must(await ctx.api.get(`/ledger/entries/${m.entryId}`));
        assert.equal(entry.sourceType, "money_move");
    });

    test("balance sheet: Owner capital up, Drawings down (negative), difference 0, and profit is untouched", async () => {
        const { ctx, hbl, d1 } = await shop();
        const sheet0 = must(await ctx.api.get(`/ledger/balance-sheet?asOf=${today()}&branch=all`));
        const pl0 = must(await ctx.api.get("/ledger/profit-loss?period=month"));
        must(await move(ctx, { kind: "capital", amount: 3000, toAccountId: id(hbl) }), 201);
        must(await move(ctx, { kind: "drawings", amount: 500, fromAccountId: id(d1) }), 201);
        const sheet = must(await ctx.api.get(`/ledger/balance-sheet?asOf=${today()}&branch=all`));
        const eq = (k) => sheet.equity.lines.find((l) => l.key === k);
        assert.equal(eq("capital").amount, 3000);
        assert.equal(eq("drawings").amount, -500);
        assert.equal(sheet.difference, 0);
        assert.equal(sheet.balanced, true);
        assert.equal(sheet.assets.total, sheet0.assets.total + 2500);
        const profit = (s) => s.equity.lines.filter((l) => l.key.startsWith("profit")).reduce((t, l) => t + l.amount, 0);
        assert.equal(profit(sheet), profit(sheet0));
        const pl = must(await ctx.api.get("/ledger/profit-loss?period=month"));
        assert.deepEqual(pl.current ?? pl, pl0.current ?? pl0, "P&L does not move for equity");
    });

    test("a move dated 30 Jun and one dated 1 Jul land in different months and financial years", async () => {
        const { ctx, hbl } = await shop();
        const a = must(await move(ctx, { kind: "capital", amount: 100, toAccountId: id(hbl), day: "2026-06-30" }), 201);
        const b = must(await move(ctx, { kind: "capital", amount: 200, toAccountId: id(hbl), day: "2026-07-01" }), 201);
        const ea = await JournalEntry.findById(a.entryId).lean();
        const eb = await JournalEntry.findById(b.entryId).lean();
        assert.equal(ea.monthKey, "2026-06");
        assert.equal(eb.monthKey, "2026-07");
        assert.equal(ea.date.toISOString(), "2026-06-30T07:00:00.000Z", "a past day is dated noon Karachi");
        const sheetJun = must(await ctx.api.get("/ledger/balance-sheet?asOf=2026-06-30&branch=all"));
        const sheetJul = must(await ctx.api.get("/ledger/balance-sheet?asOf=2026-07-01&branch=all"));
        assert.equal(sheetJun.equity.lines.find((l) => l.key === "capital").amount, 100);
        assert.equal(sheetJul.equity.lines.find((l) => l.key === "capital").amount, 300);
        assert.equal(sheetJun.difference, 0);
        assert.equal(sheetJul.difference, 0);
    });

    test("a move on the start day is dated no earlier than go-live", async () => {
        const { ctx, hbl } = await shop();
        const m = must(await move(ctx, { kind: "capital", amount: 100, toAccountId: id(hbl), day: "2026-05-01" }), 201);
        const e = await JournalEntry.findById(m.entryId).lean();
        assert.ok(e.date >= new Date("2026-05-01T07:00:00Z"));
        assert.equal(e.monthKey, "2026-05");
    });
});

describe("Checks and repost learn money_move", () => {
    const sections = ["books", "drawer", "period", "sources"];
    const failing = (out) => out.checks.filter((c) => c.status === "fail").map((c) => c.key);

    test("all four sections stay green with moves, a reversed move and moves across 2 branches", async () => {
        const { ctx, hbl, d1, d2 } = await shop();
        must(await move(ctx, { kind: "capital", amount: 900, toAccountId: id(d1) }), 201);
        const t = must(await move(ctx, { kind: "transfer", amount: 300, fromAccountId: id(d1), toAccountId: id(d2) }), 201);
        must(await move(ctx, { kind: "transfer", amount: 200, fromAccountId: id(d2), toAccountId: id(hbl) }), 201);
        must(await ctx.api.post(`/ledger/moves/${t._id}/reverse`, { reason: "typed wrong branch" }));
        for (const section of sections) {
            const out = await runChecksSection({ organizationId: ctx.org._id, section, query: {} });
            assert.deepEqual(failing(out), [], `${section}: ${JSON.stringify(out.checks.filter((c) => c.status === "fail"))}`);
        }
        const src = await runChecksSection({ organizationId: ctx.org._id, section: "sources", query: {} });
        const orphan = src.checks.find((c) => c.key === "orphanEntries");
        assert.equal(orphan.orphans, 0, "a reversed move is not an orphan");
    });

    test("repost restores a deleted move entry with the same lines; a hand-edited document shows as drift", async () => {
        const { ctx, hbl, d1 } = await shop();
        const m = must(await move(ctx, { kind: "transfer", amount: 650, fromAccountId: id(d1), toAccountId: id(hbl) }), 201);
        const before = await JournalEntry.findById(m.entryId).lean();
        await JournalEntry.collection.deleteOne({ _id: before._id });

        const src = await runChecksSection({ organizationId: ctx.org._id, section: "sources", query: {} });
        const missing = src.checks.find((c) => c.key === "missingEntries");
        assert.equal(missing.missing, 1);
        assert.equal(missing.items[0].type, "money_move");
        assert.equal(missing.items[0].postingKey, `move:${m._id}`);

        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(dry.missingByType.money_move, 1);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, postingKey: `move:${m._id}` }), 0);
        const run = await repostMissing({ organizationId: ctx.org._id });
        assert.equal(run.missingByType.money_move, 1);
        const after = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: `move:${m._id}` }).lean();
        const shape = (e) => e.lines.map((l) => `${l.accountId}|${l.branchId ?? "head"}|${l.debit}|${l.credit}`).sort();
        assert.deepEqual(shape(after), shape(before));
        assert.equal(after.monthKey, before.monthKey);
        const again = await repostMissing({ organizationId: ctx.org._id });
        assert.equal(again.missing.length, 0, "idempotent");
        assert.equal(again.drift.length, 0);

        // Hand-edited document: drift (the entry is kept).
        await MoneyMovement.collection.updateOne({ _id: new mongoose.Types.ObjectId(m._id) }, { $set: { amount: 651 } });
        const drift = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(drift.drift.length, 1);
        assert.equal(drift.drift[0].type, "money_move");
        assert.equal(drift.missing.length, 0);
    });

    test("a reversed move is still found by key: no false missing, no false drift", async () => {
        const { ctx, hbl } = await shop();
        const m = must(await move(ctx, { kind: "capital", amount: 80, toAccountId: id(hbl) }), 201);
        must(await ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "entered twice" }));
        const r = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(r.scanned.money_move, 1);
        assert.equal(r.missing.length, 0);
        assert.equal(r.drift.length, 0);
    });
});
