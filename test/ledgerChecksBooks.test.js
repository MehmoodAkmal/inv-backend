// General ledger 3c: GET /ledger/checks, sections `books` and `drawer`
// (services/ledger/checks.js). Owner only, read only.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { busyBusiness, id } from "./ledgerScenario.js";
import { assertLedgerInvariants } from "./ledgerInvariant.js";
import { runChecksSection } from "../src/services/ledger/checks.js";
import { checkLedger, CHECK_KEYS, timeoutError } from "../src/services/ledger/consistency.js";
import Account from "../src/Schemas/account.js";
import Customer from "../src/Schemas/customer.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Organization from "../src/Schemas/organization.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import StockTransfer from "../src/Schemas/stockTransfer.js";
import Supplier from "../src/Schemas/supplier.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const BOOKS = ["balanced", "hoAccount", "partitions", "sheet", "branchSum", "ar", "ap", "inventory", "transit"];
const section = async (ctx, name = "books", status = 200) => {
    const res = await ctx.api.get(`/ledger/checks${name === null ? "" : `?section=${name}`}`);
    assert.equal(res.status, status, res.body?.message);
    return status === 200 ? res.body.data : res.body;
};
const byKey = (out) => Object.fromEntries(out.checks.map((c) => [c.key, c]));
const acct = (orgId, systemKey) => Account.findOne({ organizationId: orgId, systemKey }).lean();
const rawEntry = async (orgId, postingKey, lines, date = new Date()) => {
    const res = await JournalEntry.collection.insertOne({
        organizationId: orgId, date, monthKey: date.toISOString().slice(0, 7), sourceType: "opening", sourceId: new mongoose.Types.ObjectId(),
        postingKey, lines, createdAt: new Date(),
    });
    return res.insertedId;
};
const failing = (out) => out.checks.filter((c) => c.status === "fail").map((c) => c.key).sort();

describe("books section on a clean business", () => {
    test("a busy, correct business passes the books section with the exact contract", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });
        const out = await section(ctx, "books");
        assert.equal(out.started, true);
        assert.equal(out.section, "books");
        assert.equal(out.status, "ok");
        assert.equal(out.ok, true);
        assert.equal(out.window, null);
        assert.ok(Number.isFinite(out.durationMs) && !Number.isNaN(Date.parse(out.ranAt)));
        assert.deepEqual(out.checks.map((c) => c.key), BOOKS);
        for (const c of out.checks) {
            assert.equal(c.status, "ok", `${c.key}: ${c.problems.join("; ")}`);
            assert.equal(c.ok, true);
            assert.equal(c.hint, "none");
            assert.deepEqual(c.problems, []);
            assert.equal(c.severity, "error");
            assert.deepEqual(Object.keys(c).sort(), ["books", "difference", "documents", "hint", "key", "label", "ok", "problems", "rows", "severity", "status", "tolerance"].concat(
                c.key === "balanced" ? ["credit", "debit"] : c.key === "hoAccount" ? ["balance"] : c.key === "inventory" ? ["branches"] : [],
            ).sort(), c.key);
            assert.equal(c.difference, 0);
            assert.ok(c.tolerance && c.tolerance.unit === "rupees");
            for (const r of c.rows) assert.deepEqual(Object.keys(r).sort(), ["books", "branchId", "branchName", "difference", "documents"]);
        }
        const k = byKey(out);
        assert.equal(k.inventory.tolerance.amount, 1);
        assert.equal(k.ar.tolerance.amount, 0);
        assert.ok(k.inventory.rows.length >= 2 && k.ar.rows.length >= 1);
        assert.ok(k.inventory.rows.every((r) => r.branchId && r.branchName));
        assert.equal(k.balanced.books, k.balanced.documents);
        assert.ok(k.sheet.rows.length >= 3, "Head office and the two branches");
        assert.equal(k.sheet.rows[0].branchId, null);
    });

    test("the default section is books; the drawer section at worst warns", async () => {
        const { ctx, B1 } = await busyBusiness();
        const def = await section(ctx, null);
        assert.equal(def.section, "books");
        const clean = await section(ctx, "drawer");
        assert.equal(clean.section, "drawer");
        assert.deepEqual(clean.checks.map((c) => c.key), ["drawer"]);
        assert.equal(clean.status, "ok");
        assert.equal(clean.checks[0].severity, "warn");

        // A late entry (before the close) makes the drawer differ: a warning with the hint "wait".
        const drawer = await acct(ctx.org._id, `drawer:${id(B1)}`);
        const owner = await acct(ctx.org._id, "owner_capital");
        await rawEntry(ctx.org._id, "late:1", [
            { accountId: drawer._id, branchId: B1._id, debit: 33, credit: 0 },
            { accountId: owner._id, branchId: B1._id, debit: 0, credit: 33 },
        ], new Date(Date.now() - 60 * 1000));
        const warn = await section(ctx, "drawer");
        assert.equal(warn.status, "warn");
        assert.equal(warn.ok, true, "a warning does not fail the books");
        const d = warn.checks[0];
        assert.equal(d.status, "fail");
        assert.equal(d.hint, "wait");
        assert.equal(d.rows.length, 1);
        assert.deepEqual([d.rows[0].books, d.rows[0].documents, d.rows[0].difference], [1533, 1500, 33]);
        assert.equal(d.rows[0].branchName, B1.name);
        assert.match(d.problems[0], /books Rs 1533, left in the drawer Rs 1500/);
        // The books section does not include the drawer.
        assert.equal((await section(ctx, "books")).status, "ok");
    });

    test("period and sources are real sections now (step 3d, see ledgerChecksPeriod and ledgerChecksSources)", async () => {
        const { ctx } = await busyBusiness({ withClose: false }); // went live 3 hours ago
        for (const name of ["period", "sources"]) {
            const out = await section(ctx, name);
            assert.equal(out.section, name);
            assert.notEqual(out.reason, "not_available_yet");
            assert.ok(out.checks.length >= 3);
            assert.ok(out.window && out.window.from);
        }
    });
});

