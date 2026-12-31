// General ledger Phase 6b: the owner manual journal API (/ledger/journal).
// Allow-list policy, balance and partitions, the error contract, idempotency,
// ledger gates, owner-only access, reverse, repost and the Checks bridge.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { busyBusiness } from "./ledgerScenario.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { PRESET_CHART, clearChartCache } from "../src/services/ledger/chart.js";
import { MANUAL_ALLOWED_KEYS, MANUAL_NEW_KEYS, MANUAL_PL_KEYS, manualPolicy } from "../src/services/ledger/manualPolicy.js";
import { collectDrafts, repostMissing } from "../src/services/ledger/repost.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import ManualJournal from "../src/Schemas/manualJournal.js";
import MonthClose from "../src/Schemas/monthClose.js";
import Organization from "../src/Schemas/organization.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `mj-${Date.now()}-${++n}` });
const today = () => todayLocal();
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const body = (res) => res.body;
const DAY = 86400 * 1000;

async function shop({ started = true } = {}) {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    if (started) {
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date("2026-05-01T07:00:00Z"),
            openingLines: [
                { account: { drawerOf: B1._id }, branchId: B1._id, debit: 5000, credit: 0 },
                { account: { drawerOf: B2._id }, branchId: B2._id, debit: 5000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 10000 },
            ],
        });
    }
    const hbl = ok(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }), 201);
    const jazz = ok(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B1), last4: "2222" }), 201);
    return { ctx, B1, B2, hbl, jazz };
}
const sysAcct = async (ctx, systemKey) => Account.findOne({ organizationId: ctx.org._id, systemKey }).lean();
/** A body from [accountId, side, amount, branchId?] rows. */
const lines = (rows) => rows.map(([accountId, side, amount, branchId]) => ({
    accountId: id(accountId), branchId: branchId ? id(branchId) : null, [side]: amount,
}));
const post = (ctx, b, headers = key()) => ctx.api.post("/ledger/journal", { day: today(), reason: "Manual test", ...b }, headers);
/** Bank charges Rs `amt` paid from HBL. */
async function charge(s, amt = 100, extra = {}, headers = key()) {
    const bc = await sysAcct(s.ctx, "bank_charges");
    return post(s.ctx, { lines: lines([[bc._id, "debit", amt], [s.hbl, "credit", amt]]), ...extra }, headers);
}
const count = (ctx) => ManualJournal.countDocuments({ organizationId: ctx.org._id });
const entries = (ctx) => JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "manual_journal" });

describe("manualPolicy (pure)", () => {
    test("allow-list: money non-drawer, equity trio and the 7 new accounts only", () => {
        assert.deepEqual([...MANUAL_ALLOWED_KEYS].sort(), ["owner_capital", "drawings", "opening_balance_equity", ...MANUAL_NEW_KEYS].sort());
        assert.deepEqual([...MANUAL_PL_KEYS].sort(), ["adjustments_expense", "bank_charges", "depreciation", "other_income"]);
        assert.deepEqual(manualPolicy(null), { ok: false, reason: "NOT_FOUND" });
        assert.deepEqual(manualPolicy({ isMoney: true, systemKey: "cash_with_owner" }), { ok: true });
        assert.deepEqual(manualPolicy({ isMoney: true }), { ok: true });
        assert.deepEqual(manualPolicy({ isMoney: true, isActive: false }), { ok: false, reason: "INACTIVE" });
        assert.deepEqual(manualPolicy({ isMoney: true, systemKey: "drawer:abc" }), { ok: false, reason: "CONTROLLED" });
        assert.deepEqual(manualPolicy({ systemKey: "ar" }), { ok: false, reason: "CONTROLLED" });
        assert.deepEqual(manualPolicy({ systemKey: "bank_charges" }), { ok: true });
        assert.deepEqual(manualPolicy({ name: "x" }), { ok: false, reason: "CONTROLLED" });
    });
});

describe("GET /ledger/journal/accounts", () => {
    test("lists only postable accounts, with codes, types and branch facts", async () => {
        const s = await shop();
        const list = ok(await s.ctx.api.get("/ledger/journal/accounts"));
        const keys = list.map((a) => a.systemKey).filter(Boolean).sort();
        assert.deepEqual(keys, ["cash_with_owner", ...MANUAL_ALLOWED_KEYS].sort());
        assert.ok(list.every((a) => a.code && a.name && a.type && a.group));
        const hbl = list.find((a) => a.accountId === id(s.hbl));
        assert.equal(hbl.isMoney, true);
        assert.equal(hbl.branchFixed, true);
        assert.equal(hbl.moneyKind, "bank");
        assert.equal(hbl.branchId, null);
        const jazz = list.find((a) => a.accountId === id(s.jazz));
        assert.equal(jazz.branchId, id(s.B1));
        assert.equal(jazz.branchName, "Main Branch");
        assert.equal(list.find((a) => a.systemKey === "owner_capital").headOnly, true);
        assert.equal(list.find((a) => a.systemKey === "bank_charges").headOnly, false);
        assert.equal(list.find((a) => a.systemKey === "bank_charges").branchFixed, false);
        assert.equal(list.find((a) => a.systemKey === "fixed_assets").code, "1400");
        // No drawer, no controlled account.
        assert.ok(!list.some((a) => (a.systemKey ?? "").startsWith("drawer:")));
        for (const k of ["ar", "ap", "inventory", "stock_in_transit", "ho_account", "sales", "cogs", "expense:rent"]) {
            assert.ok(!list.some((a) => a.systemKey === k), k);
        }
        // Sorted by type then code.
        const order = ["asset", "liability", "equity", "income", "expense"];
        for (let i = 1; i < list.length; i += 1) {
            const a = list[i - 1];
            const b = list[i];
            assert.ok(order.indexOf(a.type) < order.indexOf(b.type) || (a.type === b.type && String(a.code) <= String(b.code)), `${a.code} before ${b.code}`);
        }
    });

    test("an existing started org without the 7 accounts gets them on first use, once", async () => {
        const s = await shop();
        await Account.collection.deleteMany({ organizationId: s.ctx.org._id, systemKey: { $in: MANUAL_NEW_KEYS } });
        clearChartCache();
        const list = ok(await s.ctx.api.get("/ledger/journal/accounts"));
        for (const k of MANUAL_NEW_KEYS) assert.equal(list.filter((a) => a.systemKey === k).length, 1, k);
        const before = await Account.countDocuments({ organizationId: s.ctx.org._id });
        ok(await s.ctx.api.get("/ledger/journal/accounts"));
        assert.equal(await Account.countDocuments({ organizationId: s.ctx.org._id }), before);
    });

    test("creation on first use survives a race: parallel first calls make exactly one of each", async () => {
        const s = await shop();
        await Account.collection.deleteMany({ organizationId: s.ctx.org._id, systemKey: { $in: MANUAL_NEW_KEYS } });
        clearChartCache();
        const results = await Promise.all(Array.from({ length: 6 }, () => s.ctx.api.get("/ledger/journal/accounts")));
        for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
        for (const k of MANUAL_NEW_KEYS) {
            assert.equal(await Account.countDocuments({ organizationId: s.ctx.org._id, systemKey: k }), 1, k);
        }
        // Every response names the same ids.
        const ids = results.map((r) => r.body.data.filter((a) => MANUAL_NEW_KEYS.includes(a.systemKey)).map((a) => a.accountId).sort().join());
        assert.equal(new Set(ids).size, 1);
    });

    test("not started: empty list and nothing is created", async () => {
        const s = await shop({ started: false });
        assert.deepEqual(ok(await s.ctx.api.get("/ledger/journal/accounts")), []);
        assert.equal(await Account.countDocuments({ organizationId: s.ctx.org._id, systemKey: { $in: MANUAL_NEW_KEYS } }), 0);
    });

    test("a turned-off money account is not listed", async () => {
        const s = await shop();
        await Account.collection.updateOne({ _id: s.jazz._id ? new mongoose.Types.ObjectId(s.jazz._id) : s.jazz._id }, { $set: { isActive: false } });
        const list = ok(await s.ctx.api.get("/ledger/journal/accounts"));
        assert.ok(!list.some((a) => a.accountId === id(s.jazz)));
    });
});

