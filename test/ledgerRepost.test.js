// General ledger 2c: npm run ledger:repost-missing. Delete entries, repost,
// get the same lines; the dry run lists them; drift is only reported.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem } from "./helpers.js";
import { busyBusiness, id, must } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { repostMissing, insertEntries } from "../src/services/ledger/repost.js";
import { buildEntry } from "../src/services/ledger/postingService.js";
import { checkLedger } from "../src/services/ledger/consistency.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Expense from "../src/Schemas/expense.js";
import Sale from "../src/Schemas/sale.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const norm = (e) => e.lines
    .map((l) => `${l.accountId}|${l.branchId ?? "head"}|${Math.round(l.debit * 100)}|${Math.round(l.credit * 100)}`).sort();
/** { postingKey -> normalized lines } of every entry except the opening. */
async function snapshot(orgId) {
    const rows = await JournalEntry.find({ organizationId: orgId, postingKey: { $ne: "opening" } }).lean();
    return new Map(rows.map((r) => [r.postingKey, norm(r)]));
}
/** Net per account|branch of the whole journal (expense history differs, the net must not). */
async function net(orgId) {
    const m = new Map();
    for (const e of await JournalEntry.find({ organizationId: orgId }).lean()) {
        for (const l of e.lines) {
            const k = `${l.accountId}|${l.branchId ?? "head"}`;
            m.set(k, (m.get(k) ?? 0) + Math.round(l.debit * 100) - Math.round(l.credit * 100));
        }
    }
    for (const [k, v] of m) if (v === 0) m.delete(k);
    return m;
}
const wipe = (orgId, filter = {}) => JournalEntry.collection.deleteMany({ organizationId: orgId, postingKey: { $ne: "opening" }, ...filter });

