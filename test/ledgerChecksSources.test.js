// General ledger 3d: GET /ledger/checks, section `sources` (missingEntries,
// drift, orphanEntries, ruleErrors), the collectDrafts refactor of repost.js,
// and the safety rules.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { busyBusiness, id } from "./ledgerScenario.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { timeoutError } from "../src/services/ledger/consistency.js";
import { collectDrafts, repostMissing } from "../src/services/ledger/repost.js";
import { addDays, localDateString, localMidnight, todayLocal } from "../src/utils/period.js";
import Account from "../src/Schemas/account.js";
import Expense from "../src/Schemas/expense.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import LedgerEntry from "../src/Schemas/ledgerEntry.js";
import MoneyMovement from "../src/Schemas/moneyMovement.js";
import Organization from "../src/Schemas/organization.js";
import Sale from "../src/Schemas/sale.js";
import SaleReturn from "../src/Schemas/saleReturn.js";
import StockBatch from "../src/Schemas/stockBatch.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const DAY = 86400 * 1000;
const live = (opts = {}) => busyBusiness({ startedAgoMs: 2.2 * DAY, withClose: false, ...opts });
const SOURCES = ["missingEntries", "drift", "orphanEntries", "ruleErrors"];

const get = async (ctx, query = "", status = 200) => {
    const res = await ctx.api.get(`/ledger/checks?section=sources${query ? `&${query}` : ""}`);
    assert.equal(res.status, status, res.body?.message);
    return status === 200 ? res.body.data : res.body;
};
const byKey = (out) => Object.fromEntries(out.checks.map((c) => [c.key, c]));
const failing = (out) => out.checks.filter((c) => c.status === "fail").map((c) => c.key).sort();
const acct = (orgId, systemKey) => Account.findOne({ organizationId: orgId, systemKey }).lean();
const rawEntry = (orgId, postingKey, sourceId, sourceType, lines, date = new Date(), extra = {}) => JournalEntry.collection.insertOne({
    organizationId: orgId, date, monthKey: localDateString(date).slice(0, 7), sourceType, sourceId, postingKey,
    lines, createdAt: new Date(), ...extra,
});

describe("sources section on a clean business", () => {
    test("passes with the exact contract (a deleted expense with its reversal is not an orphan)", async () => {
        const { ctx } = await live({ withClose: true });
        const { ledger } = await Organization.findById(ctx.org._id).lean();
        // The scenario deleted an expense, so a reversal exists: the case that must NOT be an orphan.
        assert.ok(await JournalEntry.exists({ organizationId: ctx.org._id, reversalOf: { $exists: true } }));
        const out = await get(ctx);
        assert.equal(out.section, "sources");
        assert.equal(out.status, "ok", failing(out).join(","));
        assert.equal(out.ok, true);
        assert.deepEqual(out.checks.map((c) => c.key), SOURCES);
        // On the first days of a month the day after go-live is in the month before: not clamped
        assert.equal(out.window.clamped ?? false, addDays(ledger.startDate, 1) > `${todayLocal().slice(0, 7)}-01`);
        const k = byKey(out);
        for (const c of out.checks) {
            assert.equal(c.status, "ok");
            assert.equal(c.hint, "none");
            assert.deepEqual(c.problems, []);
            assert.deepEqual(c.items, []);
            assert.deepEqual(c.rows, []);
            assert.equal(c.books, null);
        }
        assert.equal(k.missingEntries.severity, "error");
        assert.equal(k.drift.severity, "warn");
        assert.equal(k.orphanEntries.severity, "error");
        assert.equal(k.ruleErrors.severity, "warn");
        assert.equal(k.missingEntries.missing, 0);
        assert.equal(k.drift.drift, 0);
        assert.equal(k.orphanEntries.orphans, 0);
        assert.ok(k.orphanEntries.checked > 10, "it looked at the entries of the window");
        assert.equal(k.ruleErrors.ruleErrors, 0);
    });

    test("collectDrafts: the script's _id scan and the Checks createdAt scan, the same drafts on a window", async () => {
        const { ctx } = await live();
        const org = await Organization.findById(ctx.org._id).lean();
        const ledger = { startedAt: org.ledger.startedAt, startDate: org.ledger.startDate };
        const since = localMidnight(addDays(ledger.startDate, 1));
        const byId = await collectDrafts({ organizationId: ctx.org._id, ledger, since, salesBy: "id" });
        const byDate = await collectDrafts({ organizationId: ctx.org._id, ledger, since, salesBy: "createdAt", maxTimeMS: 5000 });
        assert.deepEqual(byId.ruleErrors, []);
        assert.deepEqual(byDate.ruleErrors, []);
        // The one difference is documented: an offline sale made before the window and synced after it is a NEW record (_id) but an OLD sale (createdAt).
        assert.equal(byId.scanned.sale, 3);
        assert.equal(byDate.scanned.sale, 2);
        const keys = (r) => new Set(r.jobs.map((j) => j.draft.postingKey));
        for (const key of keys(byDate)) assert.ok(keys(byId).has(key), key);
        assert.equal(keys(byId).size - keys(byDate).size, 1);
        // A function maxTimeMS (the Checks deadline) is called with a query name.
        const seen = [];
        await collectDrafts({ organizationId: ctx.org._id, ledger, since, salesBy: "createdAt", maxTimeMS: (n) => { seen.push(n); return 5000; } });
        assert.ok(seen.includes("sales") && seen.includes("expenses") && seen.includes("salary"));
        // An upper bound narrows it.
        const none = await collectDrafts({ organizationId: ctx.org._id, ledger, since, until: since, salesBy: "createdAt" });
        assert.equal(none.jobs.length, 0);
    });
});

