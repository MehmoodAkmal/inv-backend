// General ledger 2c: services/ledger/consistency.js (the library behind
// npm run ledger:check, the Start response and the future Checks page).
process.env.LEDGER_STRICT = "1";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { busyBusiness, id } from "./ledgerScenario.js";
import { checkLedger, CHECK_KEYS } from "../src/services/ledger/consistency.js";
import Account from "../src/Schemas/account.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Supplier from "../src/Schemas/supplier.js";
import StockTransfer from "../src/Schemas/stockTransfer.js";
import StockBatch from "../src/Schemas/stockBatch.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const byKey = (out) => Object.fromEntries(out.checks.map((c) => [c.key, c]));
const acct = (orgId, systemKey) => Account.findOne({ organizationId: orgId, systemKey }).lean();
const rawEntry = (orgId, postingKey, lines, date = new Date()) => JournalEntry.collection.insertOne({
    organizationId: orgId, date, monthKey: date.toISOString().slice(0, 7), sourceType: "opening", sourceId: new mongoose.Types.ObjectId(),
    postingKey, lines, createdAt: new Date(),
});

test("a not-started organization reports started:false and passes", async () => {
    const ctx = await seedOrg();
    assert.deepEqual(await checkLedger({ organizationId: ctx.org._id }), { ok: true, started: false, checks: [] });
});

test("a busy, correct business passes every check", async () => {
    const { ctx } = await busyBusiness();
    const out = await checkLedger({ organizationId: ctx.org._id });
    assert.equal(out.started, true);
    assert.deepEqual(out.checks.map((c) => c.key), CHECK_KEYS);
    for (const c of out.checks) assert.equal(c.ok, true, `${c.key}: ${c.problems.join("; ")}`);
    assert.equal(out.ok, true);
    assert.equal(byKey(out).balanced.debit, byKey(out).balanced.credit);
    assert.equal(byKey(out).hoAccount.balance, 0);
    assert.equal(byKey(out).drawer.branchesChecked, 1, "the day close of branch 1");
    // `only` runs just those checks.
    const some = await checkLedger({ organizationId: ctx.org._id, only: ["ar", "ap"] });
    assert.deepEqual(some.checks.map((c) => c.key), ["ar", "ap"]);
});

test("a missing entry shows up as an inventory (and drawer) difference; a tolerance of Rs 1 per branch", async () => {
    const { ctx, B1 } = await busyBusiness({ withClose: false });
    const sale = await JournalEntry.findOne({ organizationId: ctx.org._id, sourceType: "sale" }).lean();
    await JournalEntry.collection.deleteOne({ _id: sale._id });
    const out = await checkLedger({ organizationId: ctx.org._id });
    assert.equal(out.ok, false);
    assert.equal(byKey(out).inventory.ok, false);
    assert.match(byKey(out).inventory.problems.join(" "), /Stock of/);
    assert.equal(byKey(out).balanced.ok, true, "the books themselves still balance");

    // Rs 1 of difference at a branch is tolerated, Rs 2 is not (toleranceRs is a parameter).
    const ctx2 = (await busyBusiness({ withClose: false })).ctx;
    const inventory = await acct(ctx2.org._id, "inventory");
    const owner = await acct(ctx2.org._id, "owner_capital");
    const b = await mongoose.model("Branch").findOne({ organizationId: ctx2.org._id }).lean();
    const drift = (n, amount) => rawEntry(ctx2.org._id, `drift:${n}`, [
        { accountId: inventory._id, branchId: b._id, debit: amount, credit: 0 },
        { accountId: owner._id, branchId: b._id, debit: 0, credit: amount },
    ]);
    await drift(1, 1);
    assert.equal(byKey(await checkLedger({ organizationId: ctx2.org._id })).inventory.ok, true, "Rs 1 is inside the tolerance");
    await drift(2, 1.5);
    assert.equal(byKey(await checkLedger({ organizationId: ctx2.org._id })).inventory.ok, false);
    assert.equal(byKey(await checkLedger({ organizationId: ctx2.org._id, toleranceRs: 5 })).inventory.ok, true);
    assert.ok(B1);
});

