// General ledger 2e: trial balance, account ledger, entry detail and chart list.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { busyBusiness, id } from "./ledgerScenario.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { monthKeyOf } from "../src/Schemas/journalEntry.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Account from "../src/Schemas/account.js";
import { REPORT_MAX_TIME_MS } from "../src/services/ledger/reports.js";
import { localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const get = async (ctx, path, status = 200) => {
    const res = await ctx.api.get(path);
    assert.equal(res.status, status, res.body?.message);
    return res.body.data;
};

/** A started ledger (go-live 1 March 2026, Karachi noon) with hand-placed entries, so dates are exact. */
async function fixedBooks() {
    const ctx = await seedOrg();
    const b1 = ctx.branch;
    const b2 = await addBranch(ctx, "Gulshan");
    await startLedger({
        organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date("2026-03-01T07:00:00Z"),
        openingLines: [
            { account: "inventory", branchId: null, debit: 1, credit: 0 },
            { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
        ],
    });
    const acc = async (key) => String((await Account.findOne({ organizationId: ctx.org._id, systemKey: key }).lean())._id);
    const inventory = await acc("inventory");
    const capital = await acc("owner_capital");
    let n = 0;
    const post = (iso, amount, branch, memo) => {
        const date = new Date(iso);
        return JournalEntry.create({
            organizationId: ctx.org._id, date, monthKey: monthKeyOf(date), sourceType: "money_move",
            sourceId: new mongoose.Types.ObjectId(), postingKey: `t:${++n}`, memo,
            lines: [
                { accountId: inventory, branchId: branch, debit: amount, credit: 0 },
                { accountId: capital, branchId: branch, debit: 0, credit: amount },
            ],
        });
    };
    return { ctx, b1, b2, inventory, capital, post };
}

describe("trial balance", () => {
    test("balances for a branch, for Head office and for All, and All hides the Head office account", async () => {
        const { ctx, B1, B2 } = await busyBusiness();
        const asOf = todayLocal();
        const all = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=all`);
        const head = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=head`);
        const one = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=${id(B1)}`);
        const two = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=${id(B2)}`);
        for (const tb of [all, head, one, two]) {
            assert.equal(tb.started, true);
            assert.ok(tb.rows.length > 0);
            assert.equal(tb.totals.debit, tb.totals.credit);
            assert.equal(tb.balanced, true);
            for (const r of tb.rows) assert.ok(r.debit === 0 || r.credit === 0, "one side per account");
        }
        assert.ok(!all.rows.some((r) => r.account.systemKey === "ho_account"), "All hides ho_account");
        assert.equal(all.hoAccountNet, 0);
        assert.ok(one.rows.some((r) => r.account.systemKey === "ho_account"), "a branch view shows its ho_account line");
        assert.equal(head.hoAccountNet, null);
        const row = all.rows[0];
        assert.ok(row.account.id && row.account.code && row.account.name && "nameUr" in row.account && row.account.type && row.account.group);
        assert.ok(["debit", "credit"].includes(row.normalSide));
        assert.ok(row.balance >= 0 || row.balance < 0);
    });

    test("the Karachi day end: 23:30 Karachi is that day, 00:30 is the next", async () => {
        const { ctx, post, b1 } = await fixedBooks();
        await post("2026-03-10T18:30:00Z", 100, b1._id, "late evening"); // 23:30 on 10 March Karachi
        await post("2026-03-10T19:30:00Z", 50, b1._id, "after midnight"); // 00:30 on 11 March Karachi
        const inventoryOn = async (asOf) => {
            const tb = await get(ctx, `/ledger/trial-balance?asOf=${asOf}&branch=all`);
            assert.equal(tb.balanced, true);
            return tb.rows.find((r) => r.account.systemKey === "inventory").debit;
        };
        assert.equal(await inventoryOn("2026-03-09"), 1);
        assert.equal(await inventoryOn("2026-03-10"), 101);
        assert.equal(await inventoryOn("2026-03-11"), 151);
        assert.equal(localMidnight("2026-03-11").toISOString(), "2026-03-10T19:00:00.000Z");
    });

    test("not started: started:false. asOf before the start: beforeStart. Bad input: 400", async () => {
        const ctx = await seedOrg();
        assert.deepEqual(await get(ctx, "/ledger/trial-balance"), { started: false });
        const { ctx: c2 } = await fixedBooks();
        const before = await get(c2, "/ledger/trial-balance?asOf=2026-02-28");
        assert.equal(before.beforeStart, true);
        assert.equal(before.startDate, "2026-03-01");
        assert.equal((await get(c2, "/ledger/trial-balance?asOf=2026-03-01")).beforeStart, false);
        await get(c2, "/ledger/trial-balance?asOf=2026-13-40", 400);
        await get(c2, "/ledger/trial-balance?asOf=yesterday", 400);
        await get(c2, "/ledger/trial-balance?branch=nope", 400);
        await get(c2, `/ledger/trial-balance?branch=${new mongoose.Types.ObjectId()}`, 404);
    });

    test("another organization's branch and entries are never visible", async () => {
        const a = await fixedBooks();
        const b = await fixedBooks();
        await a.post("2026-03-10T10:00:00Z", 777, a.b1._id, "A only");
        const tb = await get(b.ctx, "/ledger/trial-balance?asOf=2026-03-31&branch=all");
        assert.equal(tb.rows.find((r) => r.account.systemKey === "inventory").debit, 1);
        await get(b.ctx, `/ledger/trial-balance?branch=${a.b1._id}`, 404);
        await get(b.ctx, `/ledger/accounts/${a.inventory}/lines?from=2026-03-01&to=2026-03-31`, 404);
        const entry = await JournalEntry.findOne({ organizationId: a.ctx.org._id, postingKey: "t:1" }).lean();
        await get(b.ctx, `/ledger/entries/${entry._id}`, 404);
        const list = await get(b.ctx, "/ledger/accounts");
        assert.ok(!list.some((x) => x.id === a.inventory));
    });
});

