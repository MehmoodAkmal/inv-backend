// Customer write-off (bad debt) Steps A+B: the API, balance mechanics, the
// journal entry, idempotency, races, gates, owner-only, repost, Checks,
// day close and the statement. plans/customer-write-off.md
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { assertEntriesBalanced, assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { busyBusiness } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { manualPolicy, controlledMessage } from "../src/services/ledger/manualPolicy.js";
import { customerWriteOffDraft } from "../src/services/ledger/rules.js";
import { clearChartCache } from "../src/services/ledger/chart.js";
import { todayLocal } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import Customer from "../src/Schemas/customer.js";
import CustomerWriteOff from "../src/Schemas/customerWriteOff.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import Organization from "../src/Schemas/organization.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `wo-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };

async function shop({ started = true, balance = 1000 } = {}) {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    if (started) {
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 3600 * 1000),
            openingLines: [
                { account: { drawerOf: B1._id }, branchId: B1._id, debit: 5000, credit: 0 },
                { account: { drawerOf: B2._id }, branchId: B2._id, debit: 5000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 10000 },
            ],
        });
    }
    const cust = ok(await ctx.api.post("/customers", { branchId: id(B2), name: "Bilal", openingBalance: balance }), 201);
    return { ctx, B1, B2, cust };
}
const wo = (s, body, headers = key(), customer = s.cust) => s.ctx.api.post(`/customers/${id(customer)}/write-off`, { reason: "Moved away", ...body }, headers);
const balance = async (c) => (await Customer.findById(id(c)).lean()).currentBalance;
const entriesOf = (s) => JournalEntry.find({ organizationId: s.ctx.org._id, sourceType: "customer_writeoff" }).sort({ _id: 1 }).lean();
/** Entries balanced, Head office account 0, AR per branch = the customers (the helper's AP line trips on -0 without suppliers). */
async function booksAgree(s) {
    const st = await ledgerState(s.ctx.org._id);
    assertEntriesBalanced(st.entries);
    assert.equal(st.total("ho_account"), 0);
    const customers = await Customer.find({ organizationId: s.ctx.org._id }).lean();
    const byBranch = new Map();
    for (const c of customers) byBranch.set(String(c.branchId), (byBranch.get(String(c.branchId)) ?? 0) + Math.round(c.currentBalance * 100));
    for (const [b, v] of byBranch) assert.equal(st.net("ar", b), v, `AR of ${b} = customers`);
}
const acct = (orgId, systemKey) => Account.findOne({ organizationId: orgId, systemKey }).lean();

describe("create", () => {
    test("partial: balance, statement row, balanced entry on the customer's branch, AR still equals the customers", async () => {
        const s = await shop();
        const data = ok(await wo(s, { amount: 400.5 }), 201);
        assert.equal(data.replayed, false);
        assert.equal(data.currentBalance, 599.5);
        const w = data.writeOff;
        assert.equal(w.amount, 400.5);
        assert.equal(w.status, "active");
        assert.equal(w.balanceBefore, 1000);
        assert.equal(w.balanceAfter, 599.5);
        assert.equal(w.customerName, "Bilal");
        assert.equal(w.branchId, id(s.B2));
        assert.equal(w.createdBy.name, "Owner Test");
        assert.ok(w.entryId);
        assert.equal(w.reversalEntryId, null);

        const stored = await CustomerWriteOff.findById(w._id).lean();
        assert.equal(stored.fingerprint.length, 64);
        const row = await LedgerEntry.findOne({ customerId: s.cust._id, type: "writeoff" }).lean();
        assert.equal(row.amount, 400.5);
        assert.equal(row.balanceAfter, 599.5);
        assert.equal(String(row.referenceWriteOffId), w._id);
        assert.equal(row.note, "Moved away");
        assert.equal(row.clientRequestId, undefined, "separate idempotency namespace from payments");
        assert.equal(row.atSale, undefined);

        const [e] = await entriesOf(s);
        assert.equal(e.postingKey, `wo:${w._id}`);
        assert.equal(String(e._id), w.entryId);
        assert.equal(e.lines.length, 2, "one partition: no Head office lines");
        const bad = await acct(s.ctx.org._id, "bad_debts");
        const ar = await acct(s.ctx.org._id, "ar");
        const dr = e.lines.find((l) => String(l.accountId) === String(bad._id));
        const cr = e.lines.find((l) => String(l.accountId) === String(ar._id));
        assert.deepEqual([dr.debit, dr.credit, String(dr.branchId)], [400.5, 0, id(s.B2)]);
        assert.deepEqual([cr.debit, cr.credit, String(cr.branchId)], [0, 400.5, id(s.B2)]);
        assertEntriesBalanced(await JournalEntry.find({ organizationId: s.ctx.org._id }).lean());
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.total("ho_account"), 0);
        await booksAgree(s);
    });

    test("full write-off takes the balance to 0; a customer with nothing owed is 400 on amount", async () => {
        const s = await shop({ balance: 250 });
        const d = ok(await wo(s, { amount: 250 }), 201);
        assert.equal(d.currentBalance, 0);
        assert.equal((await Customer.findById(id(s.cust)).lean()).isActive, true, "not deactivated automatically");
        const res = await wo(s, { amount: 1 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.amount);
        assert.equal(await CustomerWriteOff.countDocuments({ customerId: s.cust._id }), 1);
    });

    test("over the balance is 400 on amount with the balance in the message; nothing changes", async () => {
        const s = await shop({ balance: 300 });
        const res = await wo(s, { amount: 300.01 });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.match(res.body.errors.amount, /300\.00/);
        assert.equal(await balance(s.cust), 300);
        assert.equal(await CustomerWriteOff.countDocuments({}), 0 + await CustomerWriteOff.countDocuments({ organizationId: { $ne: s.ctx.org._id } }));
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, type: "writeoff" }), 0);
    });

    test("an inactive customer can be written off; a customer of another branch works for the owner", async () => {
        const s = await shop({ balance: 100 });
        await Customer.updateOne({ _id: s.cust._id }, { $set: { isActive: false } });
        ok(await wo(s, { amount: 100 }), 201);
        assert.equal(await balance(s.cust), 0);
    });

    test("validation: field errors, unknown keys, missing or over-long Idempotency-Key, unknown customer", async () => {
        const s = await shop();
        const cases = [
            [{ amount: 0 }, "amount"], [{ amount: -1 }, "amount"], [{ amount: 1.005 }, "amount"], [{ amount: 1e9 + 1 }, "amount"],
            [{ amount: undefined }, "amount"], [{ amount: "abc" }, "amount"],
            [{ reason: "ab" }, "reason"], [{ reason: undefined }, "reason"], [{ reason: "x".repeat(201) }, "reason"], [{ reason: "   " }, "reason"],
            [{ amount: 5, surprise: 1 }, "surprise"],
        ];
        for (const [patch, field] of cases) {
            const res = await wo(s, { amount: 5, ...patch });
            assert.equal(res.status, 400, JSON.stringify(patch));
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(res.body.errors[field], JSON.stringify(patch));
        }
        for (const headers of [{}, { "Idempotency-Key": "x".repeat(101) }]) {
            const res = await wo(s, { amount: 5 }, headers);
            assert.equal(res.status, 400);
            assert.ok(res.body.errors.idempotencyKey);
        }
        assert.equal((await wo(s, { amount: 5 }, key(), { _id: new mongoose.Types.ObjectId() })).status, 404);
        assert.equal((await wo(s, { amount: 5 }, key(), { _id: "nope" })).status, 404);
        assert.equal(await balance(s.cust), 1000);
    });
});

describe("idempotency", () => {
    test("replay returns 200 with the same record and touches nothing; same key with another body is 409", async () => {
        const s = await shop();
        const headers = key();
        const first = ok(await wo(s, { amount: 100 }, headers), 201);
        const again = ok(await wo(s, { amount: 100 }, headers), 200);
        assert.equal(again.replayed, true);
        assert.equal(again.writeOff._id, first.writeOff._id);
        assert.equal(again.currentBalance, 900);
        const clash = await wo(s, { amount: 101 }, headers);
        assert.equal(clash.status, 409);
        assert.equal(clash.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.deepEqual(clash.body.data, { saved: { _id: first.writeOff._id, amount: 100, createdAt: first.writeOff.createdAt } });
        const clash2 = await wo(s, { amount: 100, reason: "Different reason" }, headers);
        assert.equal(clash2.status, 409);
        assert.equal(await balance(s.cust), 900);
        assert.equal(await entriesOf(s).then((e) => e.length), 1);
    });

    test("two amounts at once with one key: one is written off, the other gets 409 with it", async () => {
        const s = await shop();
        const headers = key();
        const race = await Promise.all([10, 11].map((amount) => wo(s, { amount }, headers)));
        assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
        const won = race.find((r) => r.status === 201).body.data.writeOff;
        const { saved } = race.find((r) => r.status === 409).body.data;
        assert.deepEqual([saved._id, saved.amount], [won._id, won.amount]);
    });

    test("parallel identical requests write off once", async () => {
        const s = await shop();
        const headers = key();
        const res = await Promise.all(Array.from({ length: 6 }, () => wo(s, { amount: 300 }, headers)));
        for (const r of res) assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`);
        assert.equal(res.filter((r) => r.status === 201).length, 1);
        assert.equal(new Set(res.map((r) => r.body.data.writeOff._id)).size, 1);
        assert.equal(await balance(s.cust), 700);
        assert.equal(await CustomerWriteOff.countDocuments({ customerId: s.cust._id }), 1);
        assert.equal((await entriesOf(s)).length, 1);
    });
});