describe("books section catches a deliberately broken ledger", () => {
    test("an unbalanced entry: balanced fails and names the entry", async () => {
        const { ctx, B1, B2 } = await busyBusiness({ withClose: false });
        const ar = await acct(ctx.org._id, "ar");
        const sales = await acct(ctx.org._id, "sales");
        const entryId = await rawEntry(ctx.org._id, "bad:partition", [
            { accountId: ar._id, branchId: B1._id, debit: 10, credit: 0 },
            { accountId: sales._id, branchId: B2._id, debit: 0, credit: 10 },
        ]);
        const out = await section(ctx);
        assert.equal(out.status, "error");
        assert.equal(out.ok, false);
        const b = byKey(out).balanced;
        assert.equal(b.status, "fail");
        assert.equal(b.hint, "support");
        assert.match(b.problems.join(" "), new RegExp(`entry ${entryId}`));
        assert.ok(b.rows.some((r) => r.difference === 10) && b.rows.some((r) => r.difference === -10));
        assert.equal(byKey(out).hoAccount.status, "ok");
        assert.ok(failing(out).includes("balanced"));
    });

    test("a total debit/credit difference: balanced fails (one-sided line)", async () => {
        const { ctx, B1 } = await busyBusiness({ withClose: false });
        const sales = await acct(ctx.org._id, "sales");
        await rawEntry(ctx.org._id, "bad:total", [{ accountId: sales._id, branchId: B1._id, debit: 7, credit: 0 }]);
        const b = byKey(await section(ctx)).balanced;
        assert.equal(b.status, "fail");
        assert.match(b.problems.join(" "), /total debits/);
        assert.equal(b.difference, 7);
    });

    test("a line with an unknown branchId: partitions fails (the 3a known gap), and the branches no longer add up", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const inventory = await acct(ctx.org._id, "inventory");
        const owner = await acct(ctx.org._id, "owner_capital");
        const ghost = new mongoose.Types.ObjectId();
        await rawEntry(ctx.org._id, "ghost:1", [
            { accountId: inventory._id, branchId: ghost, debit: 40, credit: 0 },
            { accountId: owner._id, branchId: ghost, debit: 0, credit: 40 },
        ]);
        const out = await section(ctx);
        const k = byKey(out);
        assert.equal(k.partitions.status, "fail");
        assert.match(k.partitions.problems.join(" "), new RegExp(`branch ${ghost}`));
        assert.equal(k.partitions.rows[0].branchId, String(ghost));
        assert.equal(k.partitions.books, 40);
        assert.equal(k.balanced.status, "ok", "the entry balances inside its own (unknown) partition");
        assert.equal(k.sheet.status, "ok", "the All sheet balances");
        assert.equal(k.branchSum.status, "fail", "the listed partitions no longer add up to All");
        assert.equal(out.status, "error");
    });

    test("a line with an unknown accountId: partitions fails", async () => {
        const { ctx, B1 } = await busyBusiness({ withClose: false });
        const owner = await acct(ctx.org._id, "owner_capital");
        const stray = new mongoose.Types.ObjectId();
        await rawEntry(ctx.org._id, "stray:1", [
            { accountId: stray, branchId: B1._id, debit: 5, credit: 0 },
            { accountId: owner._id, branchId: B1._id, debit: 0, credit: 5 },
        ]);
        const p = byKey(await section(ctx)).partitions;
        assert.equal(p.status, "fail");
        assert.match(p.problems.join(" "), new RegExp(`account ${stray}`));
    });

    test("a changed Customer.currentBalance: ar fails with the branch row", async () => {
        const { ctx, B2, cust } = await busyBusiness({ withClose: false });
        await Customer.collection.updateOne({ _id: new mongoose.Types.ObjectId(cust._id) }, { $inc: { currentBalance: 40 } });
        const out = await section(ctx);
        const ar = byKey(out).ar;
        assert.equal(ar.status, "fail");
        assert.equal(ar.hint, "support");
        const row = ar.rows.find((r) => r.branchId === id(B2));
        assert.ok(row, "the customer's branch");
        assert.equal(row.branchName, B2.name);
        assert.equal(row.difference, -40, "the books are 40 below the customers");
        assert.equal(ar.difference, -40);
        assert.equal(out.status, "error");
        assert.deepEqual(failing(out), ["ar"]);
    });

    test("a changed supplier balance: ap fails", async () => {
        const { ctx, supplier } = await busyBusiness({ withClose: false });
        await Supplier.collection.updateOne({ _id: new mongoose.Types.ObjectId(supplier._id) }, { $inc: { currentBalance: 60 } });
        const ap = byKey(await section(ctx)).ap;
        assert.equal(ap.status, "fail");
        assert.equal(ap.difference, -60);
        assert.match(ap.problems[0], /Supplier dues: books Rs .*suppliers Rs/);
    });

    test("a stock lot changed: inventory fails", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        await StockBatch.collection.updateOne({ organizationId: ctx.org._id, remainingQuantity: { $gt: 0 } }, { $inc: { remainingQuantity: 10 } });
        const inv = byKey(await section(ctx)).inventory;
        assert.equal(inv.status, "fail");
        assert.ok(inv.rows.some((r) => r.difference !== 0));
        assert.match(inv.problems.join(" "), /Stock of/);
    });

    test("the inventory tolerance edge: Rs 1.00 per branch passes, Rs 1.01 fails", async () => {
        const drift = async (amount) => {
            const { ctx, B1 } = await busyBusiness({ withClose: false });
            const inventory = await acct(ctx.org._id, "inventory");
            const owner = await acct(ctx.org._id, "owner_capital");
            await rawEntry(ctx.org._id, "drift:1", [
                { accountId: inventory._id, branchId: B1._id, debit: amount, credit: 0 },
                { accountId: owner._id, branchId: B1._id, debit: 0, credit: amount },
            ]);
            return byKey(await section(ctx)).inventory;
        };
        const edge = await drift(1);
        assert.equal(edge.status, "ok", edge.problems.join("; "));
        assert.deepEqual(edge.tolerance, { amount: 1, unit: "rupees" });
        assert.ok(edge.rows.some((r) => r.difference === 1), "the row still shows the Rs 1");
        const over = await drift(1.01);
        assert.equal(over.status, "fail");
        assert.ok(over.rows.some((r) => r.difference === 1.01));
    });

    test("a transfer left in the wrong state: transit fails", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        await StockTransfer.collection.updateOne({ organizationId: ctx.org._id, status: "sent" }, { $set: { status: "received" } });
        const t = byKey(await section(ctx)).transit;
        assert.equal(t.status, "fail");
        assert.equal(t.documents, 0);
        assert.ok(t.books > 0);
        assert.ok(t.rows.some((r) => r.difference > 0));
        assert.match(t.problems[0], /Stock in transit: books/);
    });

    test("a broken balance sheet: sheet fails for All and the branch (the partition sum still holds)", async () => {
        const { ctx, B1 } = await busyBusiness({ withClose: false });
        const inventory = await acct(ctx.org._id, "inventory");
        await rawEntry(ctx.org._id, "bs:1", [{ accountId: inventory._id, branchId: B1._id, debit: 25, credit: 0 }]);
        const out = await section(ctx);
        const s = byKey(out).sheet;
        assert.equal(s.status, "fail");
        assert.equal(s.difference, 25);
        assert.match(s.problems.join(" "), /Balance sheet \(All\)/);
        assert.match(s.problems.join(" "), /Balance sheet of Main Branch/);
        const row = s.rows.find((r) => r.branchId === id(B1));
        assert.equal(row.difference, 25);
        assert.equal(byKey(out).branchSum.status, "ok");
        assert.equal(byKey(out).balanced.status, "fail");
    });

    test("branchSum fails when the partitions do not add up to All", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const inventory = await acct(ctx.org._id, "inventory");
        const ghost = new mongoose.Types.ObjectId();
        const sales = await acct(ctx.org._id, "sales");
        await rawEntry(ctx.org._id, "bsum:1", [
            { accountId: inventory._id, branchId: ghost, debit: 90, credit: 0 },
            { accountId: sales._id, branchId: ghost, debit: 0, credit: 90 },
        ]);
        const b = byKey(await section(ctx)).branchSum;
        assert.equal(b.status, "fail");
        assert.match(b.problems.join(" "), /net assets|equity|profit/);
        assert.ok(b.rows.some((r) => r.documents !== r.books));
    });
});