describe("posting: the allowed accounts", () => {
    test("bank charges: 201 with the full shape and one balanced entry with the memo, key and date", async () => {
        const s = await shop();
        const res = await charge(s, 123.45, { reference: " slip 77 ", reason: "  Monthly bank charge " });
        const j = ok(res, 201);
        assert.equal(j.day, today());
        assert.equal(j.reason, "Monthly bank charge");
        assert.equal(j.reference, "slip 77");
        assert.equal(j.totalAmount, 123.45);
        assert.equal(j.status, "active");
        assert.equal(j.replayed, false);
        assert.deepEqual(j.warnings, []);
        assert.equal(j.lines.length, 2);
        assert.equal(j.lines[0].systemKey, "bank_charges");
        assert.equal(j.lines[0].code, "6300");
        assert.equal(j.lines[0].debit, 123.45);
        assert.equal(j.lines[1].name, "HBL");
        assert.equal(j.lines[1].credit, 123.45);
        assert.equal(j.createdBy.id, id(s.ctx.admin));
        assert.equal(j.createdBy.name, "Owner Test");
        assert.ok(j.entryId);
        assert.equal(j.reversalEntryId, null);
        const e = await JournalEntry.findById(j.entryId).lean();
        assert.equal(e.postingKey, `manual:${j._id}`);
        assert.equal(e.sourceType, "manual_journal");
        assert.equal(String(e.sourceId), j._id);
        assert.equal(e.memo, "Manual: Monthly bank charge");
        assert.equal(String(e.createdBy), id(s.ctx.admin));
        assert.equal(e.date.toISOString(), new Date(j.date).toISOString());
        const stored = await ManualJournal.findById(j._id).lean();
        assert.equal(stored.fingerprint.length, 64);
        assert.equal(stored.lines.length, 2);
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.net("bank_charges", null), 12345);
        assert.equal(st.net(String(s.hbl._id), null), -12345);
    });

    test("fixed asset, accrual, interest received, an opening-figure fix and opening equity to capital all post", async () => {
        const s = await shop();
        const fa = await sysAcct(s.ctx, "fixed_assets");
        const acc = await sysAcct(s.ctx, "accrued_expenses");
        const loan = await sysAcct(s.ctx, "loans_payable");
        const bc = await sysAcct(s.ctx, "bank_charges");
        const dep = await sysAcct(s.ctx, "depreciation");
        const oi = await sysAcct(s.ctx, "other_income");
        const adj = await sysAcct(s.ctx, "adjustments_expense");
        const obe = await sysAcct(s.ctx, "opening_balance_equity");
        const cap = await sysAcct(s.ctx, "owner_capital");
        const drw = await sysAcct(s.ctx, "drawings");
        const cow = await sysAcct(s.ctx, "cash_with_owner");
        const cases = [
            [[fa, "debit", 50000], [s.hbl, "credit", 50000]],                          // buy a freezer
            [[bc, "debit", 300], [acc, "credit", 300]],                                // accrue a bill
            [[s.hbl, "debit", 80], [oi, "credit", 80]],                                // interest received
            [[dep, "debit", 1000], [fa, "credit", 1000]],                              // depreciation
            [[s.hbl, "debit", 5000], [loan, "credit", 5000]],                          // a loan
            [[adj, "debit", 10], [cow, "credit", 10]],                                 // rounding fix
            [[s.hbl, "debit", 700], [obe, "credit", 700]],                             // fix a typed opening figure
            [[obe, "debit", 9000], [cap, "credit", 9000]],                             // opening equity to owner capital
            [[drw, "debit", 20], [cow, "credit", 20]],                                 // drawings
        ];
        for (const rows of cases) ok(await post(s.ctx, { lines: lines(rows) }), 201);
        assert.equal(await count(s.ctx), cases.length);
        assert.equal(await entries(s.ctx), cases.length);
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.debit, st.credit);
        assert.equal(st.total("ho_account"), 0);
        assert.equal(st.net("fixed_assets", null), 49000_00);
    });

    test("a split entry with several lines and a bank at a branch partition", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const dep = await sysAcct(s.ctx, "depreciation");
        const j = ok(await post(s.ctx, { lines: lines([[bc._id, "debit", 10.5], [dep._id, "debit", 4.5], [s.hbl, "credit", 15]]) }), 201);
        assert.equal(j.lines.length, 3);
        assert.equal(j.totalAmount, 15);
    });
});