describe("account ledger", () => {
    test("opening, a continuous running balance across pages, the cursor, closing", async () => {
        const { ctx, post, b1, inventory } = await fixedBooks();
        await post("2026-03-05T06:00:00Z", 100, b1._id, "before range");
        await post("2026-03-10T06:00:00Z", 10, b1._id, "r1");
        await post("2026-03-10T07:00:00Z", 20, b1._id, "r2");
        await post("2026-03-10T07:00:00Z", 30, b1._id, "r3 same instant"); // tie broken by _id
        await post("2026-03-12T06:00:00Z", 40, b1._id, "r4");
        await post("2026-03-20T06:00:00Z", 999, b1._id, "after range");

        const url = `/ledger/accounts/${inventory}/lines?from=2026-03-10&to=2026-03-12&limit=2`;
        const p1 = await get(ctx, url);
        assert.equal(p1.opening, 101); // opening entry 1 + 100
        assert.deepEqual(p1.rows.map((r) => r.memo), ["r1", "r2"]);
        assert.deepEqual(p1.rows.map((r) => r.runningBalance), [111, 131]);
        assert.equal(p1.closing, 201);
        assert.equal(p1.normalSide, "debit");
        assert.ok(p1.nextCursor);
        const r = p1.rows[0];
        assert.ok(r.entryId && r.date && r.sourceType === "money_move" && r.sourceId && "branchId" in r);
        assert.equal(r.debit, 10);
        assert.equal(r.credit, 0);

        const p2 = await get(ctx, `${url}&after=${encodeURIComponent(p1.nextCursor)}`);
        assert.deepEqual(p2.rows.map((x) => x.memo), ["r3 same instant", "r4"]);
        assert.deepEqual(p2.rows.map((x) => x.runningBalance), [161, 201]);
        assert.equal(p2.opening, 101);
        assert.equal(p2.closing, 201);
        assert.equal(p2.nextCursor, null);
        assert.equal(p2.rows.at(-1).runningBalance, p2.closing);

        // A changed cursor, or one used with other parameters, is refused.
        await get(ctx, `${url}&after=${encodeURIComponent(`${p1.nextCursor}x`)}`, 400);
        await get(ctx, `/ledger/accounts/${inventory}/lines?from=2026-03-10&to=2026-03-13&limit=2&after=${encodeURIComponent(p1.nextCursor)}`, 400);
    });

    test("credit-normal account, and the branch filter", async () => {
        const { ctx, post, b1, b2, capital, inventory } = await fixedBooks();
        await post("2026-03-10T06:00:00Z", 10, b1._id, "b1 sale");
        await post("2026-03-10T07:00:00Z", 25, b2._id, "b2 sale");
        const all = await get(ctx, `/ledger/accounts/${capital}/lines?from=2026-03-10&to=2026-03-10`);
        assert.equal(all.normalSide, "credit");
        assert.equal(all.opening, 0);
        assert.deepEqual(all.rows.map((x) => x.runningBalance), [10, 35]);
        assert.equal(all.rows[0].credit, 10);

        const only2 = await get(ctx, `/ledger/accounts/${inventory}/lines?from=2026-03-01&to=2026-03-31&branch=${id(b2)}`);
        assert.deepEqual(only2.rows.map((x) => x.memo), ["b2 sale"]);
        assert.equal(only2.rows[0].branchId, id(b2));
        assert.equal(only2.opening, 0);
        assert.equal(only2.closing, 25);
        const head = await get(ctx, `/ledger/accounts/${inventory}/lines?from=2026-03-01&to=2026-03-31&branch=head`);
        assert.equal(head.rows.length, 1, "only the opening entry is at Head office");
        assert.equal(head.closing, 1);
        const tb = await get(ctx, `/ledger/trial-balance?asOf=2026-03-31&branch=${id(b2)}`);
        assert.equal(tb.rows.find((x) => x.account.systemKey === "inventory").debit, 25);
        assert.equal(tb.balanced, true);
    });

    test("limit is capped at 100, invalid values and dates are 400, a real busy ledger pages to its closing", async () => {
        const { ctx, B1 } = await busyBusiness();
        const accounts = await get(ctx, "/ledger/accounts");
        const drawer = accounts.find((a) => a.systemKey === `drawer:${id(B1)}`);
        const base = `/ledger/accounts/${drawer.id}/lines?from=${todayLocal().slice(0, 7)}-01&to=${todayLocal()}`;
        await get(ctx, `${base}&limit=0`, 400);
        await get(ctx, `${base}&limit=abc`, 400);
        await get(ctx, `/ledger/accounts/${drawer.id}/lines?from=2026-05-02&to=2026-05-01`, 400);
        await get(ctx, `/ledger/accounts/${drawer.id}/lines?from=bad`, 400);
        await get(ctx, "/ledger/accounts/not-an-id/lines", 404);

        const seen = [];
        let url = `${base}&limit=3`;
        let page;
        do {
            page = await get(ctx, url);
            assert.ok(page.rows.length <= 3);
            seen.push(...page.rows);
            url = page.nextCursor ? `${base}&limit=3&after=${encodeURIComponent(page.nextCursor)}` : null;
        } while (url);
        assert.ok(seen.length > 3, "several pages");
        let run = page.opening;
        for (const r of seen) { run = Math.round((run + r.debit - r.credit) * 100) / 100; assert.equal(r.runningBalance, run); }
        assert.equal(run, page.closing);

        const capped = await get(ctx, `${base}&limit=100000`);
        assert.ok(capped.rows.length <= 100);
    });

    test("not started gives started:false", async () => {
        const ctx = await seedOrg();
        const acc = await Account.create({ organizationId: ctx.org._id, code: "X1", name: "X", type: "asset", group: "other" });
        assert.deepEqual(await get(ctx, `/ledger/accounts/${acc._id}/lines`), { started: false });
    });
});

