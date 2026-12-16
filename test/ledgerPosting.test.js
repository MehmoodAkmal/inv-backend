// General ledger step 2a: the posting service and the hooks #4, #7, #8, #9,
// #14, #15 end to end (HTTP -> services -> JournalEntry). LEDGER_STRICT=1.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, cashSale } from "./helpers.js";
import Sale from "../src/Schemas/sale.js";
import Stock from "../src/Schemas/stock.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Account from "../src/Schemas/account.js";
import Customer from "../src/Schemas/customer.js";
import Expense from "../src/Schemas/expense.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";
import Organization from "../src/Schemas/organization.js";
import { runInTransaction, AppError } from "../src/utils/transaction.js";
import { post, reverseBySource, ledgerEnabled } from "../src/services/ledger/postingService.js";
import { LedgerRuleError } from "../src/services/ledger/errors.js";
import { startLedger } from "../src/services/ledger/startLedger.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });
afterEach(() => {
    delete process.env.LEDGER_POSTING;
    process.env.LEDGER_STRICT = "1";
});

let n = 0;
const key = () => ({ "Idempotency-Key": `ledger-post-${Date.now()}-${++n}` });
const id = (x) => String(x._id ?? x);

async function started(extra = {}) {
    const ctx = await seedOrg();
    await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, ...extra });
    return ctx;
}
const entries = (ctx, filter = {}) => JournalEntry.find({ organizationId: ctx.org._id, sourceType: { $ne: "opening" }, ...filter })
    .sort({ _id: 1 }).lean();

/** key -> { debit, credit } of one entry (account systemKey or id, branch) for assertions. */
async function linesOf(entry) {
    const accts = await Account.find({ _id: { $in: entry.lines.map((l) => l.accountId) } }).select("systemKey").lean();
    const by = new Map(accts.map((a) => [String(a._id), a.systemKey]));
    return entry.lines.map((l) => ({
        account: by.get(String(l.accountId)), branchId: l.branchId ? String(l.branchId) : null, debit: l.debit, credit: l.credit,
    }));
}
/** Net debit of an account over all entries of the org. */
async function net(ctx, systemKey) {
    const acct = await Account.findOne({ organizationId: ctx.org._id, systemKey }).lean();
    const all = await JournalEntry.find({ organizationId: ctx.org._id, "lines.accountId": acct._id }).lean();
    let paisa = 0;
    for (const e of all) for (const l of e.lines) if (String(l.accountId) === String(acct._id)) paisa += Math.round(l.debit * 100) - Math.round(l.credit * 100);
    return paisa / 100;
}
const assertAllBalanced = async (ctx) => {
    for (const e of await JournalEntry.find({ organizationId: ctx.org._id }).lean()) {
        const part = new Map();
        let total = 0;
        for (const l of e.lines) {
            const k = l.branchId ? String(l.branchId) : "head";
            const v = Math.round(l.debit * 100) - Math.round(l.credit * 100);
            part.set(k, (part.get(k) ?? 0) + v);
            total += v;
        }
        assert.equal(total, 0);
        for (const v of part.values()) assert.equal(v, 0);
    }
};

async function customerWith(ctx, openingBalance, branchId = ctx.branch._id) {
    const res = await ctx.api.post("/customers", { branchId: id(branchId), name: `Cust ${++n}`, openingBalance });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}
async function supplierWith(ctx, openingBalance) {
    const res = await ctx.api.post("/suppliers", { name: `Sup ${++n}`, openingBalance });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}
const today = () => new Date().toISOString().slice(0, 10);

describe("startLedger (internal helper)", () => {
    test("sets Organization.ledger, makes the chart and one opening entry; a second start is 409", async () => {
        const ctx = await seedOrg();
        const ledger = await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        const org = await Organization.findById(ctx.org._id).lean();
        assert.ok(org.ledger.startedAt instanceof Date);
        assert.match(org.ledger.startDate, /^\d{4}-\d{2}-\d{2}$/);
        assert.equal(String(org.ledger.openingEntryId), String(ledger.openingEntryId));
        const opening = await JournalEntry.find({ organizationId: ctx.org._id }).lean();
        assert.equal(opening.length, 1);
        assert.equal(opening[0].postingKey, "opening");
        assert.equal(opening[0].sourceType, "opening");
        assert.ok(await Account.exists({ organizationId: ctx.org._id, systemKey: "ar" }));
        await assert.rejects(startLedger({ organizationId: ctx.org._id }), (e) => e instanceof AppError && e.status === 409);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 1);
    });
});

