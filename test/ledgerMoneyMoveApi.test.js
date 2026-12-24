// General ledger Phase 5a: the money move API (/ledger/moves). Validation,
// the error contract, idempotency, ledger gates, owner-only access, reverse,
// the day lock and the list.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import MoneyMovement from "../src/Schemas/moneyMovement.js";
import Organization from "../src/Schemas/organization.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `mvapi-${Date.now()}-${++n}` });
const today = () => todayLocal();
const body = (res) => res.body;
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };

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
    const d1 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B1)}` }).lean();
    const d2 = await Account.findOne({ organizationId: ctx.org._id, systemKey: `drawer:${id(B2)}` }).lean();
    const owner = await Account.findOne({ organizationId: ctx.org._id, systemKey: "cash_with_owner" }).lean();
    return { ctx, B1, B2, hbl, jazz, d1, d2, owner };
}
const post = (ctx, b, headers = key()) => ctx.api.post("/ledger/moves", { day: today(), ...b }, headers);
const cap = (s, extra = {}) => ({ kind: "capital", amount: 100, toAccountId: id(s.hbl), ...extra });
const count = (ctx) => MoneyMovement.countDocuments({ organizationId: ctx.org._id });
const entries = (ctx) => JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "money_move" });

describe("validation and the error contract", () => {
    test("a good body: 201 with the full shape, rupees, and one balanced entry", async () => {
        const s = await shop();
        const res = await post(s.ctx, { kind: "transfer", amount: 1234.56, fromAccountId: id(s.d1), toAccountId: id(s.hbl), note: "  deposit  " });
        const m = ok(res, 201);
        assert.equal(m.kind, "transfer");
        assert.equal(m.amount, 1234.56);
        assert.equal(m.day, today());
        assert.equal(m.status, "active");
        assert.equal(m.replayed, false);
        assert.equal(m.note, "deposit");
        assert.deepEqual(m.from, { accountId: id(s.d1), name: s.d1.name, moneyKind: "cash", isDrawer: true, branchId: id(s.B1), branchName: "Main Branch" });
        assert.deepEqual(m.to, { accountId: id(s.hbl), name: "HBL", moneyKind: "bank", isDrawer: false, branchId: null, branchName: null });
        assert.equal(m.createdBy.id, id(s.ctx.admin));
        assert.equal(m.createdBy.name, "Owner Test");
        assert.ok(m.entryId);
        assert.equal(m.reversalEntryId, null);
        assert.equal(m.reversedAt, null);
        const e = await JournalEntry.findById(m.entryId).lean();
        assert.equal(e.postingKey, `move:${m._id}`);
        assert.equal(e.sourceType, "money_move");
        assert.equal(String(e.createdBy), id(s.ctx.admin));
        const stored = await MoneyMovement.findById(m._id).lean();
        assert.equal(String(stored.fromBranchId), id(s.B1));
        assert.equal(stored.toBranchId, null);
        assert.equal(stored.fingerprint.length, 64);
    });

    test("missing Idempotency-Key: 400 on idempotencyKey; an over-long one is the same", async () => {
        const s = await shop();
        for (const headers of [{}, { "Idempotency-Key": "x".repeat(101) }]) {
            const res = await post(s.ctx, cap(s), headers);
            assert.equal(res.status, 400);
            assert.equal(body(res).code, "VALIDATION_ERROR");
            assert.ok(body(res).errors.idempotencyKey);
        }
        assert.equal(await count(s.ctx), 0);
    });

    test("field errors, per field, nothing saved", async () => {
        const s = await shop();
        const A = id(s.hbl);
        const cases = [
            [{ kind: "other" }, "kind"],
            [{ kind: undefined }, "kind"],
            [{ amount: 0 }, "amount"],
            [{ amount: -5 }, "amount"],
            [{ amount: 10.005 }, "amount"],
            [{ amount: 1e9 + 1 }, "amount"],
            [{ amount: undefined }, "amount"],
            [{ amount: "abc" }, "amount"],
            [{ day: "2026-6-1" }, "day"],
            [{ day: "2026-02-30" }, "day"],
            [{ day: addDays(today(), 1) }, "day"],
            [{ note: "x".repeat(201) }, "note"],
            [{ toAccountId: undefined }, "toAccountId"],
            [{ toAccountId: "nope" }, "toAccountId"],
            [{ fromAccountId: A }, "fromAccountId"],                       // capital has no from
            [{ kind: "drawings", toAccountId: A }, "toAccountId"],       // drawings has no to
            [{ kind: "drawings", toAccountId: undefined }, "fromAccountId"],
            [{ kind: "transfer", fromAccountId: A, toAccountId: A }, "toAccountId"],
            [{ kind: "transfer", toAccountId: A }, "fromAccountId"],
            [{ surprise: 1 }, "surprise"],
        ];
        for (const [patch, field] of cases) {
            const res = await post(s.ctx, { ...cap(s), ...patch });
            assert.equal(res.status, 400, JSON.stringify(patch));
            assert.equal(body(res).code, "VALIDATION_ERROR", JSON.stringify(patch));
            assert.ok(body(res).errors[field], `${JSON.stringify(patch)} -> ${JSON.stringify(body(res).errors)}`);
        }
        assert.equal(await count(s.ctx), 0);
        assert.equal(await entries(s.ctx), 0);
        // 0.01 and 1e9 are fine.
        ok(await post(s.ctx, cap(s, { amount: 0.01 })), 201);
        ok(await post(s.ctx, cap(s, { amount: 1e9 })), 201);
    });

    test("a date before the books started is refused on `day`; the start day is fine", async () => {
        const s = await shop();
        const res = await post(s.ctx, cap(s, { day: "2026-04-30" }));
        assert.equal(res.status, 400);
        assert.equal(body(res).code, "VALIDATION_ERROR");
        assert.match(body(res).errors.day, /before your books started/);
        ok(await post(s.ctx, cap(s, { day: "2026-05-01" })), 201);
    });

    test("accounts: unknown, another organization, not a money account, turned off", async () => {
        const s = await shop();
        const other = await shop();
        const chartCapital = await Account.findOne({ organizationId: s.ctx.org._id, systemKey: "owner_capital" }).lean();
        const off = ok(await s.ctx.api.post("/money-accounts", { name: "Old wallet", moneyKind: "jazzcash", branchId: null }), 201);
        await Account.updateOne({ _id: off._id }, { $set: { isActive: false } });
        const bad = [
            id(new mongoose.Types.ObjectId()),
            id(other.hbl),
            id(chartCapital),
            id(off),
        ];
        for (const accountId of bad) {
            const res = await post(s.ctx, cap(s, { toAccountId: accountId }));
            assert.equal(res.status, 400, accountId);
            assert.equal(body(res).code, "BUSINESS_RULE");
            assert.ok(body(res).errors.toAccountId);
        }
        const res = await post(s.ctx, { kind: "transfer", amount: 5, fromAccountId: id(other.d1), toAccountId: id(s.hbl) });
        assert.equal(body(res).code, "BUSINESS_RULE");
        assert.ok(body(res).errors.fromAccountId);
        assert.equal(await count(s.ctx), 0);
    });
});

describe("idempotency", () => {
    test("same key and body: 200 replay with the same move and still one entry", async () => {
        const s = await shop();
        const k = key();
        const first = ok(await post(s.ctx, cap(s), k), 201);
        const again = await post(s.ctx, cap(s), k);
        const replay = ok(again, 200);
        assert.equal(replay.replayed, true);
        assert.equal(replay._id, first._id);
        assert.equal(replay.entryId, first.entryId);
        assert.equal(await count(s.ctx), 1);
        assert.equal(await entries(s.ctx), 1);
    });
    test("same key, different body: 409 IDEMPOTENCY_KEY_REUSED (amount, account, kind, day and note all count)", async () => {
        const s = await shop();
        const k = key();
        const first = ok(await post(s.ctx, cap(s, { note: "a" }), k), 201);
        const variants = [{ amount: 101 }, { toAccountId: id(s.d1) }, { kind: "drawings", toAccountId: undefined, fromAccountId: id(s.hbl) }, { day: addDays(today(), -1) }, { note: "b" }];
        for (const v of variants) {
            const res = await post(s.ctx, cap(s, { note: "a", ...v }), k);
            assert.equal(res.status, 409, JSON.stringify(v));
            assert.equal(body(res).code, "IDEMPOTENCY_KEY_REUSED");
            assert.deepEqual(res.body.data, { saved: { _id: first._id, amount: 100, createdAt: first.createdAt } });
        }
        assert.equal(await count(s.ctx), 1);
    });
    test("a key of another organization is not a replay", async () => {
        const a = await shop();
        const b = await shop();
        const k = key();
        ok(await post(a.ctx, cap(a), k), 201);
        ok(await post(b.ctx, cap(b), k), 201);
    });
    test("two parallel posts with the same key make ONE move and one entry", async () => {
        const s = await shop();
        const k = key();
        const [r1, r2] = await Promise.all([post(s.ctx, cap(s), k), post(s.ctx, cap(s), k)]);
        assert.deepEqual([r1.status, r2.status].sort(), [200, 201], JSON.stringify([r1.body, r2.body]));
        assert.equal(r1.body.data._id, r2.body.data._id);
        assert.equal(await count(s.ctx), 1);
        assert.equal(await entries(s.ctx), 1);
    });
});

describe("ledger gates and rollback", () => {
    test("not started: 409 LEDGER_NOT_STARTED and nothing is saved", async () => {
        const s = await shop({ started: false });
        const res = await post(s.ctx, cap(s));
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_NOT_STARTED");
        assert.equal(await count(s.ctx), 0);
    });
    test("opening pending: 409 LEDGER_OPENING_PENDING", async () => {
        const s = await shop();
        await Organization.updateOne({ _id: s.ctx.org._id }, { $set: { "ledger.openingPending": true } });
        const res = await post(s.ctx, cap(s));
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_OPENING_PENDING");
        assert.equal(await count(s.ctx), 0);
    });
    test("LEDGER_POSTING=off: create and reverse are 409 LEDGER_PAUSED, nothing half-saved", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        process.env.LEDGER_POSTING = "off";
        try {
            const res = await post(s.ctx, cap(s, { amount: 7 }));
            assert.equal(res.status, 409);
            assert.equal(body(res).code, "LEDGER_PAUSED");
            const rev = await s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "paused try" });
            assert.equal(rev.status, 409);
            assert.equal(body(rev).code, "LEDGER_PAUSED");
        } finally {
            delete process.env.LEDGER_POSTING;
        }
        assert.equal(await count(s.ctx), 1);
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "active");
    });
    test("a rule or validation failure rolls the move back: 500 LEDGER_MOVE_FAILED, no document", async () => {
        const s = await shop();
        const spy = mock.method(JournalEntry.prototype, "validate", async () => { throw new Error("JournalEntry: forced failure"); });
        const errLog = mock.method(console, "error", () => {});
        try {
            const res = await post(s.ctx, cap(s));
            assert.equal(res.status, 500);
            assert.equal(body(res).code, "LEDGER_MOVE_FAILED");
            assert.ok(errLog.mock.calls.some((c) => c.arguments[0] === "LEDGER_MOVE_FAILED"));
        } finally {
            spy.mock.restore();
            errLog.mock.restore();
        }
        assert.equal(await count(s.ctx), 0);
        assert.equal(await entries(s.ctx), 0);
        // The same key can be used again once the fault is gone.
        ok(await post(s.ctx, cap(s)), 201);
    });
});

describe("owner only", () => {
    test("manager and cashier get 403 on all four routes", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        for (const role of ["manager", "cashier"]) {
            const u = await staffUser(s.ctx, role, s.B1._id);
            const calls = [
                u.api.post("/ledger/moves", { day: today(), ...cap(s) }, key()),
                u.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "nope nope" }),
                u.api.get("/ledger/moves"),
                u.api.get(`/ledger/moves/${m._id}`),
            ];
            for (const res of await Promise.all(calls)) assert.equal(res.status, 403, role);
        }
        assert.equal(await count(s.ctx), 1);
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "active");
    });
    test("an owner of another organization gets 404 on get and reverse, and an empty list", async () => {
        const a = await shop();
        const b = await shop();
        const m = ok(await post(a.ctx, cap(a)), 201);
        assert.equal((await b.ctx.api.get(`/ledger/moves/${m._id}`)).status, 404);
        assert.equal((await b.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "not mine" })).status, 404);
        assert.equal(ok(await b.ctx.api.get("/ledger/moves")).total, 0);
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "active");
    });
});

describe("reverse", () => {
    test("reverses the books on the original date and month, flips the status, restores the balances", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, { kind: "transfer", amount: 800, fromAccountId: id(s.d1), toAccountId: id(s.hbl), day: "2026-06-30" }), 201);
        const rev = ok(await s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "  wrong account " }));
        assert.equal(rev.status, "reversed");
        assert.equal(rev.reversalReason, "wrong account");
        assert.equal(rev.reversedBy.id, id(s.ctx.admin));
        assert.ok(rev.reversedAt);
        assert.ok(rev.reversalEntryId);
        assert.equal(rev.entryId, m.entryId);

        const orig = await JournalEntry.findById(m.entryId).lean();
        const re = await JournalEntry.findById(rev.reversalEntryId).lean();
        assert.equal(String(re.reversalOf), String(orig._id));
        assert.equal(re.date.toISOString(), orig.date.toISOString());
        assert.equal(re.monthKey, "2026-06");
        assert.equal(re.sourceType, "money_move");
        assert.equal(re.postingKey, `rev:${orig._id}`);
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.net(s.d1.systemKey, s.B1._id), 500000);
        assert.equal(st.net(String(s.hbl._id), null), 0);
        assert.equal(st.total("ho_account"), 0);

        const again = await s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "second try" });
        assert.equal(again.status, 409);
        assert.equal(body(again).code, "MOVE_REVERSED");
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id, reversalOf: orig._id }), 1);
    });
    test("a reason of 3 letters is required; a bad or unknown id is 404", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        for (const b of [{}, { reason: "" }, { reason: "ab" }, { reason: "x".repeat(301) }, { reason: "fine reason", extra: 1 }]) {
            const res = await s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, b);
            assert.equal(res.status, 400, JSON.stringify(b));
            assert.equal(body(res).code, "VALIDATION_ERROR");
        }
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "active");
        assert.equal((await s.ctx.api.post(`/ledger/moves/${new mongoose.Types.ObjectId()}/reverse`, { reason: "gone away" })).status, 404);
        assert.equal((await s.ctx.api.post("/ledger/moves/not-an-id/reverse", { reason: "gone away" })).status, 404);
    });
    test("two parallel reverses: one wins, one is MOVE_REVERSED, one reversal entry", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        const r = await Promise.all([1, 2].map(() => s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "race test" })));
        assert.deepEqual(r.map((x) => x.status).sort(), [200, 409], JSON.stringify(r.map((x) => x.body)));
        assert.equal(r.find((x) => x.status === 409).body.code, "MOVE_REVERSED");
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id, reversalOf: { $exists: true } }), 1);
    });
    test("the status flip is conditional: a stored reversed move cannot be flipped again", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        const res = await MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: { status: "reversed", reversedAt: new Date(), reversedBy: s.ctx.admin._id, reversalReason: "direct" } });
        assert.equal(res.matchedCount, 1);
        const second = await MoneyMovement.updateOne({ _id: m._id, status: "active" }, { $set: { status: "reversed", reversedAt: new Date(), reversedBy: s.ctx.admin._id, reversalReason: "again" } });
        assert.equal(second.matchedCount, 0);
    });
    test("a move whose entry is missing cannot be reversed (nothing flips): 409 LEDGER_ENTRY_MISSING", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s)), 201);
        await JournalEntry.collection.deleteOne({ _id: new mongoose.Types.ObjectId(m.entryId) });
        const res = await s.ctx.api.post(`/ledger/moves/${m._id}/reverse`, { reason: "entry lost" });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "LEDGER_ENTRY_MISSING");
        assert.equal((await MoneyMovement.findById(m._id).lean()).status, "active", "the whole transaction rolled back");
    });
});

describe("the day lock (drawers only, no override)", () => {
    const close = (api, B, date, extra = {}) => api.post("/day-close", { branchId: id(B), date, countedCash: 5000, leftInDrawer: 1000, openingCash: 5000, note: "count", ...extra });

    test("an approved close of B1 blocks drawer moves of B1 on that day (409 DAY_CLOSED, canOverride false) but not bank, wallet, owner cash or another branch", async () => {
        const s = await shop();
        ok(await close(s.ctx.api, s.B1, today()), 201);
        const blocked = [
            { kind: "capital", amount: 10, toAccountId: id(s.d1) },
            { kind: "drawings", amount: 10, fromAccountId: id(s.d1) },
            { kind: "transfer", amount: 10, fromAccountId: id(s.d1), toAccountId: id(s.hbl) },
            { kind: "transfer", amount: 10, fromAccountId: id(s.hbl), toAccountId: id(s.d1) },
            { kind: "transfer", amount: 10, fromAccountId: id(s.d2), toAccountId: id(s.d1) }, // B2 is open but B1 is not
        ];
        for (const b of blocked) {
            const res = await post(s.ctx, b);
            assert.equal(res.status, 409, JSON.stringify(b));
            assert.equal(body(res).code, "DAY_CLOSED");
            assert.equal(body(res).canOverride, false);
            assert.equal(body(res).day.date, today());
            assert.ok(body(res).errors.day);
            assert.match(body(res).message, /Main Branch/);
        }
        assert.equal(await count(s.ctx), 0);
        // Allowed: bank <-> wallet, owner cash, other branch drawer, capital into a bank.
        ok(await post(s.ctx, { kind: "transfer", amount: 10, fromAccountId: id(s.hbl), toAccountId: id(s.jazz) }), 201);
        ok(await post(s.ctx, { kind: "transfer", amount: 10, fromAccountId: id(s.owner), toAccountId: id(s.jazz) }), 201);
        ok(await post(s.ctx, { kind: "drawings", amount: 10, fromAccountId: id(s.d2) }), 201);
        ok(await post(s.ctx, cap(s)), 201);
        // An earlier open day of B1 is fine.
        ok(await post(s.ctx, { kind: "capital", amount: 10, toAccountId: id(s.d1), day: addDays(today(), -1) }), 201);
    });

    test("a pending close (manager) blocks too; a sent-back one does not", async () => {
        const s = await shop();
        const mgr = await staffUser(s.ctx, "manager", s.B1._id);
        const closed = ok(await close(mgr.api, s.B1, today()), 201);
        assert.equal(closed.status, "pending");
        let res = await post(s.ctx, { kind: "drawings", amount: 10, fromAccountId: id(s.d1) });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "DAY_CLOSED");
        ok(await s.ctx.api.post(`/day-close/${closed.id}/reject`, { reason: "count again please" }));
        res = await post(s.ctx, { kind: "drawings", amount: 10, fromAccountId: id(s.d1) });
        ok(res, 201);
    });

    test("a backdated move into a closed past day is blocked, and the error points at the day", async () => {
        const s = await shop();
        const y = addDays(today(), -1);
        ok(await close(s.ctx.api, s.B1, y), 201);
        const res = await post(s.ctx, { kind: "capital", amount: 10, toAccountId: id(s.d1), day: y });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "DAY_CLOSED");
        assert.equal(body(res).day.date, y);
        ok(await post(s.ctx, { kind: "capital", amount: 10, toAccountId: id(s.d1), day: today() }), 201);
    });

    test("reverse follows the same rule: blocked once the move's day is closed for that drawer, allowed for a bank-only move", async () => {
        const s = await shop();
        const drawerMove = ok(await post(s.ctx, { kind: "drawings", amount: 20, fromAccountId: id(s.d1) }), 201);
        const bankMove = ok(await post(s.ctx, { kind: "transfer", amount: 20, fromAccountId: id(s.hbl), toAccountId: id(s.jazz) }), 201);
        ok(await close(s.ctx.api, s.B1, today()), 201);
        const res = await s.ctx.api.post(`/ledger/moves/${drawerMove._id}/reverse`, { reason: "should not work" });
        assert.equal(res.status, 409);
        assert.equal(body(res).code, "DAY_CLOSED");
        assert.equal(body(res).canOverride, false);
        assert.equal((await MoneyMovement.findById(drawerMove._id).lean()).status, "active");
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id, reversalOf: { $exists: true } }), 0);
        ok(await s.ctx.api.post(`/ledger/moves/${bankMove._id}/reverse`, { reason: "bank move was wrong" }));
    });

    test("the books stay balanced and the drawer check stays green after moves around a close", async () => {
        const s = await shop();
        ok(await post(s.ctx, { kind: "capital", amount: 300, toAccountId: id(s.d1) }), 201);
        ok(await close(s.ctx.api, s.B1, today(), { countedCash: 5300, leftInDrawer: 300, openingCash: 5000 }), 201);
        const { runChecksSection } = await import("../src/services/ledger/checks.js");
        for (const section of ["books", "drawer", "sources"]) {
            const out = await runChecksSection({ organizationId: s.ctx.org._id, section, query: {} });
            assert.deepEqual(out.checks.filter((c) => c.status === "fail").map((c) => c.key), [], section);
        }
    });
});

describe("list and get", () => {
    test("filters, order, paging and the shape of a page", async () => {
        const s = await shop();
        const y = addDays(today(), -1);
        const a = ok(await post(s.ctx, cap(s, { day: y })), 201);
        const b = ok(await post(s.ctx, { kind: "drawings", amount: 5, fromAccountId: id(s.d2) }), 201);
        const c = ok(await post(s.ctx, { kind: "transfer", amount: 6, fromAccountId: id(s.hbl), toAccountId: id(s.jazz) }), 201);
        ok(await s.ctx.api.post(`/ledger/moves/${c._id}/reverse`, { reason: "oops oops" }));

        const all = ok(await s.ctx.api.get("/ledger/moves"));
        assert.equal(all.total, 3);
        assert.equal(all.page, 1);
        assert.equal(all.limit, 50);
        assert.equal(all.pages, 1);
        assert.deepEqual(all.items.map((m) => m._id), [c._id, b._id, a._id], "newest day first, then newest id");
        assert.equal(all.items[0].status, "reversed");
        assert.ok(all.items[0].reversalEntryId);

        const q = async (qs) => ok(await s.ctx.api.get(`/ledger/moves?${qs}`)).items.map((m) => m._id);
        assert.deepEqual(await q("kind=drawings"), [b._id]);
        assert.deepEqual(await q("status=reversed"), [c._id]);
        assert.deepEqual(await q("status=active"), [b._id, a._id]);
        assert.deepEqual(await q(`from=${today()}`), [c._id, b._id]);
        assert.deepEqual(await q(`to=${y}`), [a._id]);
        assert.deepEqual(await q(`from=${y}&to=${y}`), [a._id]);
        assert.deepEqual(await q(`accountId=${id(s.hbl)}`), [c._id, a._id], "matches the from or the to side");
        assert.deepEqual(await q(`accountId=${id(s.d2)}`), [b._id]);
        const page = ok(await s.ctx.api.get("/ledger/moves?limit=2&page=2"));
        assert.deepEqual(page.items.map((m) => m._id), [a._id]);
        assert.equal(page.total, 3);
        assert.equal(page.pages, 2);

        for (const bad of ["limit=101", "limit=0", "page=0", "kind=x", "status=x", "from=2026-1-1", "accountId=zz", `from=${today()}&to=${y}`, "extra=1"]) {
            const res = await s.ctx.api.get(`/ledger/moves?${bad}`);
            assert.equal(res.status, 400, bad);
            assert.equal(body(res).code, "VALIDATION_ERROR");
        }
    });
    test("get one: the full shape, 404 for unknown or malformed ids", async () => {
        const s = await shop();
        const m = ok(await post(s.ctx, cap(s, { note: "seed money" })), 201);
        const one = ok(await s.ctx.api.get(`/ledger/moves/${m._id}`));
        const { replayed, ...created } = m;
        assert.deepEqual(one, created);
        assert.equal((await s.ctx.api.get(`/ledger/moves/${new mongoose.Types.ObjectId()}`)).status, 404);
        assert.equal((await s.ctx.api.get("/ledger/moves/xyz")).status, 404);
    });
});