describe("partitions and ho_account", () => {
    test("lines in two branches get ho_account lines per partition; the journal keeps only the owner's lines", async () => {
        const s = await shop();
        const fa = await sysAcct(s.ctx, "fixed_assets");
        // Fixed asset of Gulshan (B2) paid from the HBL account (Head office partition).
        const before = (await ledgerState(s.ctx.org._id)).net("ho_account", s.B2._id);
        const j = ok(await post(s.ctx, { lines: lines([[fa._id, "debit", 800, s.B2._id], [s.hbl, "credit", 800]]) }), 201);
        assert.equal(j.lines[0].branchId, id(s.B2));
        assert.equal(j.lines[0].branchName, "Gulshan");
        assert.equal(j.lines[1].branchId, null);
        const e = await JournalEntry.findById(j.entryId).lean();
        const ho = await sysAcct(s.ctx, "ho_account");
        const hoLines = e.lines.filter((l) => String(l.accountId) === String(ho._id));
        assert.equal(hoLines.length, 2, "one ho_account line per unbalanced partition");
        assert.equal(e.lines.length, 4);
        assert.equal(hoLines.find((l) => String(l.branchId) === id(s.B2)).credit, 800);
        assert.equal(hoLines.find((l) => l.branchId === null).debit, 800);
        const stored = await ManualJournal.findById(j._id).lean();
        assert.equal(stored.lines.length, 2);
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.total("ho_account"), 0);
        assert.equal(st.net("ho_account", s.B2._id) - before, -80000);
    });

    test("a money account sits in its own branch: derived when none typed, a different typed branch is refused", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const j = ok(await post(s.ctx, { lines: lines([[bc._id, "debit", 5, s.B1._id], [s.jazz, "credit", 5]]) }), 201);
        assert.equal(j.lines[1].branchId, id(s.B1), "JazzCash belongs to Main Branch");
        const wrong = await post(s.ctx, { lines: lines([[bc._id, "debit", 5, s.B1._id], [s.jazz, "credit", 5, s.B2._id]]) });
        assert.equal(wrong.status, 400);
        assert.equal(body(wrong).code, "BUSINESS_RULE");
        assert.ok(body(wrong).errors["lines.1.branchId"]);
        // Head office bank with a typed branch is also a different branch.
        const wrong2 = await post(s.ctx, { lines: lines([[bc._id, "debit", 5], [s.hbl, "credit", 5, s.B1._id]]) });
        assert.equal(body(wrong2).code, "BUSINESS_RULE");
        assert.ok(body(wrong2).errors["lines.1.branchId"]);
        assert.equal(await count(s.ctx), 1);
    });

    test("equity accounts are Head office only: a branch gives BUSINESS_RULE HEAD_ONLY", async () => {
        const s = await shop();
        for (const k of ["owner_capital", "drawings", "opening_balance_equity"]) {
            const a = await sysAcct(s.ctx, k);
            const res = await post(s.ctx, { lines: lines([[a._id, "debit", 5, s.B1._id], [s.hbl, "credit", 5]]) });
            assert.equal(res.status, 400, k);
            assert.equal(body(res).code, "BUSINESS_RULE");
            assert.ok(body(res).errors["lines.0.accountId"], k);
            assert.equal(body(res).details.reason, "HEAD_ONLY");
            assert.equal(body(res).details.index, 0);
        }
        assert.equal(await count(s.ctx), 0);
    });

    test("an unknown, another-org or turned-off branch is refused on branchId", async () => {
        const s = await shop();
        const other = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const off = await addBranch(s.ctx, "Closed");
        off.isActive = false;
        await off.save();
        for (const branch of [new mongoose.Types.ObjectId(), other.B1._id, off._id]) {
            const res = await post(s.ctx, { lines: lines([[bc._id, "debit", 5, branch], [s.hbl, "credit", 5]]) });
            assert.equal(res.status, 400, id(branch));
            assert.equal(body(res).code, "BUSINESS_RULE");
            assert.ok(body(res).errors["lines.0.branchId"]);
        }
        assert.equal(await count(s.ctx), 0);
    });
});

describe("blocked accounts", () => {
    test("every controlled preset account, every drawer, a turned-off bank and a foreign or unknown account is refused on its line", async () => {
        const s = await shop();
        const other = await shop();
        const blockedKeys = PRESET_CHART.map((r) => r.systemKey).filter((k) => !MANUAL_ALLOWED_KEYS.includes(k) && k !== "cash_with_owner");
        assert.ok(blockedKeys.includes("ar") && blockedKeys.includes("ap") && blockedKeys.includes("expense:rent") && blockedKeys.includes("ho_account"));
        const targets = [];
        for (const k of blockedKeys) targets.push([k, await sysAcct(s.ctx, k), "CONTROLLED"]);
        for (const b of [s.B1, s.B2]) targets.push([`drawer:${id(b)}`, await sysAcct(s.ctx, `drawer:${id(b)}`), "CONTROLLED"]);
        const off = ok(await s.ctx.api.post("/money-accounts", { name: "Old bank", moneyKind: "bank", branchId: null, last4: "9999" }), 201);
        await Account.collection.updateOne({ _id: new mongoose.Types.ObjectId(off._id) }, { $set: { isActive: false } });
        targets.push(["inactive bank", { _id: off._id }, "INACTIVE"]);
        targets.push(["unknown id", { _id: new mongoose.Types.ObjectId() }, "NOT_FOUND"]);
        targets.push(["other org", await sysAcct(other.ctx, "bank_charges"), "NOT_FOUND"]);

        for (const [name, acct, reason] of targets) {
            for (const side of ["debit", "credit"]) {
                const opposite = side === "debit" ? "credit" : "debit";
                // Blocked account on line index 1 as well as 0, to check the index in the field.
                const res = await post(s.ctx, { lines: lines([[s.hbl, opposite, 10], [acct._id, side, 10]]) });
                assert.equal(res.status, 400, `${name} ${side}`);
                assert.equal(body(res).code, "BUSINESS_RULE", name);
                assert.ok(body(res).errors["lines.1.accountId"], name);
                assert.equal(body(res).details.reason, reason, name);
                assert.equal(body(res).details.index, 1);
                assert.ok(String(body(res).message).length > 10);
            }
        }
        assert.equal(await count(s.ctx), 0);
        assert.equal(await entries(s.ctx), 0);
    });

    test("each blocked account's message points to the right feature", async () => {
        const s = await shop();
        const expect = [
            ["ar", /Customers/], ["ap", /Suppliers/], ["inventory", /Stock/], ["stock_in_transit", /Transfers/],
            ["ho_account", /Head office/], ["sales", /sales/i], ["cogs", /sales/i], ["stock_differences", /Stock/],
            ["cash_short_over", /Day close/], ["expense:rent", /Expenses/], [`drawer:${id(s.B1)}`, /Money moves/],
        ];
        for (const [k, rx] of expect) {
            const a = await sysAcct(s.ctx, k);
            const res = await post(s.ctx, { lines: lines([[s.hbl, "credit", 10], [a._id, "debit", 10]]) });
            assert.match(body(res).message, rx, k);
        }
    });

    test("an inactive account in the list still reverses an old journal (reversal copies stored lines)", async () => {
        const s = await shop();
        const j = ok(await charge(s, 40), 201);
        await Account.collection.updateOne({ _id: s.hbl._id ? new mongoose.Types.ObjectId(s.hbl._id) : s.hbl._id }, { $set: { isActive: false } });
        const rev = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "undo it" });
        assert.equal(rev.status, 200, JSON.stringify(rev.body));
        const again = await charge(s, 40);
        assert.equal(again.status, 400);
        assert.equal(body(again).details.reason, "INACTIVE");
    });
});