describe("too slow, deadline, states and safety", () => {
    test("a query that times out makes only that check too_slow; the others still return", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await runChecksSection({
            organizationId: ctx.org._id, section: "books",
            beforeQuery: (name) => { if (name === "customers") throw timeoutError(); },
        });
        const k = byKey(out);
        assert.equal(k.ar.status, "too_slow");
        assert.equal(k.ar.ok, false);
        assert.equal(k.ar.books, null);
        assert.deepEqual(k.ar.rows, []);
        assert.equal(k.ar.hint, "support");
        for (const key of BOOKS.filter((x) => x !== "ar")) assert.equal(k[key].status, "ok", key);
        assert.equal(out.status, "warn", "not a failure of the books, not a pass either");
        assert.equal(out.ok, false);
    });

    test("a slow balance sheet makes sheet and branchSum too_slow, not a 503", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await runChecksSection({
            organizationId: ctx.org._id, section: "books",
            beforeQuery: (name) => { if (name === "sheet") throw timeoutError(); },
        });
        const k = byKey(out);
        assert.equal(k.sheet.status, "too_slow");
        assert.equal(k.branchSum.status, "too_slow");
        assert.equal(k.balanced.status, "ok");
        assert.equal(k.ar.status, "ok");
    });

    test("when the shared account nets time out, the checks that need them are too_slow, ap still runs on its own", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await runChecksSection({
            organizationId: ctx.org._id, section: "books",
            beforeQuery: (name) => { if (name === "nets") throw timeoutError(); },
        });
        const k = byKey(out);
        for (const key of ["balanced", "hoAccount", "partitions", "ar", "ap", "inventory", "transit"]) assert.equal(k[key].status, "too_slow", key);
        assert.equal(k.sheet.status, "ok", "the balance sheet has its own query");
        assert.equal(out.checks.length, BOOKS.length);
    });

    test("the section deadline: once it has passed every remaining check is too_slow", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books", deadlineMs: 1 });
        assert.equal(out.checks.length, BOOKS.length);
        assert.ok(out.checks.every((c) => c.status === "too_slow"));
        assert.equal(out.status, "warn");
    });

    test("a query budget too small to start any query makes every check too_slow", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await runChecksSection({ organizationId: ctx.org._id, section: "books", queryMs: 1 });
        assert.equal(out.checks.length, BOOKS.length);
        assert.ok(out.checks.every((c) => c.status === "too_slow"));
    });

    test("started:false, openingPending and the bad section", async () => {
        const fresh = await seedOrg();
        assert.deepEqual(await section(fresh, "books"), { started: false });
        assert.deepEqual(await section(fresh, "period"), { started: false });

        const { ctx } = await busyBusiness({ withClose: false });
        await Organization.collection.updateOne({ _id: ctx.org._id }, { $set: { "ledger.openingPending": true } });
        assert.deepEqual(await section(ctx, "books"), { started: false, openingPending: true });
        await Organization.collection.updateOne({ _id: ctx.org._id }, { $unset: { "ledger.openingPending": "" } });

        for (const bad of ["nope", "", "BOOKS"]) {
            const res = await ctx.api.get(`/ledger/checks?section=${bad}`);
            assert.equal(res.status, 400, bad);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.equal(res.body.errors.section.length > 0, true);
        }
        assert.equal((await ctx.api.get("/ledger/checks?section=books&section=drawer")).status, 400);
        // A bad section is refused even before the ledger has started.
        assert.equal((await fresh.api.get("/ledger/checks?section=zzz")).status, 400);
    });

    test("owner only: a manager and a cashier get 403, no token gets 401", async () => {
        const { ctx, B1 } = await busyBusiness({ withClose: false });
        for (const role of ["manager", "cashier"]) {
            const staff = await staffUser(ctx, role, B1._id);
            assert.equal((await staff.api.get("/ledger/checks")).status, 403, role);
        }
        assert.equal((await request(app).get("/api/v1/ledger/checks")).status, 401);
    });

    test("read only, and another organization's data is never seen", async () => {
        const a = await busyBusiness({ withClose: false });
        const b = await busyBusiness({ withClose: false });
        // Break A only.
        await Customer.collection.updateOne({ _id: new mongoose.Types.ObjectId(a.cust._id) }, { $inc: { currentBalance: 11 } });

        const before = { entries: await JournalEntry.countDocuments({}), lots: await StockBatch.countDocuments({}), accounts: await Account.countDocuments({}) };
        const outA = await section(a.ctx);
        const outB = await section(b.ctx);
        await section(a.ctx, "drawer");
        assert.equal(outA.status, "error");
        assert.equal(outB.status, "ok", "the other business is clean");
        assert.deepEqual(failing(outB), []);
        assert.deepEqual(
            { entries: await JournalEntry.countDocuments({}), lots: await StockBatch.countDocuments({}), accounts: await Account.countDocuments({}) },
            before, "nothing was written",
        );
        // The plain-text raw problems of A never mention B's ids.
        assert.ok(!JSON.stringify(outA).includes(id(b.ctx.org)));
    });
});