describe("races", () => {
    test("a payment and a write-off of the whole balance together: one wins, the balance is never negative", async () => {
        for (let i = 0; i < 3; i++) {
            const s = await shop({ balance: 100 });
            const [a, b] = await Promise.all([
                wo(s, { amount: 100 }),
                s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.B2), amount: 100 }, key()),
            ]);
            const wins = [a, b].filter((r) => [200, 201].includes(r.status));
            const losses = [a, b].filter((r) => r.status === 400);
            assert.equal(wins.length, 1, JSON.stringify([a.body, b.body]));
            assert.equal(losses.length, 1);
            assert.equal(losses[0].body.code, "BUSINESS_RULE");
            assert.equal(await balance(s.cust), 0);
            await booksAgree(s);
        }
    });

    test("two write-offs that together exceed the balance: only what fits is taken", async () => {
        const s = await shop({ balance: 100 });
        const res = await Promise.all([wo(s, { amount: 60 }), wo(s, { amount: 60 })]);
        assert.equal(res.filter((r) => r.status === 201).length, 1);
        assert.equal(res.filter((r) => r.status === 400).length, 1);
        assert.equal(await balance(s.cust), 40);
    });
});

describe("reverse", () => {
    test("restores the balance, adds a dated-now statement row, reverses the entry on the ORIGINAL date; AR stays exact", async () => {
        const s = await shop();
        const created = ok(await wo(s, { amount: 400 }), 201).writeOff;
        const [orig] = await entriesOf(s);
        const res = await s.ctx.api.post(`/write-offs/${created._id}/reverse`, { reason: "  Customer paid cash  " });
        const d = ok(res);
        assert.equal(d.currentBalance, 1000);
        assert.equal(d.writeOff.status, "reversed");
        assert.equal(d.writeOff.reversalReason, "Customer paid cash");
        assert.equal(d.writeOff.reversedBy.name, "Owner Test");
        assert.ok(d.writeOff.reversalEntryId);
        const row = await LedgerEntry.findOne({ customerId: s.cust._id, type: "writeoff_reversal" }).lean();
        assert.equal(row.amount, 400);
        assert.equal(row.balanceAfter, 1000);
        assert.equal(String(row.referenceWriteOffId), created._id);
        assert.equal(row.note, "Customer paid cash");
        const rev = await JournalEntry.findOne({ organizationId: s.ctx.org._id, postingKey: `rev:${orig._id}` }).lean();
        assert.equal(rev.date.getTime(), orig.date.getTime());
        assert.equal(String(rev.reversalOf), String(orig._id));
        const st = await ledgerState(s.ctx.org._id);
        assert.equal(st.total("bad_debts"), 0);
        await booksAgree(s);
        // After the reversal the customer can pay normally (the v1 recovery path).
        ok(await s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.B2), amount: 1000 }, key()), 201);
    });

    test("double reverse is 409 WRITEOFF_REVERSED; a parallel double reverse restores once", async () => {
        const s = await shop();
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        const res = await Promise.all([1, 2, 3].map(() => s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" })));
        assert.equal(res.filter((r) => r.status === 200).length, 1, JSON.stringify(res.map((r) => r.body)));
        for (const r of res.filter((x) => x.status !== 200)) {
            assert.equal(r.status, 409);
            assert.equal(r.body.code, "WRITEOFF_REVERSED");
        }
        assert.equal(await balance(s.cust), 1000);
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, type: "writeoff_reversal" }), 1);
        const again = await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" });
        assert.equal(again.body.code, "WRITEOFF_REVERSED");
    });

    test("reason 3..300 is required; a bad id or unknown id is 404; unknown keys are rejected", async () => {
        const s = await shop();
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        for (const body of [{}, { reason: "ab" }, { reason: "x".repeat(301) }, { reason: "fine reason", extra: 1 }]) {
            const res = await s.ctx.api.post(`/write-offs/${a._id}/reverse`, body);
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.equal(res.body.code, "VALIDATION_ERROR");
        }
        assert.equal((await s.ctx.api.post(`/write-offs/${new mongoose.Types.ObjectId()}/reverse`, { reason: "okay" })).status, 404);
        assert.equal((await s.ctx.api.post("/write-offs/nope/reverse", { reason: "okay" })).status, 404);
        assert.equal((await CustomerWriteOff.findById(a._id).lean()).status, "active");
    });

    test("reverse races a payment that would use the room: the balance is restored exactly", async () => {
        const s = await shop({ balance: 500 });
        const a = ok(await wo(s, { amount: 500 }), 201).writeOff;
        const [r, p] = await Promise.all([
            s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" }),
            s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.B2), amount: 100 }, key()),
        ]);
        assert.equal(r.status, 200);
        assert.ok([201, 400].includes(p.status));
        assert.equal(await balance(s.cust), p.status === 201 ? 400 : 500);
        await booksAgree(s);
    });
});