describe("validation, balance and the error contract", () => {
    test("field errors, per field, nothing saved", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const good = () => lines([[bc._id, "debit", 10], [s.hbl, "credit", 10]]);
        const cases = [
            [{ day: undefined }, "day"],
            [{ day: "2026-6-1" }, "day"],
            [{ day: "2026-02-30" }, "day"],
            [{ day: addDays(today(), 1) }, "day"],
            [{ reason: undefined }, "reason"],
            [{ reason: "ab" }, "reason"],
            [{ reason: "x".repeat(201) }, "reason"],
            [{ reference: "x".repeat(61) }, "reference"],
            [{ lines: undefined }, "lines"],
            [{ lines: good().slice(0, 1) }, "lines"],
            [{ lines: Array.from({ length: 21 }, (_, i) => ({ accountId: id(i % 2 ? s.hbl : bc), debit: i % 2 ? 0 : 1, credit: i % 2 ? 1 : 0 })) }, "lines"],
            [{ lines: lines([[bc._id, "debit", 10], [bc._id, "credit", 10]]) }, "lines"],
            [{ lines: [{ accountId: id(bc), debit: 10 }, { accountId: "nope", credit: 10 }] }, "lines.1.accountId"],
            [{ lines: [{ debit: 10 }, { accountId: id(s.hbl), credit: 10 }] }, "lines.0.accountId"],
            [{ lines: [{ accountId: id(bc), debit: 10, credit: 5 }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.credit"],
            [{ lines: [{ accountId: id(bc) }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.debit"],
            [{ lines: [{ accountId: id(bc), debit: -5 }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.debit"],
            [{ lines: [{ accountId: id(bc), debit: 10.005 }, { accountId: id(s.hbl), credit: 10.005 }] }, "lines.0.debit"],
            [{ lines: [{ accountId: id(bc), debit: 1e9 + 1 }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.debit"],
            [{ lines: [{ accountId: id(bc), debit: "abc" }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.debit"],
            [{ lines: [{ accountId: id(bc), branchId: "zzz", debit: 5 }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.branchId"],
            [{ lines: [{ accountId: id(bc), debit: 5, extra: 1 }, { accountId: id(s.hbl), credit: 5 }] }, "lines.0.extra"],
            [{ surprise: 1 }, "surprise"],
        ];
        for (const [patch, field] of cases) {
            const res = await ctxPost(s, { lines: good(), ...patch });
            assert.equal(res.status, 400, JSON.stringify(patch).slice(0, 120));
            assert.equal(body(res).code, "VALIDATION_ERROR", field);
            assert.ok(body(res).errors[field], `${field} in ${JSON.stringify(body(res).errors)}`);
        }
        assert.equal(await count(s.ctx), 0);
    });

    test("unbalanced: 400 JOURNAL_UNBALANCED on lines with the debit, credit and difference", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const res = await post(s.ctx, { lines: lines([[bc._id, "debit", 100.5], [s.hbl, "credit", 100.49]]) });
        assert.equal(res.status, 400);
        assert.equal(body(res).code, "JOURNAL_UNBALANCED");
        assert.ok(body(res).errors.lines);
        assert.deepEqual(body(res).details, { debit: 100.5, credit: 100.49, difference: 0.01 });
        // Floating point: 0.1 + 0.2 against 0.3 must balance (paisa integers).
        const dep = await sysAcct(s.ctx, "depreciation");
        const okRes = await post(s.ctx, { lines: lines([[bc._id, "debit", 0.1], [dep._id, "debit", 0.2], [s.hbl, "credit", 0.3]]) });
        assert.equal(okRes.status, 201, JSON.stringify(okRes.body));
        assert.equal(await count(s.ctx), 1);
    });

    test("missing or over-long Idempotency-Key: 400 on idempotencyKey", async () => {
        const s = await shop();
        for (const headers of [{}, { "Idempotency-Key": "x".repeat(101) }]) {
            const res = await charge(s, 10, {}, headers);
            assert.equal(res.status, 400);
            assert.equal(body(res).code, "VALIDATION_ERROR");
            assert.ok(body(res).errors.idempotencyKey);
        }
        assert.equal(await count(s.ctx), 0);
    });

    test("dates: before go-live and after today are refused on `day`; the go-live day itself is allowed", async () => {
        const s = await shop();
        const org = await Organization.findById(s.ctx.org._id).lean();
        const start = org.ledger.startDate;
        const early = await charge(s, 10, { day: addDays(start, -1) });
        assert.equal(early.status, 400);
        assert.equal(body(early).code, "VALIDATION_ERROR");
        assert.ok(body(early).errors.day);
        const future = await charge(s, 10, { day: addDays(today(), 1) });
        assert.equal(future.status, 400);
        assert.ok(body(future).errors.day);
        const onStart = ok(await charge(s, 10, { day: start }), 201);
        assert.equal(onStart.day, start);
        const e = await JournalEntry.findById(onStart.entryId).lean();
        assert.ok(e.date >= org.ledger.startedAt, "the entry date is clamped to go-live");
        assert.equal(await count(s.ctx), 1);
    });

    test("backdating: PRIOR_FY and MONTH_CLOSED are warnings, not errors, and come back on a replay too", async () => {
        const s = await shop();
        const k = key();
        const oldDay = "2026-06-15"; // before the July 2026 financial year, after go-live (2026-05-01)
        const j = ok(await charge(s, 25, { day: oldDay }, k), 201);
        assert.deepEqual(j.warnings.map((w) => w.code), ["PRIOR_FY"]);
        await MonthClose.create({ organizationId: s.ctx.org._id, year: 2026, month: 8, monthKey: "2026-08", branchId: null, figures: {}, closedBy: s.ctx.admin._id });
        const closed = ok(await charge(s, 26, { day: "2026-08-10" }), 201);
        assert.deepEqual(closed.warnings.map((w) => w.code), ["MONTH_CLOSED"]);
        await MonthClose.create({ organizationId: s.ctx.org._id, year: 2026, month: 6, monthKey: "2026-06", branchId: null, figures: {}, closedBy: s.ctx.admin._id });
        const replay = ok(await charge(s, 25, { day: oldDay }, k), 200);
        assert.deepEqual(replay.warnings.map((w) => w.code), ["PRIOR_FY", "MONTH_CLOSED"]);
        const e = await JournalEntry.findById(j.entryId).lean();
        assert.equal(e.monthKey, "2026-06");
        const none = ok(await charge(s, 27), 201);
        assert.deepEqual(none.warnings, []);
    });
});

/** ctx POST with the default day and reason, but a full body (no `lines` default). */
const ctxPost = (s, b) => s.ctx.api.post("/ledger/journal", { day: today(), reason: "Manual test", ...b }, key());

describe("idempotency", () => {
    test("same key and body: 200 replay with the same journal and still one entry", async () => {
        const s = await shop();
        const k = key();
        const first = ok(await charge(s, 50, {}, k), 201);
        const replay = ok(await charge(s, 50, {}, k), 200);
        assert.equal(replay.replayed, true);
        assert.equal(replay._id, first._id);
        assert.equal(replay.entryId, first.entryId);
        assert.equal(await count(s.ctx), 1);
        assert.equal(await entries(s.ctx), 1);
    });

    test("the line order does not change the fingerprint", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const k = key();
        const rows = [[bc._id, "debit", 9], [s.hbl, "credit", 9]];
        ok(await post(s.ctx, { lines: lines(rows) }, k), 201);
        ok(await post(s.ctx, { lines: lines([...rows].reverse()) }, k), 200);
    });

    test("same key, different body: 409 IDEMPOTENCY_KEY_REUSED (amount, account, day, reason, reference, branch)", async () => {
        const s = await shop();
        const k = key();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const dep = await sysAcct(s.ctx, "depreciation");
        const first = ok(await charge(s, 50, { reason: "first reason", reference: "r1" }, k), 201);
        const base = { reason: "first reason", reference: "r1" };
        const variants = [
            { lines: lines([[bc._id, "debit", 51], [s.hbl, "credit", 51]]) },
            { lines: lines([[dep._id, "debit", 50], [s.hbl, "credit", 50]]) },
            { lines: lines([[bc._id, "debit", 50, s.B1._id], [s.hbl, "credit", 50]]) },
            { day: addDays(today(), -1) },
            { reason: "other reason" },
            { reference: "r2" },
        ];
        for (const v of variants) {
            const res = await charge(s, 50, { ...base, ...v }, k);
            assert.equal(res.status, 409, JSON.stringify(v));
            assert.equal(body(res).code, "IDEMPOTENCY_KEY_REUSED");
            assert.deepEqual(res.body.data, { saved: { _id: first._id, amount: 50, createdAt: first.createdAt } });
        }
        assert.equal(await count(s.ctx), 1);
    });

    test("a key of another organization is not a replay", async () => {
        const a = await shop();
        const b = await shop();
        const k = key();
        ok(await charge(a, 5, {}, k), 201);
        ok(await charge(b, 5, {}, k), 201);
    });

    test("two parallel posts with the same key make ONE journal and one entry", async () => {
        const s = await shop();
        const k = key();
        const [r1, r2] = await Promise.all([charge(s, 60, {}, k), charge(s, 60, {}, k)]);
        assert.deepEqual([r1.status, r2.status].sort(), [200, 201], JSON.stringify([r1.body, r2.body]));
        assert.equal(r1.body.data._id, r2.body.data._id);
        assert.equal(await count(s.ctx), 1);
        assert.equal(await entries(s.ctx), 1);
    });
});

describe("ledger gates and rollback", () => {
    test("not started: 409 LEDGER_NOT_STARTED", async () => {
        const s = await shop({ started: false });
        const res = await post(s.ctx, { lines: lines([[s.hbl, "debit", 5], [s.jazz, "credit", 5]]) });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_NOT_STARTED");
        assert.equal(await count(s.ctx), 0);
    });

    test("opening pending: 409 LEDGER_OPENING_PENDING on create and reverse", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        await Organization.updateOne({ _id: s.ctx.org._id }, { $set: { "ledger.openingPending": true } });
        const res = await charge(s, 6);
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_OPENING_PENDING");
        const rev = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "pending try" });
        assert.equal(rev.status, 409);
        assert.equal(body(rev).code, "LEDGER_OPENING_PENDING");
        assert.equal(await count(s.ctx), 1);
    });

    test("LEDGER_POSTING=off: create and reverse are 409 LEDGER_PAUSED, nothing half-saved", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        process.env.LEDGER_POSTING = "off";
        try {
            const res = await charge(s, 7);
            assert.equal(res.status, 409);
            assert.equal(body(res).code, "LEDGER_PAUSED");
            const rev = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "paused try" });
            assert.equal(rev.status, 409);
            assert.equal(body(rev).code, "LEDGER_PAUSED");
        } finally {
            delete process.env.LEDGER_POSTING;
        }
        assert.equal(await count(s.ctx), 1);
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "active");
    });

    test("a rule or validation failure rolls the journal back: 500 LEDGER_JOURNAL_FAILED, no document", async () => {
        const s = await shop();
        const spy = mock.method(JournalEntry.prototype, "validate", async () => { throw new Error("JournalEntry: forced failure"); });
        const errLog = mock.method(console, "error", () => {});
        try {
            const res = await charge(s, 5);
            assert.equal(res.status, 500);
            assert.equal(body(res).code, "LEDGER_JOURNAL_FAILED");
            assert.ok(errLog.mock.calls.some((c) => c.arguments[0] === "LEDGER_JOURNAL_FAILED"));
        } finally {
            spy.mock.restore();
            errLog.mock.restore();
        }
        assert.equal(await count(s.ctx), 0);
        assert.equal(await entries(s.ctx), 0);
    });

    test("no DAY_CLOSED: a closed day of a branch does not stop a manual entry", async () => {
        const s = await shop();
        const res = await charge(s, 5);
        assert.equal(res.status, 201);
    });
});

describe("owner only and other organizations", () => {
    test("manager and cashier get 403 on all five routes", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        const bc = await sysAcct(s.ctx, "bank_charges");
        for (const role of ["manager", "cashier"]) {
            const u = await staffUser(s.ctx, role, s.B1._id);
            const calls = [
                u.api.get("/ledger/journal/accounts"),
                u.api.post("/ledger/journal", { day: today(), reason: "nope nope", lines: lines([[bc._id, "debit", 5], [s.hbl, "credit", 5]]) }, key()),
                u.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "nope nope" }),
                u.api.get("/ledger/journal"),
                u.api.get(`/ledger/journal/${j._id}`),
            ];
            for (const res of await Promise.all(calls)) assert.equal(res.status, 403, role);
        }
        assert.equal(await count(s.ctx), 1);
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "active");
    });

    test("an owner of another organization gets 404 on get and reverse, and an empty list", async () => {
        const a = await shop();
        const b = await shop();
        const j = ok(await charge(a, 5), 201);
        assert.equal((await b.ctx.api.get(`/ledger/journal/${j._id}`)).status, 404);
        assert.equal((await b.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "not mine" })).status, 404);
        assert.equal(ok(await b.ctx.api.get("/ledger/journal")).total, 0);
        assert.equal(ok(await b.ctx.api.get(`/ledger/journal?accountId=${id(a.hbl)}`)).total, 0);
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "active");
    });

    test("an account of another organization cannot be used on a line", async () => {
        const a = await shop();
        const b = await shop();
        const res = await post(a.ctx, { lines: lines([[b.hbl, "debit", 5], [a.hbl, "credit", 5]]) });
        assert.equal(res.status, 400);
        assert.equal(body(res).details.reason, "NOT_FOUND");
    });
});

describe("reverse", () => {
    test("reverses the books on the original date and month, flips the status, restores the balances", async () => {
        const s = await shop();
        const j = ok(await charge(s, 800, { day: "2026-06-30", reason: "June charge" }), 201);
        const rev = ok(await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "  wrong account " }));
        assert.equal(rev.status, "reversed");
        assert.equal(rev.reversalReason, "wrong account");
        assert.equal(rev.reversedBy.id, id(s.ctx.admin));
        assert.ok(rev.reversedAt);
        assert.ok(rev.reversalEntryId);
        assert.equal(rev.entryId, j.entryId);
        const orig = await JournalEntry.findById(j.entryId).lean();
        const re = await JournalEntry.findById(rev.reversalEntryId).lean();
        assert.equal(String(re.reversalOf), String(orig._id));
        assert.equal(re.date.toISOString(), orig.date.toISOString());
        assert.equal(re.monthKey, "2026-06");
        assert.equal(re.sourceType, "manual_journal");
        assert.equal(re.postingKey, `rev:${orig._id}`);
        assert.equal(re.memo, "Reversed: wrong account");
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.net("bank_charges", null), 0);
        assert.equal(st.net(String(s.hbl._id), null), 0);

        const again = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "second try" });
        assert.equal(again.status, 409);
        assert.equal(body(again).code, "JOURNAL_REVERSED");
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id, reversalOf: orig._id }), 1);
    });

    test("a reason of 3 letters is required; a bad or unknown id is 404", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        for (const b of [{}, { reason: "" }, { reason: "ab" }, { reason: "x".repeat(301) }, { reason: "fine reason", extra: 1 }]) {
            const res = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, b);
            assert.equal(res.status, 400, JSON.stringify(b));
            assert.equal(body(res).code, "VALIDATION_ERROR");
        }
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "active");
        assert.equal((await s.ctx.api.post(`/ledger/journal/${new mongoose.Types.ObjectId()}/reverse`, { reason: "gone away" })).status, 404);
        assert.equal((await s.ctx.api.post("/ledger/journal/not-an-id/reverse", { reason: "gone away" })).status, 404);
    });

    test("two parallel reverses: one wins, one is JOURNAL_REVERSED, one reversal entry", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        const [a, b] = await Promise.all([1, 2].map((i) => s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: `race ${i} here` })));
        assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
        const lost = a.status === 409 ? a : b;
        assert.equal(body(lost).code, "JOURNAL_REVERSED");
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id, reversalOf: { $exists: true } }), 1);
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "reversed");
    });

    test("the entry is gone: 409 LEDGER_ENTRY_MISSING and the status is NOT flipped", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        await JournalEntry.collection.deleteOne({ _id: new mongoose.Types.ObjectId(j.entryId) });
        const res = await s.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "entry missing" });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_ENTRY_MISSING");
        assert.equal((await ManualJournal.findById(j._id).lean()).status, "active");
    });

    test("a reversed journal cannot be changed or deleted through the model", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        await assert.rejects(ManualJournal.findByIdAndUpdate(j._id, { $set: { status: "reversed" } }));
        await assert.rejects(ManualJournal.deleteOne({ _id: j._id }));
    });
});