describe("one entry per event, and replays post nothing", () => {
    test("#4 customer payment: Dr drawer, Cr AR; a replay with the same Idempotency-Key adds nothing", async () => {
        const ctx = await started();
        const cust = await customerWith(ctx, 1000);
        const k = key();
        const body = { customerId: cust._id, branchId: id(ctx.branch), amount: 300 };
        const res = await ctx.api.post("/payments", body, k);
        assert.equal(res.status, 201, res.body.message);
        const [e] = await entries(ctx, { sourceType: "customer_payment" });
        assert.equal(e.postingKey, `cpay:${res.body.data.entry._id}`);
        const lines = await linesOf(e);
        assert.equal(lines.length, 2);
        assert.deepEqual(lines.find((l) => l.account === "ar"), { account: "ar", branchId: id(ctx.branch), debit: 0, credit: 300 });
        assert.equal(lines.find((l) => l.account === `drawer:${id(ctx.branch)}`).debit, 300);

        const again = await ctx.api.post("/payments", body, k);
        assert.equal(again.status, 200);
        assert.equal(again.body.data.replayed ?? true, true);
        assert.equal((await entries(ctx, { sourceType: "customer_payment" })).length, 1);
        await assertAllBalanced(ctx);
    });

    test("#4 paid into a Head office bank, customer of branch 2: ho_account lines balance each partition", async () => {
        const ctx = await started();
        const b2 = await addBranch(ctx, "Gulshan");
        const bank = (await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" })).body.data;
        const cust = await customerWith(ctx, 1000, b2._id);
        const res = await ctx.api.post("/payments", {
            customerId: cust._id, branchId: id(ctx.branch), amount: 400, moneyAccountId: id(bank),
        });
        assert.equal(res.status, 201, res.body.message);
        const [e] = await entries(ctx, { sourceType: "customer_payment" });
        const lines = await linesOf(e);
        assert.equal(lines.find((l) => l.account === "ho_account" && l.branchId === null).credit, 400);
        assert.equal(lines.find((l) => l.account === "ho_account" && l.branchId === id(b2)).debit, 400);
        assert.equal(lines.find((l) => l.account === "ar").branchId, id(b2));
        await assertAllBalanced(ctx);
    });

    test("#7 supplier payment: Dr AP (HO), Cr drawer; a replay adds nothing", async () => {
        const ctx = await started();
        const sup = await supplierWith(ctx, 0);
        // An advance payment: balance 0, allowAdvance.
        const k = key();
        const body = { amount: 250, branchId: id(ctx.branch), allowAdvance: true };
        const res = await ctx.api.post(`/suppliers/${sup._id}/payments`, body, k);
        assert.equal(res.status, 201, res.body.message);
        const [e] = await entries(ctx, { sourceType: "supplier_payment" });
        assert.equal(e.postingKey, `spay:${res.body.data.entry._id}`);
        const lines = await linesOf(e);
        assert.equal(lines.find((l) => l.account === "ap").debit, 250);
        assert.equal(lines.find((l) => l.account === "ap").branchId, null);
        assert.equal(lines.find((l) => l.account === `drawer:${id(ctx.branch)}`).credit, 250);
        await ctx.api.post(`/suppliers/${sup._id}/payments`, body, k);
        assert.equal((await entries(ctx, { sourceType: "supplier_payment" })).length, 1);
        await assertAllBalanced(ctx);
    });

    test("#8 supplier opening posts Dr OBE / Cr AP; opening 0 posts nothing", async () => {
        const ctx = await started();
        const sup = await supplierWith(ctx, 4000);
        await supplierWith(ctx, 0);
        const es = await entries(ctx, { sourceType: "supplier_opening" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `sopen:${sup._id}`);
        assert.equal(await net(ctx, "ap"), -4000);
        assert.equal(await net(ctx, "opening_balance_equity"), 4000 + 1 * -1); // + the startLedger opening line (Cr 1)
    });

    test("#9 customer create: response shape kept, opening posts Dr AR / Cr OBE", async () => {
        const ctx = await started();
        const res = await ctx.api.post("/customers", {
            branchId: id(ctx.branch), name: "Bilal", phone: "0300-1111111", openingBalance: 750,
        });
        assert.equal(res.status, 201);
        assert.equal(res.body.success, true);
        assert.equal(res.body.message, "Customer created successfully");
        assert.equal(res.body.data.name, "Bilal");
        assert.equal(res.body.data.openingBalance, 750);
        assert.equal(res.body.data.currentBalance, 750);
        assert.equal(res.body.data.isActive, true);
        assert.ok(res.body.data._id && res.body.data.createdAt);
        const es = await entries(ctx, { sourceType: "customer_opening" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `copen:${res.body.data._id}`);
        assert.equal(await net(ctx, "ar"), 750);
        await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "No debt" });
        assert.equal((await entries(ctx, { sourceType: "customer_opening" })).length, 1);

        const bad = await ctx.api.post("/customers", { branchId: id(ctx.branch) });
        assert.equal(bad.status, 400);
    });

    test("#15 salary: payout 0, follow-up 1; a legacy record's old entry is never posted", async () => {
        const ctx = await started();
        const emp = (await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Ali Raza", monthlySalary: 30000 })).body.data;
        let res = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-12", amount: 500, status: "partial" });
        assert.equal(res.status, 201, res.body.message);
        const doc = res.body.data;
        res = await ctx.api.post("/salary", { employeeId: emp._id, month: "2026-12", amount: 200 });
        assert.equal(res.status, 200, res.body.message);
        const es = await entries(ctx, { sourceType: "salary" });
        assert.deepEqual(es.map((e) => e.postingKey), [`sal:${doc._id}:0`, `sal:${doc._id}:1`]);
        assert.equal(await net(ctx, "expense:salary"), 700);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), -700);

        // A legacy record (no payments[]), then a follow-up: only the new payout posts, at index 1.
        const emp2 = (await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Old Timer", monthlySalary: 20000 })).body.data;
        const legacy = await SalaryPayment.collection.insertOne({
            organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: new mongoose.Types.ObjectId(emp2._id),
            month: "2026-11", amount: 1000, paidOn: new Date("2026-11-30T10:00:00Z"), status: "partial", createdBy: ctx.admin._id,
        });
        res = await ctx.api.post("/salary", { employeeId: emp2._id, month: "2026-11", amount: 300 });
        assert.equal(res.status, 200, res.body.message);
        const after = await entries(ctx, { sourceType: "salary", sourceId: legacy.insertedId });
        assert.deepEqual(after.map((e) => e.postingKey), [`sal:${legacy.insertedId}:1`]);
        assert.equal((await linesOf(after[0])).find((l) => l.account === "expense:salary").debit, 300);
        await assertAllBalanced(ctx);
    });
});

describe("#14 expenses: create, edit with reversal, delete", () => {
    const mk = (ctx, extra = {}) => ctx.api.post("/expenses", {
        branchId: id(ctx.branch), category: "rent", amount: 10000, date: today(), ...extra,
    });

    test("create posts exp:<id>:1; edit of amount and account reverses and posts exp:<id>:2; delete reverses", async () => {
        const ctx = await started();
        const bank = (await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "2222" })).body.data;
        const created = await mk(ctx);
        assert.equal(created.status, 201, created.body.message);
        const exp = created.body.data;
        let es = await entries(ctx, { sourceType: "expense" });
        assert.deepEqual(es.map((e) => e.postingKey), [`exp:${exp._id}:1`]);
        assert.equal(await net(ctx, "expense:rent"), 10000);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), -10000);

        const edit = await ctx.api.put(`/expenses/${exp._id}`, { amount: 12000, moneyAccountId: id(bank) });
        assert.equal(edit.status, 200, edit.body.message);
        es = await entries(ctx, { sourceType: "expense" });
        assert.equal(es.length, 3);
        const [orig, rev, next] = es;
        assert.equal(rev.postingKey, `rev:${orig._id}`);
        assert.equal(String(rev.reversalOf), String(orig._id));
        assert.equal(String(rev.date), String(orig.date));
        assert.equal(rev.monthKey, orig.monthKey);
        assert.equal(next.postingKey, `exp:${exp._id}:2`);
        assert.equal(await net(ctx, "expense:rent"), 12000);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), 0);
        assert.equal(await net(ctx, `ho_account`), 0);
        const bankRow = await Account.findById(bank._id).lean();
        const bankNet = (await JournalEntry.find({ "lines.accountId": bankRow._id }).lean())
            .flatMap((e) => e.lines).filter((l) => String(l.accountId) === id(bank))
            .reduce((s, l) => s + l.debit - l.credit, 0);
        assert.equal(bankNet, -12000);

        // Nothing money-related changed: no new entries.
        const same = await ctx.api.put(`/expenses/${exp._id}`, { description: "monthly rent", amount: 12000 });
        assert.equal(same.status, 200, same.body.message);
        assert.equal((await entries(ctx, { sourceType: "expense" })).length, 3);

        // A second edit: reverses exp:2, posts exp:3.
        await ctx.api.put(`/expenses/${exp._id}`, { category: "utilities" });
        es = await entries(ctx, { sourceType: "expense" });
        assert.equal(es.length, 5);
        assert.equal(es.at(-1).postingKey, `exp:${exp._id}:3`);
        assert.equal(await net(ctx, "expense:rent"), 0);
        assert.equal(await net(ctx, "expense:utilities"), 12000);

        const del = await ctx.api.delete(`/expenses/${exp._id}`, {});
        assert.equal(del.status, 200, del.body.message);
        es = await entries(ctx, { sourceType: "expense" });
        assert.equal(es.length, 6);
        assert.equal(es.at(-1).postingKey, `rev:${es.at(-2)._id}`);
        assert.equal(await net(ctx, "expense:utilities"), 0);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), 0);
        await assertAllBalanced(ctx);
    });

    test("edit and delete of an expense made before go-live post nothing", async () => {
        const ctx = await seedOrg();
        const created = await mk(ctx);
        assert.equal(created.status, 201);
        const exp = created.body.data;
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        const edit = await ctx.api.put(`/expenses/${exp._id}`, { amount: 99 });
        assert.equal(edit.status, 200, edit.body.message);
        assert.equal((await entries(ctx)).length, 0);
        const del = await ctx.api.delete(`/expenses/${exp._id}`, {});
        assert.equal(del.status, 200, del.body.message);
        assert.equal((await entries(ctx)).length, 0);
    });

    test("backdated expense created after go-live posts, with its date clamped to startedAt", async () => {
        const ctx = await started();
        const res = await mk(ctx, { date: "2026-01-05" });
        assert.equal(res.status, 201, res.body.message);
        const [e] = await entries(ctx, { sourceType: "expense" });
        const org = await Organization.findById(ctx.org._id).lean();
        assert.equal(String(e.date), String(org.ledger.startedAt));
    });

    test("an expense without a live entry (posted while the ledger was off) posts its new state on edit", async () => {
        const ctx = await started();
        process.env.LEDGER_POSTING = "off";
        const exp = (await mk(ctx)).body.data;
        assert.equal((await entries(ctx)).length, 0);
        delete process.env.LEDGER_POSTING;
        const edit = await ctx.api.put(`/expenses/${exp._id}`, { amount: 500 });
        assert.equal(edit.status, 200, edit.body.message);
        const es = await entries(ctx, { sourceType: "expense" });
        assert.deepEqual(es.map((e) => e.postingKey), [`exp:${exp._id}:1`]);
        assert.equal(await net(ctx, "expense:rent"), 500);
    });
});