describe("ledger:repost-missing", () => {
    test("delete every entry, repost: the same lines (the day close too); a second run finds nothing", async () => {
        const biz = await busyBusiness();
        const { ctx } = biz;
        const before = await snapshot(ctx.org._id);
        const netBefore = await net(ctx.org._id);
        assert.ok(before.size > 15, `a busy day: ${before.size} entries`);
        assert.ok([...before.keys()].some((k) => k.startsWith("dclose:")));
        assert.ok([...before.keys()].some((k) => k.startsWith("rev:")), "the expense edit and delete made reversals");

        await wipe(ctx.org._id);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 1);

        // The dry run lists everything and writes nothing.
        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(dry.posted, 0);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 1, "a dry run writes nothing");
        assert.ok(dry.missing.length > 15);
        assert.deepEqual(dry.ruleErrors, []);
        for (const type of ["sale", "return", "customer_payment", "supplier_payment", "stock_in", "adjustment",
            "transfer_send", "transfer_receive", "transfer_cancel", "expense", "salary", "customer_opening", "supplier_opening"]) {
            assert.ok(dry.missingByType[type] > 0, `${type} is listed`);
        }
        assert.equal(dry.dayCloses.missing.length, 1);

        const real = await repostMissing({ organizationId: ctx.org._id });
        assert.equal(real.posted, real.missing.length);
        assert.deepEqual(real.drift, []);
        assert.equal(real.dayCloses.posted, 1);

        const after = await snapshot(ctx.org._id);
        // Everything but the expense history comes back key for key with the same lines.
        for (const [k, lines] of before) {
            if (k.startsWith("exp:") || k.startsWith("rev:")) continue;
            assert.deepEqual(after.get(k), lines, `${k} has the same lines`);
        }
        assert.ok(!after.has("rev:" + "x"));
        // An expense that was edited and one that was deleted: the NET is the same
        // (the edit is not replayed, the current state is posted once; the deleted one has no entry).
        assert.deepEqual([...await net(ctx.org._id)].sort(), [...netBefore].sort());

        const again = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(again.missing.length, 0, "nothing is missing any more");
        assert.equal(again.dayCloses.missing.length, 0);
        assert.equal((await checkLedger({ organizationId: ctx.org._id })).ok, true);
    });

    test("only what is missing is posted (two entries deleted -> exactly those two), including an offline sale made before go-live", async () => {
        const biz = await busyBusiness({ withClose: false });
        const { ctx, offline, credit } = biz;
        const offlineKey = `sale:${offline._id}`;
        const creditKey = `sale:${credit._id}`;
        const before = await snapshot(ctx.org._id);
        assert.ok(before.has(offlineKey), "the offline sale posted at go-live");
        await JournalEntry.collection.deleteMany({ organizationId: ctx.org._id, postingKey: { $in: [offlineKey, creditKey] } });

        const out = await repostMissing({ organizationId: ctx.org._id });
        assert.deepEqual(out.missing.map((m) => m.postingKey).sort(), [offlineKey, creditKey].sort());
        assert.equal(out.posted, 2);
        const after = await snapshot(ctx.org._id);
        assert.deepEqual(after.get(offlineKey), before.get(offlineKey));
        // The credit sale had a later return, which lowered its saved balanceDue: the original lines come back.
        assert.deepEqual(after.get(creditKey), before.get(creditKey));
    });

    test("records from before go-live are never posted; --from limits the range", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx, { costPrice: 10, sellingPrice: 20 });
        must(await ctx.api.post("/stock/add", { itemId: item._id, branchId: id(ctx.branch), quantity: 10, costPrice: 10 }));
        must(await ctx.api.post("/sales", { branchId: id(ctx.branch), paymentType: "cash", amountPaid: 20, items: [{ itemId: item._id, quantity: 1, sellingPrice: 20 }] }));
        await new Promise((r) => { setTimeout(r, 1100); }); // ObjectIds carry whole seconds
        await startLedger({ organizationId: ctx.org._id, userId: ctx.admin._id });
        await new Promise((r) => { setTimeout(r, 1100); });
        must(await ctx.api.post("/sales", { branchId: id(ctx.branch), paymentType: "cash", amountPaid: 20, items: [{ itemId: item._id, quantity: 1, sellingPrice: 20 }] }));
        const live = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceType: "sale" }).lean();
        await JournalEntry.collection.deleteOne({ _id: live._id });

        const out = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.deepEqual(out.missing.map((m) => m.postingKey), [live.postingKey], "only the sale made after go-live");
        assert.equal(out.scanned.sale, 1);

        const future = await repostMissing({ organizationId: ctx.org._id, dryRun: true, from: addDays(todayLocal(), 1) });
        assert.equal(future.missing.length, 0, "--from tomorrow: nothing in range");
    });

    test("drift (an entry that differs from its document now) is listed and never changed", async () => {
        const biz = await busyBusiness({ withClose: false });
        const { ctx } = biz;
        const e = await Expense.findOne({ organizationId: ctx.org._id }).lean();
        await Expense.collection.updateOne({ _id: e._id }, { $set: { amount: 9999 } }); // behind the app's back
        const sale = await Sale.findOne({ organizationId: ctx.org._id, paymentType: "cash" }).lean();
        const beforeCount = await JournalEntry.countDocuments({ organizationId: ctx.org._id });

        const dry = await repostMissing({ organizationId: ctx.org._id, dryRun: true });
        assert.equal(dry.missing.length, 0);
        assert.equal(dry.drift.length, 1);
        assert.equal(dry.drift[0].type, "expense");
        assert.equal(dry.drift[0].sourceId, String(e._id));
        assert.ok(dry.drift[0].books.length > 0 && dry.drift[0].document.length > 0);
        const real = await repostMissing({ organizationId: ctx.org._id });
        assert.equal(real.posted, 0);
        assert.equal(real.drift.length, 1, "still reported, still not changed");
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), beforeCount);
        assert.ok(sale);
    });

    test("insertEntries ignores a duplicate key (someone posted it in the meantime) and inserts the rest, in batches", async () => {
        const biz = await busyBusiness({ withClose: false });
        const { ctx } = biz;
        const ledger = { startedAt: new Date(Date.now() - 3600 * 1000) };
        const mk = (n) => buildEntry(null, ctx.org._id, {
            date: new Date(), sourceType: "opening", sourceId: new mongoose.Types.ObjectId(), postingKey: `test:${n}`,
            lines: [{ account: "cash_with_owner", branchId: null, debit: n + 1, credit: 0 }, { account: "owner_capital", branchId: null, debit: 0, credit: n + 1 }],
        }, ledger);
        const first = await mk(0);
        await first.save();
        const docs = await Promise.all([0, 1, 2, 3, 4].map(mk)); // test:0 now exists
        const inserted = await insertEntries(docs, 2);
        assert.equal(inserted, 4);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, postingKey: /^test:/ }), 5);
    });

    test("an organization whose ledger has not started cannot be reposted", async () => {
        const ctx = await seedOrg();
        await assert.rejects(repostMissing({ organizationId: ctx.org._id }), /has not started/);
    });
});