describe("entry detail and chart list", () => {
    test("an entry with its lines, account names and source link; the chart list", async () => {
        const { ctx, B1, credit } = await busyBusiness();
        const sale = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceType: "sale", sourceId: credit._id }).lean();
        const e = await get(ctx, `/ledger/entries/${sale._id}`);
        assert.equal(e.id, String(sale._id));
        assert.equal(e.sourceType, "sale");
        assert.equal(e.sourceId, id(credit));
        assert.equal(e.totals.debit, e.totals.credit);
        assert.ok(e.lines.every((l) => l.account.name && l.account.code && "branchName" in l));
        assert.ok(e.lines.some((l) => l.account.systemKey === "sales" && l.credit > 0));
        assert.equal(e.reversedBy, null);
        await get(ctx, `/ledger/entries/${new mongoose.Types.ObjectId()}`, 404);
        await get(ctx, "/ledger/entries/xyz", 404);

        const list = await get(ctx, "/ledger/accounts");
        const sales = list.find((a) => a.systemKey === "sales");
        assert.deepEqual(Object.keys(sales).sort(),
            ["branchId", "branchName", "code", "group", "id", "isActive", "isMoney", "name", "nameUr", "systemKey", "type"]);
        assert.ok(sales.nameUr);
        const drawer = list.find((a) => a.systemKey === `drawer:${id(B1)}`);
        assert.equal(drawer.isMoney, true);
        assert.equal(drawer.branchId, id(B1));
        assert.equal(drawer.branchName, "Main Branch");
        assert.ok(list.some((a) => a.name === "HBL" && a.isMoney), "the owner's own money accounts are listed");
    });
});