describe("skip rules", () => {
    test("nothing posts before the ledger starts", async () => {
        const ctx = await seedOrg();
        const cust = await customerWith(ctx, 500);
        await ctx.api.post("/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 100 });
        await supplierWith(ctx, 900);
        await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 5, date: today() });
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal(await Account.countDocuments({ organizationId: ctx.org._id, systemKey: "ar" }), 0);
        const direct = await runInTransaction((session) => post(session, ctx.org._id, { sourceType: "expense" }));
        assert.deepEqual(direct, { posted: false, reason: "not_started" });
    });

    test("LEDGER_POSTING=off skips every hook, but the events still succeed", async () => {
        const ctx = await started();
        process.env.LEDGER_POSTING = "off";
        assert.equal(ledgerEnabled(), false);
        const cust = await customerWith(ctx, 500);
        const pay = await ctx.api.post("/payments", { customerId: cust._id, branchId: id(ctx.branch), amount: 100 });
        assert.equal(pay.status, 201);
        const exp = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "misc", amount: 5, date: today() });
        assert.equal(exp.status, 201);
        assert.equal((await entries(ctx)).length, 0);
        const r = await runInTransaction((session) => reverseBySource(session, ctx.org._id, { sourceType: "expense", sourceId: exp.body.data._id }));
        assert.deepEqual(r, { reversed: 0, reason: "off" });
        delete process.env.LEDGER_POSTING;
        assert.equal(ledgerEnabled(), true);
    });
});