describe("owner only and organization scope", () => {
    test("manager and cashier get 403 on every route; another organization gets 404", async () => {
        const s = await shop();
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        for (const role of ["manager", "cashier"]) {
            const u = await staffUser(s.ctx, role, s.B2._id);
            assert.equal((await u.api.post(`/customers/${id(s.cust)}/write-off`, { amount: 5, reason: "nope" }, key())).status, 403, role);
            assert.equal((await u.api.post(`/write-offs/${a._id}/reverse`, { reason: "nope" })).status, 403, role);
            assert.equal((await u.api.get("/write-offs")).status, 403, role);
            assert.equal((await u.api.get(`/write-offs/${a._id}`)).status, 403, role);
        }
        assert.equal(await balance(s.cust), 900);
        const other = await shop();
        assert.equal((await other.ctx.api.post(`/customers/${id(s.cust)}/write-off`, { amount: 5, reason: "nope" }, key())).status, 404);
        assert.equal((await other.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "nope" })).status, 404);
        assert.equal((await other.ctx.api.get(`/write-offs/${a._id}`)).status, 404);
        assert.equal((await other.ctx.api.get("/write-offs")).body.data.total, 0);
        assert.equal(await balance(s.cust), 900);
    });
});

describe("list and get", () => {
    test("filters (status, customer, dates), paging, newest first, shape", async () => {
        const s = await shop({ balance: 1000 });
        const c2 = ok(await s.ctx.api.post("/customers", { branchId: id(s.B1), name: "Chand", openingBalance: 700 }), 201);
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        const b = ok(await wo(s, { amount: 200 }), 201).writeOff;
        const c = ok(await wo(s, { amount: 50 }, key(), c2), 201).writeOff;
        ok(await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" }));

        const all = ok(await s.ctx.api.get("/write-offs"));
        assert.equal(all.total, 3);
        assert.deepEqual(all.items.map((i) => i._id), [c._id, b._id, a._id]);
        assert.deepEqual([all.page, all.limit, all.pages], [1, 50, 1]);
        assert.equal(ok(await s.ctx.api.get("/write-offs?status=reversed")).items[0]._id, a._id);
        assert.equal(ok(await s.ctx.api.get(`/write-offs?customerId=${id(c2)}`)).total, 1);
        const paged = ok(await s.ctx.api.get("/write-offs?limit=2&page=2"));
        assert.deepEqual(paged.items.map((i) => i._id), [a._id]);
        assert.equal(paged.pages, 2);
        const today = new Date().toISOString().slice(0, 10);
        assert.equal(ok(await s.ctx.api.get(`/write-offs?from=${today}&to=${today}`)).total >= 0, true);
        assert.equal(ok(await s.ctx.api.get("/write-offs?from=2020-01-01&to=2020-01-31")).total, 0);
        for (const q of ["status=zzz", "limit=101", "from=2026-02-30", "customerId=xyz", "bogus=1", "from=2026-05-02&to=2026-05-01"]) {
            assert.equal((await s.ctx.api.get(`/write-offs?${q}`)).status, 400, q);
        }
        const one = ok(await s.ctx.api.get(`/write-offs/${a._id}`));
        assert.equal(one.status, "reversed");
        assert.ok(one.entryId && one.reversalEntryId);
        assert.equal((await s.ctx.api.get(`/write-offs/${new mongoose.Types.ObjectId()}`)).status, 404);
        assert.equal((await s.ctx.api.get("/write-offs/nope")).status, 404);
    });
});

describe("the books: not started, gates, repost, lazy account", () => {
    test("ledger not started: balance and statement only, no entry; reversing before start works; reversing after start is refused", async () => {
        const s = await shop({ started: false });
        const created = ok(await wo(s, { amount: 300 }), 201).writeOff;
        assert.equal(created.entryId, null);
        assert.equal(await balance(s.cust), 700);
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id }), 0);
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, type: "writeoff" }), 1);
        assert.equal(await Account.countDocuments({ organizationId: s.ctx.org._id, systemKey: "bad_debts" }), 0);

        // Reverse while still not started: fine, no entry work.
        ok(await s.ctx.api.post(`/write-offs/${created._id}/reverse`, { reason: "Mistake" }));
        assert.equal(await balance(s.cust), 1000);
        assert.equal(await JournalEntry.countDocuments({ organizationId: s.ctx.org._id }), 0);

        // A second one, then the books start; the opening carries the lower balance.
        const second = ok(await wo(s, { amount: 400 }), 201).writeOff;
        await startLedger({
            organizationId: s.ctx.org._id, userId: s.ctx.admin._id, now: new Date(),
            openingLines: [{ account: "ar", branchId: s.B2._id, debit: 600, credit: 0 }, { account: "opening_balance_equity", branchId: null, debit: 0, credit: 600 }],
        });
        const refused = await s.ctx.api.post(`/write-offs/${second._id}/reverse`, { reason: "Too late" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.code, "WRITEOFF_ENTRY_MISSING");
        assert.equal(await balance(s.cust), 600, "nothing changed");
        assert.equal((await CustomerWriteOff.findById(second._id).lean()).status, "active");
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, type: "writeoff_reversal" }), 1, "only the first reversal row");
        // A new write-off after start posts normally.
        ok(await wo(s, { amount: 100 }), 201);
        assert.equal((await entriesOf(s)).length, 1);
    });

    test("opening pending and LEDGER_POSTING=off: reverse is 409 and nothing is half-saved; create still works soft", async () => {
        const s = await shop();
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        await Organization.updateOne({ _id: s.ctx.org._id }, { $set: { "ledger.openingPending": true } });
        let r = await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" });
        assert.equal(r.status, 409);
        assert.equal(r.body.code, "LEDGER_OPENING_PENDING");
        await Organization.updateOne({ _id: s.ctx.org._id }, { $unset: { "ledger.openingPending": 1 } });
        process.env.LEDGER_POSTING = "off";
        try {
            r = await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" });
            assert.equal(r.status, 409);
            assert.equal(r.body.code, "LEDGER_PAUSED");
            const soft = ok(await wo(s, { amount: 50 }), 201);
            assert.equal(soft.writeOff.entryId, null, "paused: no entry, repost-missing repairs it");
        } finally { delete process.env.LEDGER_POSTING; }
        assert.equal((await CustomerWriteOff.findById(a._id).lean()).status, "active");
        assert.equal(await balance(s.cust), 850);
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, type: "writeoff_reversal" }), 0);
    });

    test("repost restores a deleted entry (also of a reversed write-off) with the same lines; a second run finds nothing", async () => {
        const s = await shop();
        const a = ok(await wo(s, { amount: 100 }), 201).writeOff;
        const b = ok(await wo(s, { amount: 200 }), 201).writeOff;
        ok(await s.ctx.api.post(`/write-offs/${b._id}/reverse`, { reason: "Paid up" }));
        const before = (await entriesOf(s)).map((e) => [e.postingKey, e.lines.map((l) => `${l.accountId}|${l.branchId}|${l.debit}|${l.credit}`).sort()]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
        // Only the originals (a reversal that lost its original is the known limit of repost, same as for moves).
        await JournalEntry.collection.deleteMany({ organizationId: s.ctx.org._id, postingKey: { $in: [`wo:${a._id}`, `wo:${b._id}`] } });
        const dry = await repostMissing({ organizationId: s.ctx.org._id, dryRun: true });
        assert.deepEqual(dry.missing.filter((m) => m.type === "customer_writeoff").map((m) => m.postingKey).sort(), [`wo:${a._id}`, `wo:${b._id}`].sort());
        const out = await repostMissing({ organizationId: s.ctx.org._id });
        assert.equal(out.scanned.customer_writeoff, 2);
        assert.deepEqual(out.ruleErrors, []);
        const after = (await entriesOf(s)).map((e) => [e.postingKey, e.lines.map((l) => `${l.accountId}|${l.branchId}|${l.debit}|${l.credit}`).sort()]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
        assert.deepEqual(after, before);
        assert.equal((await repostMissing({ organizationId: s.ctx.org._id })).missing.length, 0);
    });

    test("an existing organization without the Bad debts account gets it on the first write-off (parallel too); it is created once", async () => {
        const s = await shop();
        await Account.collection.deleteOne({ organizationId: s.ctx.org._id, systemKey: "bad_debts" });
        clearChartCache();
        const res = await Promise.all([wo(s, { amount: 10 }), wo(s, { amount: 20 }), wo(s, { amount: 30 })]);
        for (const r of res) assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(await Account.countDocuments({ organizationId: s.ctx.org._id, systemKey: "bad_debts" }), 1);
        assert.equal((await entriesOf(s)).length, 3);
        const bad = await acct(s.ctx.org._id, "bad_debts");
        assert.deepEqual([bad.code, bad.type, bad.group, bad.isSystem], ["6400", "expense", "expense", true]);
    });

    test("the rule uses the stored branch snapshot, rejects a bad amount, and a pre-go-live write-off never posts", () => {
        const w = { _id: new mongoose.Types.ObjectId(), amount: 12.34, branchId: new mongoose.Types.ObjectId(), customerName: "A", createdAt: new Date("2026-01-01"), createdBy: new mongoose.Types.ObjectId() };
        const d = customerWriteOffDraft({ writeOff: w });
        assert.equal(d.postingKey, `wo:${w._id}`);
        assert.equal(d.sourceType, "customer_writeoff");
        assert.deepEqual(d.lines.map((l) => [l.account, String(l.branchId), l.debit, l.credit]), [["bad_debts", String(w.branchId), 12.34, 0], ["ar", String(w.branchId), 0, 12.34]]);
        assert.throws(() => customerWriteOffDraft({ writeOff: { ...w, amount: 0 } }), /above zero/);
        assert.equal(d.sourceCreatedAt, w.createdAt);
    });
});