describe("safety", () => {
    test("owner only: a manager gets 403 on every report", async () => {
        const { ctx, B1 } = await busyBusiness();
        const manager = await staffUser(ctx, "manager", B1._id);
        const some = new mongoose.Types.ObjectId();
        for (const path of ["/ledger/trial-balance", "/ledger/accounts", `/ledger/accounts/${some}/lines`, `/ledger/entries/${some}`]) {
            const res = await manager.api.get(path);
            assert.equal(res.status, 403, path);
        }
    });

    test("every aggregate and find carries maxTimeMS", async () => {
        const { ctx, B1 } = await busyBusiness();
        const accounts = await get(ctx, "/ledger/accounts");
        const drawer = accounts.find((a) => a.systemKey === `drawer:${id(B1)}`);
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id }).lean();

        const seen = [];
        const aggExec = mongoose.Aggregate.prototype.exec;
        const queryExec = mongoose.Query.prototype.exec;
        mongoose.Aggregate.prototype.exec = function patched(...a) { seen.push({ kind: "aggregate", ms: this.options?.maxTimeMS }); return aggExec.apply(this, a); };
        mongoose.Query.prototype.exec = function patched(...a) { seen.push({ kind: this.op, model: this.model.modelName, ms: this.options?.maxTimeMS }); return queryExec.apply(this, a); };
        try {
            await get(ctx, "/ledger/trial-balance");
            await get(ctx, "/ledger/accounts");
            await get(ctx, `/ledger/accounts/${drawer.id}/lines`);
            await get(ctx, `/ledger/entries/${entry._id}`);
        } finally {
            mongoose.Aggregate.prototype.exec = aggExec;
            mongoose.Query.prototype.exec = queryExec;
        }
        const ledgerReads = seen.filter((s) => ["JournalEntry", "Account"].includes(s.model) || s.kind === "aggregate");
        assert.ok(ledgerReads.length >= 6);
        for (const s of ledgerReads) assert.equal(s.ms, REPORT_MAX_TIME_MS, JSON.stringify(s));
        assert.ok(seen.some((s) => s.kind === "aggregate"));
    });

    test("reports write nothing", async () => {
        const { ctx, B1 } = await busyBusiness();
        const count = () => JournalEntry.countDocuments({ organizationId: ctx.org._id });
        const before = await count();
        await get(ctx, "/ledger/trial-balance");
        await get(ctx, "/ledger/accounts");
        assert.equal(await count(), before);
    });
});