describe("sources section catches a deliberately broken ledger", () => {
    test("a deleted sale entry: missingEntries lists it; books fails; repostMissing fixes everything", async () => {
        const { ctx, credit, B1 } = await live();
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: `sale:${credit._id}` }).lean();
        await JournalEntry.collection.deleteOne({ _id: entry._id });

        const out = await get(ctx);
        assert.equal(out.status, "error");
        assert.equal(out.ok, false);
        assert.deepEqual(failing(out), ["missingEntries"]);
        const m = byKey(out).missingEntries;
        assert.equal(m.hint, "repost");
        assert.equal(m.missing, 1);
        assert.deepEqual(Object.keys(m.items[0]).sort(), ["date", "memo", "postingKey", "sourceId", "type"]);
        assert.equal(m.items[0].type, "sale");
        assert.equal(m.items[0].sourceId, id(credit));
        assert.equal(m.items[0].postingKey, `sale:${credit._id}`);
        assert.equal(m.items[0].memo, "Sale");
        assert.equal(new Date(m.items[0].date).getTime(), new Date(entry.date).getTime());
        assert.match(m.problems.join(" "), /1 source\(s\) have no entry in the books \(sale 1\)/);
        assert.equal(id(B1).length, 24);

        const books = (await ctx.api.get("/ledger/checks?section=books")).body.data;
        assert.ok(books.checks.filter((c) => c.status === "fail").some((c) => ["ar", "inventory"].includes(c.key)));

        // The report is what repost would do, and it writes nothing.
        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.deepEqual(dry.missing.map((x) => x.postingKey), [`sale:${credit._id}`]);
        const before = await JournalEntry.countDocuments({ organizationId: ctx.org._id });
        await get(ctx);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), before, "the check never writes");

        await repostMissing({ organizationId: ctx.org._id });
        const again = await get(ctx);
        assert.equal(again.status, "ok", failing(again).join(","));
        assert.equal(byKey(again).missingEntries.missing, 0);
        assert.equal((await ctx.api.get("/ledger/checks?section=books")).body.data.status, "ok");
    });

    test("deleted entries of every kind are listed by type; an expense is judged by its source", async () => {
        const { ctx, exp } = await live({ withClose: true });
        await JournalEntry.collection.deleteMany({ organizationId: ctx.org._id, sourceType: { $in: ["expense", "return", "transfer_send", "customer_payment"] } });
        const m = byKey(await get(ctx)).missingEntries;
        assert.equal(m.status, "fail");
        const types = new Set(m.items.map((i) => i.type));
        for (const t of ["expense", "return", "transfer_send", "customer_payment"]) assert.ok(types.has(t), t);
        assert.ok(m.items.some((i) => i.sourceId === id(exp) && i.postingKey === `exp:${exp._id}:1`));
        assert.match(m.problems[0], /expense \d/);
        await repostMissing({ organizationId: ctx.org._id });
        assert.equal((await get(ctx)).status, "ok");
    });

    test("an entry whose source document was removed: orphanEntries fails (and the Checks never write)", async () => {
        const { ctx } = await live();
        const ret = await SaleReturn.findOne({ organizationId: ctx.org._id }).lean();
        await SaleReturn.collection.deleteOne({ _id: ret._id });
        const out = await get(ctx);
        assert.deepEqual(failing(out), ["orphanEntries"]);
        const o = byKey(out).orphanEntries;
        assert.equal(o.hint, "support");
        assert.equal(o.orphans, 1);
        assert.deepEqual(Object.keys(o.items[0]).sort(), ["date", "memo", "postingKey", "sourceId", "type"]);
        assert.equal(o.items[0].type, "return");
        assert.equal(o.items[0].sourceId, id(ret));
        assert.equal(o.items[0].postingKey, `return:${ret._id}`);
        assert.equal(out.status, "error");
        assert.equal(byKey(out).missingEntries.status, "ok", "the entry is still there, so nothing is missing");
    });

    test("orphans by source kind: payment, stock lot, sale, count, expense; a reversal makes an expense NOT an orphan", async () => {
        const { ctx, B1, exp } = await live();
        const o = ctx.org._id;
        const sale = await Sale.findOne({ organizationId: o, paymentType: "cash" }).lean();
        const payment = await LedgerEntry.findOne({ organizationId: o, type: "payment", atSale: { $ne: true } }).lean();
        const stockIn = await JournalEntry.findOne({ organizationId: o, sourceType: "stock_in" }).lean();
        const batch = { _id: stockIn.sourceId };
        await Sale.collection.deleteOne({ _id: sale._id });
        await LedgerEntry.collection.deleteOne({ _id: payment._id });
        await StockBatch.collection.deleteOne({ _id: batch._id });

        // A deleted expense WITHOUT a reversal is an orphan; WITH one it is settled.
        const expEntry = await JournalEntry.findOne({ organizationId: o, postingKey: `exp:${exp._id}:2` }).lean();
        await Expense.collection.deleteOne({ _id: new mongoose.Types.ObjectId(exp._id) });
        let out = byKey(await get(ctx)).orphanEntries;
        assert.equal(out.status, "fail");
        const kinds = (r) => r.items.map((i) => `${i.type}`).sort();
        assert.deepEqual(kinds(out).filter((k) => k === "expense"), ["expense"], "the live expense entry (key :2) is an orphan");
        assert.ok(out.items.some((i) => i.postingKey === `exp:${exp._id}:2`));
        assert.ok(["sale", "customer_payment", "stock_in"].every((t) => kinds(out).includes(t)), kinds(out).join());

        await JournalEntry.collection.insertOne({
            organizationId: o, date: expEntry.date, monthKey: expEntry.monthKey, sourceType: "expense", sourceId: expEntry.sourceId,
            postingKey: `rev:${expEntry._id}`, reversalOf: expEntry._id, memo: "Expense deleted", createdAt: new Date(),
            lines: expEntry.lines.map((l) => ({ accountId: l.accountId, branchId: l.branchId ?? null, debit: l.credit, credit: l.debit })),
        });
        out = byKey(await get(ctx)).orphanEntries;
        assert.ok(!out.items.some((i) => i.type === "expense" && i.sourceId === id(exp)), "reversed: expected, not an orphan");
        assert.ok(out.items.some((i) => i.type === "sale"));
        assert.equal(B1.name, "Main Branch");
    });

    test("an adjustment, a stock count and a money move are looked up in their own collections", async () => {
        const { ctx, B1 } = await live();
        const o = ctx.org._id;
        const cash = await acct(o, `drawer:${id(B1)}`);
        const owner = await acct(o, "owner_capital");
        const lines = [{ accountId: cash._id, branchId: B1._id, debit: 1, credit: 0 }, { accountId: owner._id, branchId: B1._id, debit: 0, credit: 1 }];
        const ghost = () => new mongoose.Types.ObjectId();
        const [a, c, mm] = [ghost(), ghost(), ghost()];
        await rawEntry(o, `adj:${a}`, a, "adjustment", lines);
        await rawEntry(o, `count:${c}`, c, "adjustment", lines);
        await rawEntry(o, `mm:${mm}`, mm, "money_move", lines);
        const out = byKey(await get(ctx)).orphanEntries;
        assert.deepEqual(out.items.map((i) => i.postingKey).sort(), [`adj:${a}`, `count:${c}`, `mm:${mm}`].sort());
        assert.equal(out.orphans, 3, "a money_move entry without its MoneyMovement document is an orphan");
        // With its document it is settled.
        await MoneyMovement.collection.insertOne({
            _id: mm, organizationId: o, kind: "capital", amount: 1, day: localDateString(new Date()), date: new Date(),
            toAccountId: cash._id, toBranchId: B1._id, idempotencyKey: "k", fingerprint: "f", status: "active", createdBy: ctx.admin._id, createdAt: new Date(),
        });
        const after = byKey(await get(ctx)).orphanEntries;
        assert.deepEqual(after.items.map((i) => i.postingKey).sort(), [`adj:${a}`, `count:${c}`].sort());
    });

    test("more than 50 orphans: the total is exact, the list holds the first 50", async () => {
        const { ctx, B1 } = await live();
        const o = ctx.org._id;
        const cash = await acct(o, `drawer:${id(B1)}`);
        const owner = await acct(o, "owner_capital");
        const lines = [{ accountId: cash._id, branchId: B1._id, debit: 1, credit: 0 }, { accountId: owner._id, branchId: B1._id, debit: 0, credit: 1 }];
        await JournalEntry.collection.insertMany(Array.from({ length: 60 }, (_, i) => {
            const sid = new mongoose.Types.ObjectId();
            return { organizationId: o, date: new Date(Date.now() - i * 1000), monthKey: localDateString(new Date()).slice(0, 7), sourceType: "sale", sourceId: sid, postingKey: `sale:${sid}`, lines, createdAt: new Date() };
        }));
        const out = byKey(await get(ctx)).orphanEntries;
        assert.equal(out.orphans, 60);
        assert.equal(out.items.length, 50);
        assert.match(out.problems[0], /60 entries have no document/);
        assert.equal(out.capped, undefined);
    });

    test("a source the rules cannot post: ruleErrors lists it (a warning, hint support)", async () => {
        const { ctx } = await live();
        const payment = await LedgerEntry.findOne({ organizationId: ctx.org._id, type: "payment", atSale: { $ne: true } }).lean();
        await LedgerEntry.collection.updateOne({ _id: payment._id }, { $set: { customerId: new mongoose.Types.ObjectId() } });
        const out = await get(ctx);
        const r = byKey(out).ruleErrors;
        assert.equal(r.status, "fail");
        assert.equal(r.severity, "warn");
        assert.equal(r.hint, "support");
        assert.equal(r.ruleErrors, 1);
        assert.deepEqual(Object.keys(r.items[0]).sort(), ["message", "sourceId", "type"]);
        assert.equal(r.items[0].type, "customer_payment");
        assert.equal(r.items[0].sourceId, id(payment));
        assert.equal(out.status, "warn", "a warning does not fail the books");
        assert.equal(out.ok, true);
        assert.equal(byKey(out).missingEntries.status, "ok", "an entry exists, so it is not missing");
    });

    test("an entry whose net differs from its document: drift (a warning, hint support)", async () => {
        const { ctx, credit } = await live();
        // The stock line of a sale entry is changed: the sale document is not.
        const inventory = await acct(ctx.org._id, "inventory");
        await JournalEntry.collection.updateOne(
            { organizationId: ctx.org._id, postingKey: `sale:${credit._id}`, "lines.accountId": inventory._id },
            { $inc: { "lines.$.credit": 3 } },
        );
        const out = await get(ctx);
        assert.deepEqual(failing(out), ["drift"]);
        const d = byKey(out).drift;
        assert.equal(d.severity, "warn");
        assert.equal(d.hint, "support");
        assert.equal(d.drift, 1);
        assert.deepEqual(Object.keys(d.items[0]).sort(), ["books", "document", "postingKey", "sourceId", "type"]);
        assert.equal(d.items[0].postingKey, `sale:${credit._id}`);
        assert.equal(d.items[0].books.length, d.items[0].document.length);
        assert.notDeepEqual(d.items[0].books, d.items[0].document);
        assert.equal(out.status, "warn");
        assert.equal(out.ok, true);
        assert.equal(byKey(out).missingEntries.status, "ok");
        // Repost reports the same drift and does not touch it.
        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(dry.drift.length, 1);
    });

    test("an edited expense (several entries for one source) is NOT drift", async () => {
        const { ctx } = await live();
        const out = await get(ctx);
        assert.equal(byKey(out).drift.drift, 0, "exp:<id>:1, its reversal and exp:<id>:2 net to the document");
    });
});