describe("manual journal still blocks Bad debts", () => {
    test("policy: controlled, with a pointer to the Customers page", () => {
        const a = { systemKey: "bad_debts", name: "Bad debts", isMoney: false };
        assert.deepEqual(manualPolicy(a), { ok: false, reason: "CONTROLLED" });
        assert.match(controlledMessage(a), /Write off/);
    });

    test("API: a manual journal line on Bad debts is refused CONTROLLED", async () => {
        const s = await shop();
        ok(await wo(s, { amount: 10 }), 201);
        const bad = await acct(s.ctx.org._id, "bad_debts");
        const owner = await acct(s.ctx.org._id, "owner_capital");
        const today = todayLocal();
        const res = await s.ctx.api.post("/ledger/journal", {
            day: today, reason: "try it",
            lines: [{ accountId: id(bad), debit: 5 }, { accountId: id(owner), credit: 5 }],
        }, key());
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, "BUSINESS_RULE", JSON.stringify(res.body));
        assert.ok(res.body.errors["lines.0.accountId"]);
    });
});

describe("day close and the customer list/statement", () => {
    test("expected cash is identical before and after a write-off and its reversal; no late-change rows", async () => {
        const s = await shop();
        const expected = async () => ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.B2)}`));
        const before = await expected();
        const a = ok(await wo(s, { amount: 300 }), 201).writeOff;
        const mid = await expected();
        ok(await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" }));
        const end = await expected();
        assert.deepEqual(mid, before);
        assert.deepEqual(end, before);
        assert.equal(await mongoose.model("DayCloseChange").countDocuments({ organizationId: s.ctx.org._id }), 0);
        assert.equal(await LedgerEntry.countDocuments({ customerId: s.cust._id, afterDayClose: true }), 0);
    });

    test("statement keeps the balanceAfter chain; 'last transaction' ignores write-offs", async () => {
        const s = await shop({ balance: 1000 });
        const old = new Date(Date.now() - 5 * 86400 * 1000);
        const custOid = new mongoose.Types.ObjectId(id(s.cust));
        await LedgerEntry.collection.insertOne({
            organizationId: s.ctx.org._id, branchId: s.B2._id, customerId: custOid, type: "payment", amount: 1, balanceAfter: 1000,
            createdBy: s.ctx.admin._id, createdAt: old, updatedAt: old,
        });
        const a = ok(await wo(s, { amount: 400 }), 201).writeOff;
        ok(await s.ctx.api.post("/payments", { customerId: id(s.cust), branchId: id(s.B2), amount: 100 }, key()), 201);
        ok(await s.ctx.api.post(`/write-offs/${a._id}/reverse`, { reason: "Paid up" }));
        const st = ok(await s.ctx.api.get(`/payments/customer/${id(s.cust)}?limit=100`));
        const rows = st.entries ?? st.ledger ?? st.items;
        assert.ok(Array.isArray(rows), JSON.stringify(Object.keys(st)));
        const seq = rows.filter((r) => r.type !== "sale" || true).map((r) => [r.type, r.balanceAfter]);
        assert.deepEqual(seq.slice(-3), [["writeoff", 600], ["payment", 500], ["writeoff_reversal", 900]]);
        assert.equal(rows.find((r) => r.type === "writeoff").referenceWriteOffId, a._id);
        assert.equal(await balance(s.cust), 900);

        // lastTransactionDate: the newest real entry is the payment made now, so make the payment old and compare.
        await LedgerEntry.collection.updateMany({ customerId: custOid, type: "payment", amount: 100 }, { $set: { createdAt: new Date(Date.now() - 2 * 86400 * 1000) } });
        const list = ok(await s.ctx.api.get("/customers")).find((c) => c._id === id(s.cust));
        const last = new Date(list.lastTransactionDate).getTime();
        assert.ok(Math.abs(last - (Date.now() - 2 * 86400 * 1000)) < 60 * 1000, `${list.lastTransactionDate}: write-off rows (made now) do not count as activity`);
    });
});

describe("Checks with write-offs", () => {
    test("all four sections stay green: AR, plRecon (incl. a reversed one), the 8-part bridge sums exactly with badDebts", async () => {
        const biz = await busyBusiness({ startedAgoMs: 2.2 * 86400 * 1000, withClose: false });
        const { ctx, cust, B2 } = biz;
        const bal0 = (await Customer.findById(cust._id).lean()).currentBalance;
        assert.ok(bal0 > 300, `balance ${bal0}`);
        const a = ok(await ctx.api.post(`/customers/${cust._id}/write-off`, { amount: 150.25, reason: "Gone" }, key()), 201).writeOff;
        const b = ok(await ctx.api.post(`/customers/${cust._id}/write-off`, { amount: 99, reason: "Gone too" }, key()), 201).writeOff;
        ok(await ctx.api.post(`/write-offs/${b._id}/reverse`, { reason: "He paid" }));

        for (const section of ["books", "drawer", "period", "sources"]) {
            const out = await runChecksSection({ organizationId: ctx.org._id, section });
            const bad = out.checks.filter((c) => c.status === "fail");
            assert.deepEqual(bad.map((c) => `${c.key}: ${c.problems.join("; ")}`), [], section);
        }
        const period = await runChecksSection({ organizationId: ctx.org._id, section: "period" });
        const k = Object.fromEntries(period.checks.map((c) => [c.key, c]));
        const row = k.plRecon.rows.find((r) => r.branchName === "bad_debts");
        assert.ok(row, "bad_debts is compared");
        assert.equal(row.books, 150.25);
        assert.equal(row.documents, 150.25);
        const codes = k.plOld.bridge.map((x) => x.code);
        assert.deepEqual(codes, ["salaryBasis", "stockDifferences", "cashShortOver", "cogsRounding", "frozenMonths", "manualJournal", "badDebts", "unexplained"]);
        const part = (c) => k.plOld.bridge.find((x) => x.code === c).amount;
        assert.equal(part("badDebts"), -150.25);
        assert.equal(part("unexplained"), 0);
        const cents = (v) => Math.round(v * 100);
        assert.equal(k.plOld.bridge.reduce((s, x) => s + cents(x.amount), 0), cents(k.plOld.books) - cents(k.plOld.documents));
        const ar = (await runChecksSection({ organizationId: ctx.org._id, section: "books" })).checks.find((c) => c.key === "ar");
        assert.equal(ar.status, "ok");

        // A write-off whose entry is deleted is caught, then repaired.
        await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `wo:${a._id}` });
        const missing = (await runChecksSection({ organizationId: ctx.org._id, section: "sources" })).checks.find((c) => c.key === "missingEntries");
        assert.equal(missing.status, "fail");
        const plRecon = (await runChecksSection({ organizationId: ctx.org._id, section: "period" })).checks.find((c) => c.key === "plRecon");
        assert.equal(plRecon.status, "fail", "documents have the write-off, books do not");
        await repostMissing({ organizationId: ctx.org._id });
        for (const section of ["books", "period", "sources"]) {
            const out = await runChecksSection({ organizationId: ctx.org._id, section });
            assert.deepEqual(out.checks.filter((c) => c.status === "fail").map((c) => c.key), [], section);
        }
        // Orphan: the document is gone (raw delete), the entry stays.
        await CustomerWriteOff.collection.deleteOne({ _id: new mongoose.Types.ObjectId(a._id) });
        const orphan = (await runChecksSection({ organizationId: ctx.org._id, section: "sources" })).checks.find((c) => c.key === "orphanEntries");
        assert.equal(orphan.status, "fail");
        assert.ok(B2);
    });
});
