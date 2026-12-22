// QA A8 (item 12): POST /salary/:id/reverse. A payout is corrected by a
// negative entry; the books, the day close, the Checks and repost agree.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser, addBranch } from "./helpers.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { ledgerState, assertEntriesBalanced } from "./ledgerInvariant.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";
import SalaryPayment from "../src/Schemas/salaryPayment.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import MonthClose from "../src/Schemas/monthClose.js";
import DayCloseChange from "../src/Schemas/dayCloseChange.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const id = (x) => String(x._id ?? x);
const month = () => todayLocal().slice(0, 7);
const DAY = 86400 * 1000;

async function employee(ctx, monthlySalary = 30000, branch = ctx.branch) {
    const res = await ctx.api.post("/employees", { branchId: id(branch), name: "Ali Raza", monthlySalary });
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
}
async function pay(who, emp, amount, extra = {}) {
    const res = await who.api.post("/salary", { employeeId: emp._id, month: month(), amount, ...extra });
    assert.ok(res.status === 201 || res.status === 200, res.body.message);
    return res.body.data;
}
const reverse = (who, rec, paymentIndex, reason = "Paid by mistake") =>
    who.api.post(`/salary/${id(rec)}/reverse`, { paymentIndex, reason });
const expected = async (ctx, branch, date) => {
    const res = await ctx.api.get(`/day-close/expected?branchId=${id(branch)}${date ? `&date=${date}` : ""}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body.data;
};
const oid = (x) => new mongoose.Types.ObjectId(id(x));
async function assertBooks(orgId) {
    const state = await ledgerState(orgId);
    assertEntriesBalanced(state.entries);
    assert.equal(state.debit, state.credit);
    assert.equal(state.total("ho_account"), 0);
    return state;
}
const keyOf = (rec, i) => `sal:${id(rec)}:${i}`;

describe("reverse a payout", () => {
    test("pay 40,000 refused, 20,000 partial, 10,000 paid, reverse the 20,000 -> partial again", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const refused = await ctx.api.post("/salary", { employeeId: emp._id, month: month(), amount: 40000 });
        assert.equal(refused.status, 400);
        const a = await pay(ctx, emp, 20000);
        assert.equal(a.status, "partial");
        const b = await pay(ctx, emp, 10000);
        assert.equal(b.status, "paid");

        const res = await reverse(ctx, b._id, 0, "Wrong amount");
        assert.equal(res.status, 200, res.body.message);
        const doc = res.body.data;
        assert.equal(doc.amount, 10000);
        assert.equal(doc.status, "partial");
        assert.equal(doc.payments.length, 3);
        assert.equal(doc.payments[0].reversalReason, "Wrong amount");
        assert.ok(doc.payments[0].reversedAt);
        assert.equal(doc.payments[0].amount, 20000, "the original payout is kept");
        assert.deepEqual(
            { amount: doc.payments[2].amount, kind: doc.payments[2].kind, reversesIndex: doc.payments[2].reversesIndex, note: doc.payments[2].note },
            { amount: -20000, kind: "reversal", reversesIndex: 0, note: "Wrong amount" },
        );
        assert.equal(res.body.reversal.index, 2);

        // The right amount can now be recorded: 20,000 back to paid, 1 more refused.
        const again = await pay(ctx, emp, 20000);
        assert.equal(again.status, "paid");
        assert.equal(again.amount, 30000);
        assert.equal((await ctx.api.post("/salary", { employeeId: emp._id, month: month(), amount: 1 })).status, 400);
    });

    test("full reversal leaves 0 and partial status; salary 0 stays paid", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 5000);
        const res = await reverse(ctx, a._id, 0);
        assert.equal(res.status, 200);
        assert.equal(res.body.data.amount, 0);
        assert.equal(res.body.data.status, "partial");
        const emp0 = await employee(ctx, 0);
        const z = await pay(ctx, emp0, 700);
        const r0 = await reverse(ctx, z._id, 0);
        assert.equal(r0.body.data.status, "paid");
    });

    test("a bonus can be reversed; total returns to the salary", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx, 1000);
        await pay(ctx, emp, 1000);
        const b = await pay(ctx, emp, 300, { isBonus: true, note: "Eid" });
        assert.equal(b.amount, 1300);
        const res = await reverse(ctx, b._id, 1);
        assert.equal(res.body.data.amount, 1000);
        assert.equal(res.body.data.status, "paid");
    });

    test("refused: reversing twice, reversing a reversal, a missing index, a legacy payout, no reason", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 100);
        assert.equal((await reverse(ctx, a._id, 0)).status, 200);

        const twice = await reverse(ctx, a._id, 0);
        assert.equal(twice.status, 409);
        assert.equal(twice.body.code, "BUSINESS_RULE");
        const ofReversal = await reverse(ctx, a._id, 1);
        assert.equal(ofReversal.status, 400);
        const missing = await reverse(ctx, a._id, 9);
        assert.equal(missing.status, 400);
        assert.ok(missing.body.errors.paymentIndex);

        for (const reason of [undefined, "", "  ", "ab"]) {
            const res = await ctx.api.post(`/salary/${id(a)}/reverse`, { paymentIndex: 0, ...(reason !== undefined ? { reason } : {}) });
            assert.equal(res.status, 400, `reason ${JSON.stringify(reason)}`);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.ok(res.body.errors.reason);
        }
        assert.equal((await ctx.api.post(`/salary/${id(a)}/reverse`, { reason: "valid reason" })).status, 400);
        assert.equal((await ctx.api.post(`/salary/${id(a)}/reverse`, { paymentIndex: -1, reason: "valid reason" })).status, 400);

        // Legacy record (no payments[]), then its legacy entry after a follow-up payment.
        const emp2 = await employee(ctx);
        const legacy = await SalaryPayment.create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: emp2._id, month: "2026-01",
            amount: 100, status: "partial", createdBy: ctx.admin._id,
        });
        const noArray = await reverse(ctx, legacy._id, 0);
        assert.equal(noArray.status, 400);
        const f = await ctx.api.post("/salary", { employeeId: emp2._id, month: "2026-01", amount: 50 });
        assert.equal(f.status, 200, f.body.message);
        const leg = await reverse(ctx, legacy._id, 0);
        assert.equal(leg.status, 400);
        assert.match(leg.body.message, /before payments were tracked/);
        assert.equal((await SalaryPayment.findById(legacy._id).lean()).amount, 150, "nothing changed");
    });

    test("concurrent reversals of one payout: exactly one wins", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 400);
        const rs = await Promise.all([1, 2, 3].map(() => reverse(ctx, a._id, 0)));
        const codes = rs.map((r) => r.status).sort();
        assert.equal(codes.filter((c) => c === 200).length, 1, JSON.stringify(rs.map((r) => r.body.message)));
        const doc = await SalaryPayment.findById(a._id).lean();
        assert.equal(doc.amount, 0);
        assert.equal(doc.payments.length, 2);
    });

    test("closed month refuses; other organization gets 404; bad id 404", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 100);
        await MonthClose.collection.insertOne({
            organizationId: ctx.org._id, year: 2026, month: 1, monthKey: month(), branchId: null,
            figures: {}, closedBy: ctx.admin._id, closedAt: new Date(),
        });
        const closed = await reverse(ctx, a._id, 0);
        assert.equal(closed.status, 409);
        assert.equal(closed.body.code, "MONTH_CLOSED");
        assert.equal((await SalaryPayment.findById(a._id).lean()).amount, 100);

        const other = await seedOrg();
        assert.equal((await reverse(other, a._id, 0)).status, 404);
        assert.equal((await reverse(ctx, "zzzz", 0)).status, 404);
        assert.equal((await reverse(ctx, "a".repeat(24), 0)).status, 404);
    });
});

describe("permissions and branch scope", () => {
    test("owner any branch; manager own branch only; cashier refused; no token refused", async () => {
        const ctx = await seedOrg();
        const b2 = await addBranch(ctx, "Second");
        const empMain = await employee(ctx, 30000, ctx.branch);
        const empOther = await employee(ctx, 30000, b2);
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);

        const own = await pay(ctx, empMain, 1000);
        const other = await pay(ctx, empOther, 1000);

        assert.equal((await reverse(cashier, own._id, 0)).status, 403);
        assert.equal((await reverse(mgr, other._id, 0)).status, 403, "another branch");
        assert.equal((await SalaryPayment.findById(other._id).lean()).amount, 1000);
        const ok = await reverse(mgr, own._id, 0);
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(String(ok.body.data.payments[1].createdBy), String(mgr.user._id));
        assert.equal((await reverse(ctx, other._id, 0)).status, 200, "owner reverses at any branch");

        const request = (await import("supertest")).default;
        const { default: app } = await import("../src/app.js");
        const anon = await request(app).post(`/api/v1/salary/${id(own)}/reverse`).send({ paymentIndex: 0, reason: "nope nope" });
        assert.equal(anon.status, 401);
    });
});

describe("day close and the drawer", () => {
    test("same-day payout then reversal nets to 0 in expected cash; counts are exact", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 700);
        assert.equal((await expected(ctx, ctx.branch)).breakdown.salaryPayments, 700);
        await reverse(ctx, a._id, 0);
        const d = await expected(ctx, ctx.branch);
        assert.equal(d.breakdown.salaryPayments, 0);
    });

    test("a reversal made on a LATER day adds the cash back that day, not the day of the payout", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 700);
        const yesterday = addDays(todayLocal(), -1);
        const earlier = new Date(localMidnight(todayLocal()).getTime() - 3600e3);
        await SalaryPayment.collection.updateOne({ _id: oid(a) }, { $set: { "payments.0.paidAt": earlier } });
        assert.equal((await expected(ctx, ctx.branch, yesterday)).breakdown.salaryPayments, 700);

        const res = await reverse(ctx, a._id, 0);
        assert.equal(res.status, 200);
        assert.equal((await expected(ctx, ctx.branch, yesterday)).breakdown.salaryPayments, 700, "yesterday is unchanged");
        assert.equal((await expected(ctx, ctx.branch)).breakdown.salaryPayments, -700, "today gets the cash back");
    });

    test("reversal after today's close: flagged, logged with +cash, Late changes", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 500);
        const close = await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: todayLocal(), countedCash: 0 });
        assert.equal(close.status, 201, close.body.message);
        await new Promise((r) => setTimeout(r, 5));

        const res = await reverse(ctx, a._id, 0);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.reversal.afterDayClose, true);
        assert.equal(res.body.data.payments[1].afterDayClose, true);
        const logs = await DayCloseChange.find({ organizationId: ctx.org._id }).lean();
        assert.equal(logs.length, 1);
        assert.deepEqual(
            { kind: logs[0].kind, action: logs[0].action, amount: logs[0].amount, cashEffect: logs[0].cashEffect, refId: id(logs[0].refId) },
            { kind: "salary", action: "create", amount: 500, cashEffect: 500, refId: id(a) },
        );
    });

    test("a reversal of a payout from another money account does not touch the drawer", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const bank = (await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" })).body.data;
        const a = await pay(ctx, emp, 800, { moneyAccountId: id(bank) });
        let d = await expected(ctx, ctx.branch);
        assert.equal(d.breakdown.salaryPayments, 0);
        assert.equal(d.breakdown.notInDrawer.salary, 800);
        const res = await reverse(ctx, a._id, 0);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(String(res.body.data.payments[1].moneyAccountId), id(bank));
        d = await expected(ctx, ctx.branch);
        assert.equal(d.breakdown.salaryPayments, 0);
        assert.equal(d.breakdown.notInDrawer.salary, 0);
    });
});

describe("general ledger", () => {
    async function liveOrg() {
        const ctx = await seedOrg();
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - 2.2 * DAY),
            openingLines: [
                { account: { drawerOf: ctx.branch._id }, branchId: ctx.branch._id, debit: 5000, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 5000 },
            ],
        });
        return ctx;
    }
    const linesOf = async (orgId, postingKey) => {
        const e = await JournalEntry.findOne({ organizationId: orgId, postingKey }).lean();
        if (!e) return null;
        const accounts = new Map((await mongoose.model("Account").find({ organizationId: orgId }).lean()).map((a) => [String(a._id), a.systemKey?.startsWith("drawer:") ? "cash_drawer" : (a.systemKey ?? "money")]));
        return e.lines.map((l) => ({ account: accounts.get(String(l.accountId)), debit: l.debit, credit: l.credit })).sort((x, y) => x.account.localeCompare(y.account));
    };

    test("reversal posts Dr cash / Cr salary expense under its own key; the original entry is untouched; books balance", async () => {
        const ctx = await liveOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 1200);
        const before = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: keyOf(a, 0) }).lean();
        assert.deepEqual(await linesOf(ctx.org._id, keyOf(a, 0)), [
            { account: "cash_drawer", debit: 0, credit: 1200 }, { account: "expense:salary", debit: 1200, credit: 0 },
        ].sort((x, y) => x.account.localeCompare(y.account)).map((l) => l));

        const res = await reverse(ctx, a._id, 0);
        assert.equal(res.status, 200, res.body.message);
        const rev = await linesOf(ctx.org._id, keyOf(a, 1));
        assert.ok(rev, "reversal entry exists");
        assert.deepEqual(rev.map((l) => [l.debit, l.credit]).sort(), [[0, 1200], [1200, 0]]);
        assert.equal(rev.find((l) => l.account === "expense:salary").credit, 1200);
        assert.equal(rev.find((l) => l.account !== "expense:salary").debit, 1200);

        const after = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: keyOf(a, 0) }).lean();
        assert.deepEqual(after, before, "the original ledger entry is immutable");

        const state = await assertBooks(ctx.org._id);
        assert.equal(state.net("expense:salary", ctx.branch._id), 0, "salary expense nets to 0");
        assert.equal(state.byAccount.get(`drawer:${id(ctx.branch)}`).get(id(ctx.branch)), 500000, "drawer is back to its opening");
    });

    test("a reversal from a bank account posts to that account", async () => {
        const ctx = await liveOrg();
        const emp = await employee(ctx);
        const bank = (await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" })).body.data;
        const a = await pay(ctx, emp, 900, { moneyAccountId: id(bank) });
        assert.equal((await reverse(ctx, a._id, 0)).status, 200);
        const e = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: keyOf(a, 1) }).lean();
        const bankLine = e.lines.find((l) => String(l.accountId) === id(bank));
        assert.equal(bankLine.debit, 900);
        await assertBooks(ctx.org._id);
    });

    test("a partial month: pay, bonus, reverse the bonus: Checks all green, repost finds nothing, a deleted reversal entry is re-posted", async () => {
        const ctx = await liveOrg();
        const emp = await employee(ctx, 1000);
        const a = await pay(ctx, emp, 1000);
        const b = await pay(ctx, emp, 250, { isBonus: true, note: "Eid" });
        assert.equal((await reverse(ctx, b._id, 1)).status, 200);
        await pay(ctx, await employee(ctx, 4000), 100);

        for (const section of ["books", "drawer", "period", "sources"]) {
            const out = await runChecksSection({ organizationId: ctx.org._id, section, query: {} });
            const bad = out.checks.filter((c) => c.status === "fail");
            assert.deepEqual(bad.map((c) => `${c.key}:${JSON.stringify(c.problems ?? c.message ?? "")}`), [], `${section} has no failing check`);
        }

        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.deepEqual(dry.missing, []);
        assert.deepEqual(dry.drift, []);
        assert.deepEqual(dry.ruleErrors, []);

        await JournalEntry.collection.deleteMany({ organizationId: ctx.org._id, postingKey: keyOf(a, 2) });
        const real = await repostMissing({ organizationId: ctx.org._id });
        assert.ok(real.posted >= 1);
        const state = await ledgerState(ctx.org._id);
        assert.equal(state.net("expense:salary", ctx.branch._id), 100000 + 10000, "1,000 + 100 net of the reversed bonus");
        assert.deepEqual((await repostMissing({ organizationId: ctx.org._id, dryRun: true })).missing, []);
    });

    test("the period bridge: salaryBasis only; unexplained stays 0 after a reversal", async () => {
        const ctx = await liveOrg();
        const emp = await employee(ctx, 1000);
        const a = await pay(ctx, emp, 600);
        await reverse(ctx, a._id, 0);
        await pay(ctx, emp, 300);
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "period", query: {} });
        const plOld = out.checks.find((c) => c.key === "plOld");
        const plRecon = out.checks.find((c) => c.key === "plRecon");
        assert.notEqual(plRecon?.status, "fail");
        if (plOld?.bridge) {
            const un = plOld.bridge.find((p) => p.code === "unexplained");
            assert.equal(un?.amount ?? 0, 0);
        }
    });

    test("ledger not started: the reversal works and posts nothing", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 100);
        assert.equal((await reverse(ctx, a._id, 0)).status, 200);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 0);
    });
});

describe("reports follow the net amount", () => {
    test("GET /salary shows the net total and the reversal entry", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const a = await pay(ctx, emp, 900);
        await reverse(ctx, a._id, 0);
        const list = await ctx.api.get(`/salary?month=${month()}`);
        assert.equal(list.status, 200);
        const row = list.body.data.find((r) => id(r) === id(a));
        assert.equal(row.amount, 0);
        assert.equal(row.payments.length, 2);
    });
});

describe("schema", () => {
    test("an entry amount of 0 is refused, a negative reversal entry and a parent total of 0 are allowed", async () => {
        const ctx = await seedOrg();
        const emp = await employee(ctx);
        const base = { organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: emp._id, month: "2026-02", status: "partial", createdBy: ctx.admin._id };
        await assert.rejects(SalaryPayment.create({ ...base, amount: 0, payments: [{ amount: 0, paidAt: new Date() }] }));
        const ok = await SalaryPayment.create({
            ...base, amount: 0,
            payments: [{ amount: 5, paidAt: new Date(), reversedAt: new Date() }, { amount: -5, paidAt: new Date(), kind: "reversal", reversesIndex: 0 }],
        });
        assert.equal(ok.amount, 0);
        await assert.rejects(SalaryPayment.create({ ...base, month: "2026-03", amount: -1, payments: [{ amount: 1, paidAt: new Date() }] }));
    });
});