describe("the window of the sources section", () => {
    test("sources before the window are not looked at; the go-live day and wholly-before periods are skipped", async () => {
        const { ctx, credit } = await live();
        await JournalEntry.collection.deleteOne({ organizationId: ctx.org._id, postingKey: `sale:${credit._id}` });
        const org = await Organization.findById(ctx.org._id).lean();
        const goLive = org.ledger.startDate;
        const today = todayLocal();
        // Today is in the window: missing. A window that ends yesterday does not contain the sale.
        assert.equal(byKey(await get(ctx, `period=day&date=${today}`)).missingEntries.missing, 1);
        const before = await get(ctx, `period=custom&startDate=${addDays(goLive, 1)}&endDate=${addDays(today, -1)}`);
        assert.equal(byKey(before).missingEntries.missing, 0);

        for (const q of [`period=day&date=${goLive}`, `period=custom&startDate=${addDays(goLive, -5)}&endDate=${addDays(goLive, -1)}`]) {
            const out = await get(ctx, q);
            assert.equal(out.status, "skipped");
            assert.equal(out.reason, "too_early");
            assert.deepEqual(out.checks.map((c) => [c.key, c.status, c.reason]), SOURCES.map((k) => [k, "skipped", "too_early"]));
        }
    });

    test("the size guard narrows the sources window too", async () => {
        const { ctx } = await live();
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "sources", query: {}, salesLimit: 0 });
        const today = todayLocal();
        assert.equal(out.window.narrowed, true);
        assert.deepEqual([out.window.from, out.window.to], [today, today]);
        assert.equal(out.checks.length, 4);
    });
});