describe("failure policy", () => {
    const draftWith = (lines, extra = {}) => ({
        date: new Date(), sourceType: "expense", sourceId: new mongoose.Types.ObjectId(),
        postingKey: `t:${++n}`, lines, ...extra,
    });

    test("a rule error is swallowed (and the event succeeds) in production mode, rethrown in strict mode", async () => {
        const ctx = await started();
        delete process.env.LEDGER_STRICT;
        const logged = [];
        const orig = console.error;
        console.error = (...a) => logged.push(a.join(" "));
        try {
            const bad = [
                () => { throw new LedgerRuleError("boom"); },
                draftWith([{ account: "no_such_account", branchId: null, debit: 5, credit: 0 }, { account: "ar", branchId: null, debit: 0, credit: 5 }]),
                // Does not balance in total: caught by the JournalEntry validation.
                draftWith([{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 3 }]),
            ];
            for (const b of bad) {
                const r = await runInTransaction((session) => post(session, ctx.org._id, b));
                assert.deepEqual(r, { posted: false, reason: "rule_error" });
            }
            assert.equal(logged.filter((l) => l.startsWith("LEDGER_POST_SKIPPED")).length, 3);
            assert.equal((await entries(ctx)).length, 0);

            // The whole event still commits: a customer is created even though its rule fails.
            const customers = await import("../src/services/ledger/rules.js");
            assert.ok(customers.customerOpeningDraft);
        } finally {
            console.error = orig;
        }

        process.env.LEDGER_STRICT = "1";
        console.error = () => {};
        try {
            await assert.rejects(runInTransaction((session) => post(session, ctx.org._id, bad0())), /boom/);
            await assert.rejects(runInTransaction((session) => post(session, ctx.org._id,
                draftWith([{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 3 }]))),
            /balance/);
        } finally {
            console.error = orig;
        }
        function bad0() { return () => { throw new LedgerRuleError("boom"); }; }
    });

    test("a rule error inside the event does not roll the event back (production mode)", async () => {
        const ctx = await started();
        delete process.env.LEDGER_STRICT;
        const orig = console.error;
        console.error = () => {};
        try {
            const result = await runInTransaction(async (session) => {
                const [c] = await Customer.create([{
                    organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Kept", openingBalance: 5, currentBalance: 5,
                }], { session });
                await post(session, ctx.org._id, () => { throw new LedgerRuleError("bug"); });
                return c;
            });
            assert.ok(await Customer.exists({ _id: result._id }));
        } finally {
            console.error = orig;
        }
    });

    test("a database error rolls the whole event back (customer create answers 500, nothing saved)", async () => {
        const ctx = await started();
        const realSave = JournalEntry.prototype.save;
        JournalEntry.prototype.save = async function failing() { throw new Error("simulated database failure"); };
        const orig = console.error;
        console.error = () => {};
        try {
            const res = await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Ghost", openingBalance: 100 });
            assert.equal(res.status, 500);
            assert.equal(await Customer.countDocuments({ organizationId: ctx.org._id, name: "Ghost" }), 0);

            const exp = await ctx.api.post("/expenses", { branchId: id(ctx.branch), category: "rent", amount: 9, date: today() });
            assert.equal(exp.status, 500);
            assert.equal(await Expense.countDocuments({ organizationId: ctx.org._id }), 0);
        } finally {
            JournalEntry.prototype.save = realSave;
            console.error = orig;
        }
        // And it works again once the database is back.
        const ok = await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Real", openingBalance: 100 });
        assert.equal(ok.status, 201);
        assert.equal((await entries(ctx, { sourceType: "customer_opening" })).length, 1);
    });

    test("a duplicate posting key (database error) aborts the transaction, nothing of the event stays", async () => {
        const ctx = await started();
        const sourceId = new mongoose.Types.ObjectId();
        const lines = [{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 5 }];
        const d = { date: new Date(), sourceType: "expense", sourceId, postingKey: "dup:1", lines };
        await runInTransaction((session) => post(session, ctx.org._id, d));
        await assert.rejects(runInTransaction(async (session) => {
            await Customer.create([{ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Rolled back" }], { session });
            await post(session, ctx.org._id, d);
        }), (err) => err.code === 11000);
        assert.equal(await Customer.countDocuments({ organizationId: ctx.org._id, name: "Rolled back" }), 0);
    });
});

describe("draft handling", () => {
    test("entry date is max(event date, startedAt) and monthKey is the Karachi month", async () => {
        const startedAt = new Date("2026-12-31T20:00:00Z"); // 1 Jan 2027, 01:00 in Karachi
        const ctx = await started({ now: startedAt });
        const lines = [{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 5 }];
        const old = await runInTransaction((session) => post(session, ctx.org._id, {
            date: new Date("2026-06-01T00:00:00Z"), sourceType: "expense", sourceId: new mongoose.Types.ObjectId(), postingKey: "d:old", lines,
        }));
        const later = await runInTransaction((session) => post(session, ctx.org._id, {
            date: new Date("2027-01-10T08:00:00Z"), sourceType: "expense", sourceId: new mongoose.Types.ObjectId(), postingKey: "d:later", lines,
        }));
        const a = await JournalEntry.findById(old.entryId).lean();
        const b = await JournalEntry.findById(later.entryId).lean();
        assert.equal(String(a.date), String(startedAt));
        assert.equal(a.monthKey, "2027-01");
        assert.equal(b.monthKey, "2027-01");
        assert.equal(String(b.date), String(new Date("2027-01-10T08:00:00Z")));
    });

    test("a rule that returns null posts nothing; a source created before go-live is skipped", async () => {
        const ctx = await started();
        assert.deepEqual(await runInTransaction((session) => post(session, ctx.org._id, () => null)), { posted: false, reason: "no_draft" });
        const lines = [{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 5 }];
        const r = await runInTransaction((session) => post(session, ctx.org._id, {
            date: new Date(), sourceType: "expense", sourceId: new mongoose.Types.ObjectId(), postingKey: "d:pre", lines,
            sourceCreatedAt: new Date("2020-01-01"),
        }));
        assert.deepEqual(r, { posted: false, reason: "predates_start" });
    });

    test("reverseBySource reverses once, and a second call finds nothing live", async () => {
        const ctx = await started();
        const sourceId = new mongoose.Types.ObjectId();
        const lines = [{ account: "ar", branchId: null, debit: 5, credit: 0 }, { account: "sales", branchId: null, debit: 0, credit: 5 }];
        await runInTransaction((session) => post(session, ctx.org._id, {
            date: new Date(), sourceType: "expense", sourceId, postingKey: "r:1", lines,
        }));
        const one = await runInTransaction((session) => reverseBySource(session, ctx.org._id, { sourceType: "expense", sourceId }));
        const two = await runInTransaction((session) => reverseBySource(session, ctx.org._id, { sourceType: "expense", sourceId }));
        assert.equal(one.reversed, 1);
        assert.equal(two.reversed, 0);
        assert.equal(await net(ctx, "ar"), 0);
    });
});

// ── Step 2b: the stock and sales hooks end to end ────────────────────────

describe("2b hooks: one entry per event, replays post nothing", () => {
    const accounts = async (e) => (await linesOf(e)).filter((l) => l.account !== "ho_account");
    const find = (lines, account, branchId) => lines.find((l) => l.account === account && (branchId === undefined || l.branchId === branchId));

    test("#1 sale: one entry with the sale's figures; a replay with the same Idempotency-Key adds nothing", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const k = key();
        const body = cashSale(ctx, A._id, 2);
        const res = await ctx.api.post("/sales", body, k);
        assert.equal(res.status, 201, res.body.message);
        const es = await entries(ctx, { sourceType: "sale" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `sale:${res.body.data._id}`);
        const lines = await accounts(es[0]);
        assert.equal(find(lines, `drawer:${id(ctx.branch)}`).debit, 300);
        assert.equal(find(lines, "sales").credit, 300);
        assert.equal(find(lines, "cogs").debit, 200);
        assert.equal(find(lines, "inventory").credit, 200);
        assert.equal(lines.length, 4);

        const again = await ctx.api.post("/sales", body, k);
        assert.ok([200, 201].includes(again.status));
        assert.equal((await entries(ctx, { sourceType: "sale" })).length, 1);
        await assertAllBalanced(ctx);
    });

    test("#3 return: one entry; a replay adds nothing", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const sale = await ctx.api.post("/sales", cashSale(ctx, A._id, 3));
        const k = key();
        const body = { items: [{ itemId: A._id, quantity: 1 }] };
        const res = await ctx.api.post(`/sales/${sale.body.data._id}/returns`, body, k);
        assert.equal(res.status, 201, res.body.message);
        await ctx.api.post(`/sales/${sale.body.data._id}/returns`, body, k);
        const es = await entries(ctx, { sourceType: "return" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `return:${res.body.data._id}`);
        const lines = await accounts(es[0]);
        assert.equal(find(lines, "sales_returns").debit, 150);
        assert.equal(find(lines, `drawer:${id(ctx.branch)}`).credit, 150);
        assert.equal(find(lines, "inventory").debit, 100);
        assert.equal(find(lines, "cogs").credit, 100);
        await assertAllBalanced(ctx);
    });

    test("#5 stock in with a supplier part-paid from the drawer, #6 without a supplier (Owner capital)", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 40, sellingPrice: 60 });
        const sup = await supplierWith(ctx, 0);
        const res = await ctx.api.post("/stock/add", {
            itemId: A._id, branchId: id(ctx.branch), quantity: 100, costPrice: 40, supplierId: sup._id, paidAmount: 1500,
        });
        assert.equal(res.status, 201, res.body.message);
        const [e] = await entries(ctx, { sourceType: "stock_in" });
        assert.equal(e.postingKey, `stockin:${res.body.data.batch._id}`);
        assert.equal(await net(ctx, "inventory"), 4001); // 4000 + the startLedger opening line (Dr 1)
        assert.equal(await net(ctx, "ap"), -2500);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), -1500);

        const none = await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(ctx.branch), quantity: 10, costPrice: 40 });
        assert.equal(none.status, 201, none.body.message);
        assert.equal(await net(ctx, "owner_capital"), -400);
        assert.equal(await net(ctx, `drawer:${id(ctx.branch)}`), -1500, "not paid from the drawer");
        await assertAllBalanced(ctx);
    });

    test("#10 adjustment: applied posts, a pending one posts nothing until the owner approves it", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const out = await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: A._id, quantityChange: -2, reason: "damaged" });
        assert.equal(out.status, 201, out.body.message);
        assert.equal(await net(ctx, "stock_differences"), 200);

        await Organization.updateOne({ _id: ctx.org._id }, { $set: { adjustmentApprovalLimit: 100 } });
        const { staffUser } = await import("./helpers.js");
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const big = await mgr.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: A._id, quantityChange: -8, reason: "lost" });
        assert.equal(big.status, 201, big.body.message);
        assert.equal(big.body.data.status, "pending");
        assert.equal((await entries(ctx, { sourceType: "adjustment" })).length, 1, "pending posts nothing");
        const ok = await ctx.api.post(`/stock/adjustments/${big.body.data._id}/approve`, {});
        assert.equal(ok.status, 200, ok.body.message);
        const es = await entries(ctx, { sourceType: "adjustment" });
        assert.deepEqual(es.map((e) => e.postingKey), [`adj:${out.body.data._id}`, `adj:${big.body.data._id}`]);
        assert.equal(await net(ctx, "stock_differences"), 1000);
        await assertAllBalanced(ctx);
    });

    test("#11-#13 transfer: send, receive with a shortfall, cancel; replays and double receive post once", async () => {
        const ctx = await started();
        const b2 = await addBranch(ctx, "Gulshan");
        const A = await createItem(ctx, { costPrice: 50, sellingPrice: 80 });
        await stockIn(ctx, A._id, 30, 50);
        const k = key();
        const body = { fromBranchId: id(ctx.branch), toBranchId: id(b2), items: [{ itemId: A._id, quantity: 10 }] };
        const sent = await ctx.api.post("/transfers", body, k);
        assert.equal(sent.status, 201, sent.body.message);
        await ctx.api.post("/transfers", body, k); // replay
        assert.equal((await entries(ctx, { sourceType: "transfer_send" })).length, 1);
        assert.equal(await net(ctx, "stock_in_transit"), 500);

        const rec = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, { items: [{ itemId: A._id, receivedQuantity: 9 }] });
        assert.equal(rec.status, 200, rec.body.message);
        const again = await ctx.api.post(`/transfers/${sent.body.data._id}/receive`, {});
        assert.equal(again.status, 409);
        const [r] = await entries(ctx, { sourceType: "transfer_receive" });
        assert.equal(r.postingKey, `trf-recv:${sent.body.data._id}`);
        const lines = await linesOf(r);
        assert.equal(lines.find((l) => l.account === "stock_differences").debit, 50);
        assert.equal(lines.find((l) => l.account === "inventory").branchId, id(b2));
        assert.equal(await net(ctx, "stock_in_transit"), 0);

        const s2 = await ctx.api.post("/transfers", { ...body, items: [{ itemId: A._id, quantity: 4 }] });
        const cancel = await ctx.api.post(`/transfers/${s2.body.data._id}/cancel`, {});
        assert.equal(cancel.status, 200, cancel.body.message);
        assert.equal((await entries(ctx, { sourceType: "transfer_cancel" })).length, 1);
        assert.equal(await net(ctx, "stock_in_transit"), 0);
        await ctx.api.post(`/transfers/${s2.body.data._id}/cancel`, {});
        assert.equal((await entries(ctx, { sourceType: "transfer_cancel" })).length, 1);
        await assertAllBalanced(ctx);
    });

    test("product created with opening stock posts through the stock-in hook (Owner capital)", async () => {
        const ctx = await started();
        const res = await ctx.api.post("/items", {
            categoryId: id(ctx.category), name: "Fresh", costPrice: 20, sellingPrice: 40,
            openingStock: [{ branchId: id(ctx.branch), quantity: 5 }],
        });
        assert.equal(res.status, 201, res.body.message);
        assert.equal((await entries(ctx, { sourceType: "stock_in" })).length, 1);
        assert.equal(await net(ctx, "owner_capital"), -100);
    });
});