describe("the scripts: guard, arguments, npm scripts", () => {
    const run = (script, args, env = {}) => spawnSync(process.execPath, [script, ...args], {
        cwd: new URL("..", import.meta.url).pathname,
        env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", ...env },
        encoding: "utf8",
    });
    const REMOTE = "mongodb+srv://someuser:secretpass@cluster0.example.mongodb.net/proddb";
    const ORG = "a".repeat(24);

    for (const script of ["src/db/ledgerRepostMissing.js", "src/db/ledgerCheck.js"]) {
        test(`${script}: a remote target needs --allow-remote, and the credentials are never printed`, () => {
            const r = run(script, ["--org", ORG, "--dry-run"], { MONGODB_URI: REMOTE });
            assert.equal(r.status, 1);
            assert.match(r.stderr, /Not run: the target is not on this computer/);
            assert.match(r.stdout, /cluster0\.example\.mongodb\.net/);
            assert.ok(!(r.stdout + r.stderr).includes("secretpass"));
        });
        test(`${script}: --org is required and must be an id; MONGODB_URI is required`, () => {
            assert.equal(run(script, [], { MONGODB_URI: "mongodb://127.0.0.1:1/x" }).status, 1);
            assert.match(run(script, ["--org", "nope"], { MONGODB_URI: "mongodb://127.0.0.1:1/x" }).stderr, /24-character organization id/);
            assert.match(run(script, ["--org", ORG], {}).stderr, /Set MONGODB_URI/);
        });
    }
    test("--from must be a date", () => {
        const r = run("src/db/ledgerRepostMissing.js", ["--org", ORG, "--from", "yesterday"], { MONGODB_URI: "mongodb://127.0.0.1:1/x" });
        assert.equal(r.status, 1);
        assert.match(r.stderr, /YYYY-MM-DD/);
    });
    test("package.json has both npm scripts", async () => {
        const pkg = JSON.parse((await import("node:fs")).readFileSync(new URL("../package.json", import.meta.url), "utf8"));
        assert.equal(pkg.scripts["ledger:repost-missing"], "node src/db/ledgerRepostMissing.js");
        assert.equal(pkg.scripts["ledger:check"], "node src/db/ledgerCheck.js");
    });
    test("the reports print", async () => {
        const { printReport } = await import("../src/db/ledgerRepostMissing.js");
        const { printCheck } = await import("../src/db/ledgerCheck.js");
        const lines = [];
        printReport({
            startedAt: new Date(), since: new Date(), dryRun: true, scanned: { sale: 2 }, missing: [{ type: "sale", postingKey: "sale:1", date: new Date(), memo: "Sale" }],
            missingByType: { sale: 1 }, posted: 0, ruleErrors: [], drift: [{ postingKey: "exp:1:1", books: ["a 1"], document: ["a 2"] }], dayCloses: { missing: ["c1"], posted: 0 },
        }, (l) => lines.push(l));
        assert.ok(lines.some((l) => l.includes("Would post")));
        assert.ok(lines.some((l) => l.includes("Drift")));
        const out = [];
        printCheck({ started: true, startedAt: new Date(), ok: false, checks: [{ ok: false, severity: "error", label: "X", problems: ["bad"] }] }, (l) => out.push(l));
        assert.ok(out.some((l) => l.includes("FAIL")));
    });
});