describe("list and get", () => {
    test("filters by from, to, status and account; newest day first; paging", async () => {
        const s = await shop();
        const bc = await sysAcct(s.ctx, "bank_charges");
        const dep = await sysAcct(s.ctx, "depreciation");
        const a = ok(await charge(s, 11, { day: "2026-06-10", reason: "June one" }), 201);
        const b = ok(await post(s.ctx, { day: "2026-07-10", reason: "July one", lines: lines([[dep._id, "debit", 22], [s.hbl, "credit", 22]]) }), 201);
        const c = ok(await charge(s, 33, { day: "2026-08-10", reason: "August one" }), 201);
        await s.ctx.api.post(`/ledger/journal/${b._id}/reverse`, { reason: "undo July" });

        const all = ok(await s.ctx.api.get("/ledger/journal"));
        assert.equal(all.total, 3);
        assert.deepEqual(all.items.map((x) => x._id), [c._id, b._id, a._id]);
        assert.equal(all.page, 1);
        assert.equal(all.limit, 50);
        assert.equal(all.pages, 1);
        assert.equal(all.items[1].status, "reversed");
        assert.ok(all.items[1].reversalEntryId);

        assert.deepEqual(ok(await s.ctx.api.get("/ledger/journal?from=2026-07-01&to=2026-07-31")).items.map((x) => x._id), [b._id]);
        assert.deepEqual(ok(await s.ctx.api.get("/ledger/journal?status=reversed")).items.map((x) => x._id), [b._id]);
        assert.deepEqual(ok(await s.ctx.api.get("/ledger/journal?status=active")).items.map((x) => x._id), [c._id, a._id]);
        assert.deepEqual(ok(await s.ctx.api.get(`/ledger/journal?accountId=${id(dep)}`)).items.map((x) => x._id), [b._id]);
        assert.deepEqual(ok(await s.ctx.api.get(`/ledger/journal?accountId=${id(s.hbl)}`)).items.map((x) => x._id), [c._id, b._id, a._id]);
        const paged = ok(await s.ctx.api.get("/ledger/journal?limit=2&page=2"));
        assert.deepEqual(paged.items.map((x) => x._id), [a._id]);
        assert.equal(paged.pages, 2);
        assert.equal(paged.total, 3);
        for (const q of ["from=bad", "to=2026-01-01&from=2026-02-01", "status=other", "limit=101", "page=0", "accountId=zz", "foo=1"]) {
            const res = await s.ctx.api.get(`/ledger/journal?${q}`);
            assert.equal(res.status, 400, q);
            assert.equal(body(res).code, "VALIDATION_ERROR");
        }
    });

    test("GET one returns the shape; bad ids are 404; the route order keeps /accounts working", async () => {
        const s = await shop();
        const j = ok(await charge(s, 5), 201);
        const one = ok(await s.ctx.api.get(`/ledger/journal/${j._id}`));
        assert.equal(one._id, j._id);
        assert.equal(one.lines.length, 2);
        assert.equal((await s.ctx.api.get("/ledger/journal/not-an-id")).status, 404);
        assert.equal((await s.ctx.api.get(`/ledger/journal/${new mongoose.Types.ObjectId()}`)).status, 404);
        assert.equal((await s.ctx.api.get("/ledger/journal/accounts")).status, 200);
    });
});