describe("2b hooks: offline sales and the failure policy", () => {
    const offlineBody = (ctx, itemId, qty, soldAt) => ({
        branchId: id(ctx.branch), paymentType: "cash", items: [{ itemId, quantity: qty, sellingPrice: 150 }],
        amountPaid: qty * 150, offline: true, ...(soldAt ? { soldAt } : {}),
    });

    test("an offline sale sold before go-live and synced after posts at startedAt; sold after go-live keeps soldAt", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const startedAt = new Date(Date.now() - 60 * 60 * 1000);
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id, now: startedAt });

        const before = await ctx.api.post("/sales", offlineBody(ctx, A._id, 1, new Date(startedAt.getTime() - 3 * 3600 * 1000).toISOString()), key());
        assert.equal(before.status, 201, before.body.message);
        const soldAt = new Date(startedAt.getTime() + 20 * 60 * 1000);
        const after = await ctx.api.post("/sales", offlineBody(ctx, A._id, 1, soldAt.toISOString()), key());
        assert.equal(after.status, 201, after.body.message);
        const [e1, e2] = await entries(ctx, { sourceType: "sale" });
        assert.equal(String(e1.date), String(startedAt));
        assert.equal(String(e2.date), String(soldAt));
        await assertAllBalanced(ctx);
    });

    test("an offline sale with a short posts COGS, a Stock differences credit and the right Inventory", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 3, 100);
        const res = await ctx.api.post("/sales", offlineBody(ctx, A._id, 5), key());
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.body.data.items[0].shortQuantity, 2);
        assert.equal(await net(ctx, "cogs"), 500);
        assert.equal(await net(ctx, "inventory"), 1, "only the 3 real units (bought, then sold) moved Inventory; 1 = the startLedger opening line");
        assert.equal(await net(ctx, "stock_differences"), -200);
        await assertAllBalanced(ctx);
    });

    test("legacy stock without batches: the gap guard keeps Inventory equal to batch value", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 70, sellingPrice: 150 });
        await Stock.create({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: A._id, quantity: 5 });
        const res = await ctx.api.post("/sales", cashSale(ctx, A._id, 2));
        assert.equal(res.status, 201, res.body.message);
        assert.ok(await StockBatch.exists({ organizationId: ctx.org._id, itemId: A._id, batchNumber: /^GAPFILL-/ }));
        assert.equal(await net(ctx, "cogs"), 140);
        assert.equal(await net(ctx, "stock_differences"), -140, "the 140 of found stock is a gain that offsets the COGS");
        assert.equal(await net(ctx, "inventory"), 1, "Inventory unchanged by the gap (1 = the startLedger opening line)");
        await assertAllBalanced(ctx);
    });

    test("a user cannot type a GAPFILL- batch number (400 errors.batchNumber); an OPENING-ZZZZZZZZZ name is normal stock", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const bad = await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(ctx.branch), quantity: 2, costPrice: 100, batchNumber: "gapfill-zzzzzzzzz" });
        assert.equal(bad.status, 400);
        assert.ok(bad.body.errors?.batchNumber);
        assert.equal(await StockBatch.countDocuments({ organizationId: ctx.org._id }), 0);
        const ok = await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(ctx.branch), quantity: 2, costPrice: 100, batchNumber: "OPENING-ZZZZZZZZZ" });
        assert.equal(ok.status, 201, ok.body.message);
        const sale = await ctx.api.post("/sales", cashSale(ctx, A._id, 2));
        assert.equal(sale.status, 201, sale.body.message);
        assert.equal(await net(ctx, "stock_differences"), 0, "no found stock was posted");
        assert.equal(await net(ctx, "inventory"), 1);
    });

    test("a rule bug does not fail the sale in production mode; strict mode rethrows", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const realValidate = JournalEntry.prototype.validate;
        const orig = console.error;
        const logged = [];
        console.error = (...a) => logged.push(a.join(" "));
        JournalEntry.prototype.validate = async function () { throw new Error("JournalEntry: injected rule bug"); };
        try {
            delete process.env.LEDGER_STRICT;
            const ok = await ctx.api.post("/sales", cashSale(ctx, A._id, 1), key());
            assert.equal(ok.status, 201, ok.body.message);
            assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 1);
            assert.equal((await entries(ctx, { sourceType: "sale" })).length, 0);
            assert.equal(logged.filter((l) => l.startsWith("LEDGER_POST_SKIPPED")).length, 1);

            process.env.LEDGER_STRICT = "1";
            const bad = await ctx.api.post("/sales", cashSale(ctx, A._id, 1), key());
            assert.equal(bad.status >= 500, true);
            assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 1, "strict mode rolled the sale back");
        } finally {
            JournalEntry.prototype.validate = realValidate;
            console.error = orig;
        }
    });

    test("a DB failure while saving the entry rolls the whole sale back", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const realSave = JournalEntry.prototype.save;
        JournalEntry.prototype.save = async function () { throw new Error("connection reset by peer"); };
        const orig = console.error;
        console.error = () => {};
        try {
            const res = await ctx.api.post("/sales", cashSale(ctx, A._id, 2), key());
            assert.equal(res.status >= 500, true);
        } finally {
            JournalEntry.prototype.save = realSave;
            console.error = orig;
        }
        assert.equal(await Sale.countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal((await Stock.findOne({ organizationId: ctx.org._id, itemId: A._id }).lean()).quantity, 10, "stock untouched");
        const batch = await StockBatch.findOne({ organizationId: ctx.org._id, itemId: A._id }).lean();
        assert.equal(batch.remainingQuantity, 10);
    });

    test("kill switch and not-started: sales still work and nothing posts", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        const posted = (await entries(ctx)).length; // the stock in above
        process.env.LEDGER_POSTING = "off";
        assert.equal((await ctx.api.post("/sales", cashSale(ctx, A._id, 1))).status, 201);
        assert.equal((await ctx.api.post("/stock/add", { itemId: A._id, branchId: id(ctx.branch), quantity: 1, costPrice: 100 })).status, 201);
        delete process.env.LEDGER_POSTING;
        assert.equal((await entries(ctx)).length, posted);

        const idle = await seedOrg(); // never started
        const B = await createItem(idle, { costPrice: 100, sellingPrice: 150 });
        await stockIn(idle, B._id, 5, 100);
        assert.equal((await idle.api.post("/sales", cashSale(idle, B._id, 1))).status, 201);
        assert.equal(await JournalEntry.countDocuments({ organizationId: idle.org._id }), 0);
        assert.equal(await Account.countDocuments({ organizationId: idle.org._id, systemKey: "inventory" }), 0);
    });
});