describe("checkLedger keeps its shape", () => {
    test("the same 7 checks, with the original keys and the new fields added", async () => {
        const { ctx } = await busyBusiness();
        const out = await checkLedger({ organizationId: ctx.org._id });
        assert.deepEqual(Object.keys(out).sort(), ["checks", "ok", "started", "startedAt"]);
        assert.deepEqual(out.checks.map((c) => c.key), CHECK_KEYS);
        for (const c of out.checks) {
            for (const f of ["key", "label", "severity", "ok", "problems"]) assert.ok(f in c, `${c.key}.${f}`);
            for (const f of ["rows", "hint", "status", "books", "documents", "difference", "tolerance"]) assert.ok(f in c, `${c.key}.${f}`);
        }
        assert.ok(!out.checks.some((c) => ["partitions", "sheet", "branchSum"].includes(c.key)), "no slow check in checkLedger");
        const fresh = await seedOrg();
        assert.deepEqual(await checkLedger({ organizationId: fresh.org._id }), { ok: true, started: false, checks: [] });
    });

    test("a timed-out check inside checkLedger comes back too_slow instead of throwing", async () => {
        const { ctx } = await busyBusiness({ withClose: false });
        const out = await checkLedger({
            organizationId: ctx.org._id, only: ["ar", "ap"],
            beforeQuery: (name) => { if (name === "customers") throw timeoutError(); },
        });
        assert.deepEqual(out.checks.map((c) => c.status), ["too_slow", "ok"]);
        assert.equal(out.ok, false);
    });
});