describe("too slow and safety", () => {
    test("a slow query makes only its checks too_slow; the others still return", async () => {
        const { ctx } = await live();
        const run = (name) => runChecksSection({
            organizationId: ctx.org._id, section: "sources", query: {},
            beforeQuery: (n) => { if (n === name) throw timeoutError(); },
        });
        const draftsSlow = byKey(await run("sources.sales"));
        for (const k of ["missingEntries", "drift", "ruleErrors"]) {
            assert.equal(draftsSlow[k].status, "too_slow", k);
            assert.equal(draftsSlow[k].ok, false);
            assert.equal(draftsSlow[k].hint, "support");
        }
        assert.equal(draftsSlow.orphanEntries.status, "ok");

        const orphansSlow = await run("orphans.entries");
        assert.equal(byKey(orphansSlow).orphanEntries.status, "too_slow");
        assert.equal(byKey(orphansSlow).missingEntries.status, "ok");
        assert.equal(orphansSlow.status, "warn");
        assert.equal(orphansSlow.ok, false);

        const keysSlow = byKey(await run("sources.keys"));
        assert.equal(keysSlow.missingEntries.status, "too_slow");
        assert.equal(keysSlow.orphanEntries.status, "ok");
    });

    test("bad period input is a 400, owner only, org isolation and read only", async () => {
        const a = await live();
        const b = await live();
        assert.equal((await a.ctx.api.get("/ledger/checks?section=sources&period=zzz")).status, 400);
        assert.equal((await a.ctx.api.get("/ledger/checks?section=sources&period=day&date=2026-02-31")).status, 400);
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(a.ctx, role, a.B1._id);
            assert.equal((await staff.api.get("/ledger/checks?section=sources")).status, 403, role);
        }
        assert.equal((await request(app).get("/api/v1/ledger/checks?section=sources")).status, 401);
        assert.deepEqual(await get(await seedOrg()), { started: false });

        // Break A only: B stays clean and sees none of A's ids.
        await SaleReturn.collection.deleteMany({ organizationId: a.ctx.org._id });
        const count = async () => ({
            entries: await JournalEntry.countDocuments({}), accounts: await Account.countDocuments({}),
            lots: await StockBatch.countDocuments({}), sales: await Sale.countDocuments({}), expenses: await Expense.countDocuments({}),
        });
        const before = await count();
        const outA = await get(a.ctx);
        const outB = await get(b.ctx);
        assert.equal(outA.status, "error");
        assert.equal(outB.status, "ok");
        assert.ok(!JSON.stringify(outB).includes(id(a.ctx.org)));
        assert.ok(!JSON.stringify(outA).includes(id(b.ctx.org)));
        assert.deepEqual(await count(), before, "nothing was written");
    });
});