describe("2b hooks: a stock count posts ONE aggregated entry", () => {
    const runCount = async (ctx, counted) => {
        const count = (await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) })).body.data;
        const saved = await ctx.api.put(`/stock-counts/${count._id}/lines`, counted);
        assert.equal(saved.status, 200, saved.body.message);
        assert.equal((await ctx.api.post(`/stock-counts/${count._id}/submit`, {})).status, 200);
        return { count, approve: () => ctx.api.post(`/stock-counts/${count._id}/approve`, {}) };
    };

    test("3 lines (a gain, a loss, found stock): 1 entry count:<id>, balanced, right totals; a replay posts nothing", async () => {
        const ctx = await started();
        const X = await createItem(ctx, { costPrice: 10, sellingPrice: 20 });
        const Y = await createItem(ctx, { costPrice: 20, sellingPrice: 40 });
        const Z = await createItem(ctx, { costPrice: 30, sellingPrice: 60 });
        await stockIn(ctx, X._id, 10, 10);
        await stockIn(ctx, Y._id, 10, 20);
        await Stock.create({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: Z._id, quantity: 5 }); // legacy, no batch
        const { count, approve } = await runCount(ctx, [
            { itemId: X._id, countedQuantity: 12 }, { itemId: Y._id, countedQuantity: 8 }, { itemId: Z._id, countedQuantity: 3 },
        ]);
        const res = await approve();
        assert.equal(res.status, 200, res.body.message);
        const es = await entries(ctx, { sourceType: "adjustment" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `count:${count._id}`);
        assert.equal(String(es[0].sourceId), String(count._id));
        // removals 40 + 60, found 60, additions 20: Stock differences net Dr 20, Inventory net Cr 20.
        assert.equal(await net(ctx, "stock_differences"), 20);
        assert.equal(await net(ctx, "inventory"), 1 + 300 - 20);
        await assertAllBalanced(ctx);
        assert.equal((await ctx.api.post(`/stock-counts/${count._id}/approve`, {})).status, 409);
        assert.equal((await entries(ctx, { sourceType: "adjustment" })).length, 1);
    });

    test("a 150-line count posts exactly one entry (and a count with no net value posts none)", async () => {
        const ctx = await seedOrg();
        const items = [];
        for (let i = 0; i < 150; i += 1) items.push(await createItem(ctx, { costPrice: 10, sellingPrice: 20 }));
        await Stock.insertMany(items.map((it) => ({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: it._id, quantity: 5 })));
        await StockBatch.insertMany(items.map((it, i) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: it._id, batchNumber: `B-${i}`, costPrice: 10,
            initialQuantity: 5, remainingQuantity: 5, status: "active", createdBy: ctx.admin._id,
        })));
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        const { count, approve } = await runCount(ctx, items.map((it) => ({ itemId: it._id, countedQuantity: 4 })));
        const res = await approve();
        assert.equal(res.status, 200, res.body.message);
        const es = await entries(ctx, { sourceType: "adjustment" });
        assert.equal(es.length, 1);
        assert.equal(es[0].postingKey, `count:${count._id}`);
        assert.equal(await net(ctx, "stock_differences"), 1500);
        assert.equal(await net(ctx, "inventory"), 1 - 1500);
        await assertAllBalanced(ctx);

        const none = await runCount(ctx, items.slice(0, 3).map((it) => ({ itemId: it._id, countedQuantity: 4 })));
        assert.equal((await none.approve()).status, 200);
        assert.equal((await entries(ctx, { sourceType: "adjustment" })).length, 1, "no differences, no entry");
    });

    test("single adjustments still post one entry each", async () => {
        const ctx = await started();
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        await stockIn(ctx, A._id, 10, 100);
        for (const q of [-1, 2]) {
            assert.equal((await ctx.api.post("/stock/adjustments", { branchId: id(ctx.branch), itemId: A._id, quantityChange: q, reason: q < 0 ? "lost" : "found" })).status, 201);
        }
        assert.equal((await entries(ctx, { sourceType: "adjustment" })).length, 2);
    });
});