test("an entry out of balance in ONE branch (balanced overall) fails 'balanced'; a Head office account that does not net to 0 fails 'hoAccount'", async () => {
    const { ctx, B1, B2 } = await busyBusiness({ withClose: false });
    const ar = await acct(ctx.org._id, "ar");
    const sales = await acct(ctx.org._id, "sales");
    // Dr in B1, Cr in B2: balanced as a whole, not per branch.
    await rawEntry(ctx.org._id, "bad:partition", [
        { accountId: ar._id, branchId: B1._id, debit: 10, credit: 0 },
        { accountId: sales._id, branchId: B2._id, debit: 0, credit: 10 },
    ]);
    let out = await checkLedger({ organizationId: ctx.org._id, only: ["balanced", "hoAccount"] });
    assert.equal(byKey(out).balanced.ok, false);
    assert.match(byKey(out).balanced.problems.join(" "), /out of balance by Rs 10/);
    assert.equal(byKey(out).hoAccount.ok, true);

    const ho = await acct(ctx.org._id, "ho_account");
    await rawEntry(ctx.org._id, "bad:ho", [
        { accountId: ho._id, branchId: B1._id, debit: 25, credit: 0 },
        { accountId: sales._id, branchId: B1._id, debit: 0, credit: 25 },
    ]);
    out = await checkLedger({ organizationId: ctx.org._id, only: ["hoAccount"] });
    assert.equal(byKey(out).hoAccount.ok, false);
    assert.equal(byKey(out).hoAccount.balance, 25);

    // Total debits differ from credits.
    await rawEntry(ctx.org._id, "bad:total", [
        { accountId: sales._id, branchId: B1._id, debit: 7, credit: 0 },
    ]);
    out = await checkLedger({ organizationId: ctx.org._id, only: ["balanced"] });
    assert.match(byKey(out).balanced.problems.join(" "), /total debits/);
});

test("customer dues, supplier dues and stock in transit are compared with the documents", async () => {
    const { ctx, cust, supplier } = await busyBusiness({ withClose: false });
    await mongoose.model("Customer").collection.updateOne({ _id: new mongoose.Types.ObjectId(cust._id) }, { $inc: { currentBalance: 40 } });
    await Supplier.collection.updateOne({ _id: new mongoose.Types.ObjectId(supplier._id) }, { $inc: { currentBalance: 60 } });
    await StockTransfer.collection.updateOne({ organizationId: ctx.org._id, status: "sent" }, { $inc: { totalValue: 5 } });
    const out = await checkLedger({ organizationId: ctx.org._id });
    const k = byKey(out);
    assert.equal(k.ar.ok, false);
    assert.match(k.ar.problems[0], /Customer dues/);
    assert.equal(k.ap.ok, false);
    assert.match(k.ap.problems[0], /Supplier dues: books Rs .*suppliers Rs/);
    assert.equal(k.transit.ok, false);
    assert.equal(out.ok, false);
    assert.equal(k.balanced.ok, true);
});

test("the drawer check is a warning: late items make it differ but the books stay 'ok'", async () => {
    const { ctx, B1 } = await busyBusiness();
    const drawer = await acct(ctx.org._id, `drawer:${id(B1)}`);
    const owner = await acct(ctx.org._id, "owner_capital");
    // A late entry dated BEFORE the close (as an offline sale synced late would be).
    await rawEntry(ctx.org._id, "late:1", [
        { accountId: drawer._id, branchId: B1._id, debit: 33, credit: 0 },
        { accountId: owner._id, branchId: B1._id, debit: 0, credit: 33 },
    ], new Date(Date.now() - 60 * 1000));
    const out = await checkLedger({ organizationId: ctx.org._id });
    const d = byKey(out).drawer;
    assert.equal(d.severity, "warn");
    assert.equal(d.ok, false);
    assert.match(d.problems[0], /books Rs 1533, left in the drawer Rs 1500/);
    assert.equal(out.ok, true, "a warning does not fail the books");
});

test("inventory is compared with the lots' value, per branch (a lot changed behind the app's back)", async () => {
    const { ctx } = await busyBusiness({ withClose: false });
    await StockBatch.collection.updateOne({ organizationId: ctx.org._id, remainingQuantity: { $gt: 0 } }, { $inc: { remainingQuantity: 10 } });
    const out = await checkLedger({ organizationId: ctx.org._id, only: ["inventory"] });
    assert.equal(byKey(out).inventory.ok, false);
    assert.ok(byKey(out).inventory.branches.length >= 2);
});