describe("reports and Checks with manual entries", () => {
    const live = () => busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false });
    const checks = async (ctx, section, query = "") => {
        const res = await ctx.api.get(`/ledger/checks?section=${section}${query}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body.data;
    };
    const failing = (out) => out.checks.filter((c) => c.status === "fail").map((c) => `${c.key}: ${c.problems.join("; ")}`);
    const paisa = (v) => Math.round(v * 100);

    /** Mixed manual entries, in both branches, today and yesterday: P&L income and expense, a fixed asset, an accrual, an equity fix. */
    async function manualMix(biz) {
        const { ctx, hbl, jazz, B1, B2 } = biz;
        const A = (k) => sysAcct(ctx, k);
        const [bc, oi, dep, adj, fa, acc, loan, obe, cap] = await Promise.all(
            ["bank_charges", "other_income", "depreciation", "adjustments_expense", "fixed_assets", "accrued_expenses", "loans_payable", "opening_balance_equity", "owner_capital"].map(A),
        );
        const yesterday = addDays(today(), -1);
        const posted = [];
        for (const [rows, extra] of [
            [[[bc._id, "debit", 150.25, B1._id], [hbl, "credit", 150.25]], {}],
            [[[hbl, "debit", 80.5], [oi._id, "credit", 80.5, B2._id]], {}],
            [[[dep._id, "debit", 40, B2._id], [fa._id, "credit", 40, B2._id]], {}],
            [[[fa._id, "debit", 5000, B1._id], [jazz, "credit", 5000]], {}],
            [[[adj._id, "debit", 7.75], [acc._id, "credit", 7.75]], { day: yesterday }],
            [[[hbl, "debit", 300], [loan._id, "credit", 300]], { day: yesterday }],
            [[[hbl, "debit", 25], [obe._id, "credit", 25]], {}],
            [[[obe._id, "debit", 1000], [cap._id, "credit", 1000]], {}],
        ]) {
            const res = await post(ctx, { lines: lines(rows), ...extra });
            posted.push(ok(res, 201));
        }
        return posted;
    }

    test("all four Checks sections stay green; the invariants and the trial balance hold", async () => {
        const biz = await live();
        await manualMix(biz);
        for (const section of ["books", "drawer", "period", "sources"]) {
            const out = await checks(biz.ctx, section);
            assert.deepEqual(failing(out), [], section);
            assert.equal(out.status, "ok", section);
        }
        await assertLedgerInvariants(biz.ctx.org._id, { branchIds: [biz.B1._id, biz.B2._id] });
        const tb = ok(await biz.ctx.api.get("/ledger/trial-balance"));
        assert.equal(tb.balanced, true);
        assert.equal(tb.totals?.debit ?? tb.debit, tb.totals?.credit ?? tb.credit);
    });

    test("the bridge has eight parts, manualJournal = manual income minus manual expense, and it sums exactly", async () => {
        const biz = await live();
        await manualMix(biz);
        // Yesterday's entries too, also on the first day of a month
        const out = await checks(biz.ctx, "period", `&period=custom&startDate=${addDays(today(), -1)}&endDate=${today()}`);
        const k = Object.fromEntries(out.checks.map((c) => [c.key, c]));
        assert.equal(k.plRecon.status, "ok", k.plRecon.problems.join("; "));
        assert.equal(k.salesDocs.status, "ok");
        const plOld = k.plOld;
        assert.deepEqual(plOld.bridge.map((b) => b.code), ["salaryBasis", "stockDifferences", "cashShortOver", "cogsRounding", "frozenMonths", "manualJournal", "badDebts", "unexplained"]);
        const part = (code) => plOld.bridge.find((b) => b.code === code).amount;
        // Income 80.50; expenses 150.25 + 40 + 7.75 = 198.
        assert.equal(part("manualJournal"), 80.5 - 198);
        assert.equal(part("unexplained"), 0);
        assert.equal(plOld.status, "ok");
        assert.equal(plOld.bridge.reduce((s, b) => s + paisa(b.amount), 0), paisa(plOld.books) - paisa(plOld.documents), "the eight parts add up exactly");
        // plRecon has no component of the manual accounts.
        assert.ok(!k.plRecon.rows.some((r) => MANUAL_PL_KEYS.includes(r.branchName)));
    });

    test("without manual entries the manualJournal part is 0", async () => {
        const biz = await live();
        const out = await checks(biz.ctx, "period");
        const plOld = out.checks.find((c) => c.key === "plOld");
        assert.equal(plOld.bridge.find((b) => b.code === "manualJournal").amount, 0);
    });

    test("balance sheet: fixed assets and accruals have their own groups and it balances", async () => {
        const s = await shop();
        const fa = await sysAcct(s.ctx, "fixed_assets");
        const acc = await sysAcct(s.ctx, "accrued_expenses");
        const loan = await sysAcct(s.ctx, "loans_payable");
        const bc = await sysAcct(s.ctx, "bank_charges");
        ok(await post(s.ctx, { lines: lines([[fa._id, "debit", 5000], [s.hbl, "credit", 5000]]) }), 201);
        ok(await post(s.ctx, { lines: lines([[bc._id, "debit", 300], [acc._id, "credit", 300]]) }), 201);
        ok(await post(s.ctx, { lines: lines([[s.hbl, "debit", 2000], [loan._id, "credit", 2000]]) }), 201);
        const bs = ok(await s.ctx.api.get("/ledger/balance-sheet"));
        assert.equal(bs.balanced, true);
        assert.equal(bs.difference, 0);
        const fixed = bs.assets.lines.find((l) => l.group === "fixed");
        assert.equal(fixed.amount, 5000);
        assert.equal(fixed.account.systemKey, "fixed_assets");
        const liab = bs.liabilities.lines.filter((l) => l.group === "other");
        assert.deepEqual(liab.map((l) => [l.account.systemKey, l.amount]).sort(), [["accrued_expenses", 300], ["loans_payable", 2000]]);
        assert.ok(!bs.liabilities.lines.some((l) => l.group === "payable" && ["accrued_expenses", "loans_payable"].includes(l.account?.systemKey)));
        // Order: assets put fixed assets after stock groups, before the Head office lines.
        const groups = bs.assets.lines.map((l) => l.group);
        assert.ok(groups.indexOf("fixed") > groups.indexOf("bank"));
        // The profit this year carries the bank charge.
        const profit = bs.equity.lines.find((l) => l.key === "profitThisFy");
        assert.equal(profit.amount, -300);
    });

    test("profit and loss: other income and the manual expenses show on their lines", async () => {
        const s = await shop();
        const oi = await sysAcct(s.ctx, "other_income");
        const bc = await sysAcct(s.ctx, "bank_charges");
        const dep = await sysAcct(s.ctx, "depreciation");
        const adj = await sysAcct(s.ctx, "adjustments_expense");
        ok(await post(s.ctx, { lines: lines([[s.hbl, "debit", 500], [oi._id, "credit", 500]]) }), 201);
        ok(await post(s.ctx, { lines: lines([[bc._id, "debit", 100], [dep._id, "debit", 40], [adj._id, "debit", 10], [s.hbl, "credit", 150]]) }), 201);
        const pl = ok(await s.ctx.api.get(`/ledger/profit-loss?period=custom&startDate=${today()}&endDate=${today()}&compare=none`));
        const cur = pl.current;
        assert.deepEqual(cur.otherIncome.map((r) => [r.account.systemKey, r.amount]), [["other_income", 500]]);
        assert.deepEqual(cur.expenses.map((r) => [r.account.systemKey, r.amount]).sort(), [["bank_charges", 100], ["depreciation", 40], ["adjustments_expense", 10]].sort());
        assert.equal(cur.expensesTotal, 150);
        assert.equal(cur.netProfit, 350);
    });

    test("trial balance lists the new accounts with their codes and stays balanced", async () => {
        const s = await shop();
        const fa = await sysAcct(s.ctx, "fixed_assets");
        ok(await post(s.ctx, { lines: lines([[fa._id, "debit", 70, s.B2._id], [s.hbl, "credit", 70]]) }), 201);
        const tb = ok(await s.ctx.api.get("/ledger/trial-balance"));
        assert.equal(tb.balanced, true);
        const row = tb.rows.find((r) => r.account.systemKey === "fixed_assets");
        assert.equal(row.account.code, "1400");
        assert.equal(row.debit, 70);
    });
});

describe("repost and source checks", () => {
    const live = () => busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false });
    const sources = async (ctx) => {
        const res = await ctx.api.get("/ledger/checks?section=sources");
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return Object.fromEntries(res.body.data.checks.map((c) => [c.key, c]));
    };

    test("collectDrafts knows manual journals, reversed ones included", async () => {
        const biz = await live();
        const j = ok(await charge(biz, 12), 201);
        const r = ok(await charge(biz, 13), 201);
        await biz.ctx.api.post(`/ledger/journal/${r._id}/reverse`, { reason: "reverse one" });
        const org = await Organization.findById(biz.ctx.org._id).lean();
        const out = await collectDrafts({ organizationId: biz.ctx.org._id, ledger: org.ledger, since: org.ledger.startedAt });
        const drafts = out.jobs.filter((x) => x.type === "manual_journal").map((x) => x.draft.postingKey).sort();
        assert.deepEqual(drafts, [`manual:${j._id}`, `manual:${r._id}`].sort());
        assert.equal(out.scanned.manual_journal, 2);
        assert.deepEqual(out.ruleErrors, []);
    });

    test("repost restores a deleted manual entry; a second run finds nothing", async () => {
        const biz = await live();
        const j = ok(await charge(biz, 120, { reason: "bank fee" }), 201);
        const keep = ok(await charge(biz, 5), 201);
        const before = await JournalEntry.findById(j.entryId).lean();
        await JournalEntry.collection.deleteOne({ _id: before._id });

        const s1 = await sources(biz.ctx);
        assert.equal(s1.missingEntries.status, "fail");
        assert.equal(s1.missingEntries.missing, 1);
        assert.equal(s1.missingEntries.items[0].type, "manual_journal");
        assert.equal(s1.missingEntries.hint, "repost");

        const dry = await repostMissing({ organizationId: biz.ctx.org._id, dryRun: true });
        assert.deepEqual(dry.missing.map((m) => m.postingKey), [`manual:${j._id}`]);
        const done = await repostMissing({ organizationId: biz.ctx.org._id });
        assert.equal(done.posted, 1);
        assert.deepEqual(done.drift, []);
        assert.deepEqual(done.ruleErrors, []);
        const again = await JournalEntry.findOne({ organizationId: biz.ctx.org._id, postingKey: `manual:${j._id}` }).lean();
        assert.ok(again);
        assert.equal(again.memo, "Manual: bank fee");
        assert.equal(again.date.toISOString(), before.date.toISOString());
        const net = (e) => e.lines.map((l) => `${l.accountId}|${l.branchId}|${l.debit}|${l.credit}`).sort();
        assert.deepEqual(net(again), net(before));
        assert.equal((await repostMissing({ organizationId: biz.ctx.org._id, dryRun: true })).missing.length, 0);
        const s2 = await sources(biz.ctx);
        for (const c of Object.values(s2)) assert.equal(c.status, "ok", `${c.key}: ${c.problems.join("; ")}`);
        assert.ok(keep._id);
    });

    test("an entry that differs from its journal is drift; a journal deleted behind the books is an orphan", async () => {
        const biz = await live();
        const j = ok(await charge(biz, 50), 201);
        const k = ok(await charge(biz, 60), 201);
        const hbl = new mongoose.Types.ObjectId(id(biz.hbl));
        await JournalEntry.collection.updateOne(
            { _id: new mongoose.Types.ObjectId(j.entryId), "lines.accountId": hbl },
            { $inc: { "lines.$.credit": 1 } },
        );
        await ManualJournal.collection.deleteOne({ _id: new mongoose.Types.ObjectId(k._id) });
        const s = await sources(biz.ctx);
        assert.equal(s.drift.status, "fail");
        assert.equal(s.drift.items[0].postingKey, `manual:${j._id}`);
        assert.equal(s.orphanEntries.status, "fail");
        assert.equal(s.orphanEntries.items[0].type, "manual_journal");
        assert.equal(s.orphanEntries.items[0].sourceId, k._id);
        assert.equal(s.missingEntries.status, "ok");
    });

    test("a reversed journal (original plus reversal) is neither missing, drift nor orphan", async () => {
        const biz = await live();
        const j = ok(await charge(biz, 50), 201);
        ok(await biz.ctx.api.post(`/ledger/journal/${j._id}/reverse`, { reason: "reverse it" }));
        const s = await sources(biz.ctx);
        for (const c of Object.values(s)) assert.equal(c.status, "ok", `${c.key}: ${c.problems.join("; ")}`);
    });
});
