// General ledger 2c: go-live. The opening proposal, Start (two phases, so the
// go-live race cannot lose an event), idempotency, and owner-only access.
process.env.LEDGER_STRICT = "1";
process.env.LEDGER_START_DRAIN_MS = "0";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, createItem, stockIn, staffUser } from "./helpers.js";
import { id } from "./reportFixtures.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { buildProposal, startForOwner } from "../src/services/ledger/openingService.js";
import { addStockInSession } from "../src/services/stockService.js";
import { checkLedger } from "../src/services/ledger/consistency.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Organization from "../src/Schemas/organization.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import Stock from "../src/Schemas/stock.js";
import Item from "../src/Schemas/item.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

let n = 0;
const key = () => ({ "Idempotency-Key": `start-${Date.now()}-${++n}` });
const must = (res, status = 201) => { assert.equal(res.status, status, res.body?.message); return res.body.data; };
/** A typed 0 for every account the proposal left blank (what the owner does when there is none). */
const zeroAmounts = async (ctx, extra = []) => {
    const { typedAccounts } = await buildProposal(ctx.org._id);
    const given = new Set(extra.map((e) => e.accountId));
    return [...extra, ...typedAccounts.filter((a) => a.required && !given.has(a.accountId)).map((a) => ({ accountId: a.accountId, amount: 0 }))];
};
const typedOf = (proposal, name) => proposal.typedAccounts.find((a) => a.name === name);

/** The worked example of plan section 7 (all figures in rupees), built through the API. */
async function workedExample() {
    const ctx = await seedOrg();
    const B1 = ctx.branch;
    const B2 = await addBranch(ctx, "Gulshan");
    const item = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
    await stockIn(ctx, item._id, 12300, 100, B1._id); // 1,230,000 at B1
    await stockIn(ctx, item._id, 8000, 100, B2._id);  //   800,000 at B2
    must(await ctx.api.post("/transfers", { fromBranchId: id(B1), toBranchId: id(B2), items: [{ itemId: item._id, quantity: 300 }] })); // 30,000 in transit, B1 stock = 1,200,000
    must(await ctx.api.post("/customers", { branchId: id(B1), name: "Ali", openingBalance: 150000 }));
    must(await ctx.api.post("/customers", { branchId: id(B2), name: "Bilal", openingBalance: 90000 }));
    must(await ctx.api.post("/suppliers", { name: "Wholesaler", openingBalance: 400000 }));
    const hbl = must(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null, last4: "1111" }));
    const jazz = must(await ctx.api.post("/money-accounts", { name: "JazzCash", moneyKind: "jazzcash", branchId: id(B2), last4: "2222" }));
    return { ctx, B1, B2, item, hbl, jazz };
}

describe("opening proposal and Start: the worked example", () => {
    test("the figures, the capital 2,517,000 and the opening entry with its Head office partitions", async () => {
        const { ctx, B1, B2, hbl, jazz } = await workedExample();

        assert.deepEqual(must(await ctx.api.get("/ledger/status"), 200),
            { started: false, startedAt: null, startDate: null, openingPending: false });

        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const line = (account, b) => p.lines.find((l) => l.account === account && l.branchId === (b ? id(b) : null));
        assert.equal(line("inventory", B1).amount, 1200000);
        assert.equal(line("inventory", B2).amount, 800000);
        assert.equal(line("stock_in_transit", B1).amount, 30000, "transit at the SENDING branch");
        assert.equal(line("ar", B1).amount, 150000);
        assert.equal(line("ar", B2).amount, 90000);
        assert.equal(line("ap", null).side, "credit");
        assert.equal(line("ap", null).amount, 400000);
        assert.ok(p.lines.every((l) => l.source && l.branchName), "every line says where it came from");
        assert.ok(p.proposalHash);
        assert.equal(p.preflight.canStart, true);

        // The typed fields: both drawers, HBL, JazzCash, Cash with owner. Drawers have no close yet.
        assert.equal(p.typedAccounts.length, 5);
        assert.ok(p.typedAccounts.every((a) => a.amount === null && a.prefilled === false && a.required === true), "a blank is null, never 0");
        const drawer1 = p.typedAccounts.find((a) => a.isDrawer && a.branchId === id(B1));
        const drawer2 = p.typedAccounts.find((a) => a.isDrawer && a.branchId === id(B2));
        const cwo = p.typedAccounts.find((a) => a.isCashWithOwner);
        assert.ok(drawer1 && drawer2 && cwo);
        assert.equal(cwo.branchId, null);

        // Capital with nothing typed: 2,270,000 - 400,000.
        assert.equal(p.ownerCapital.derivedAssets, 2270000);
        assert.equal(p.ownerCapital.supplierDues, 400000);
        assert.equal(p.ownerCapital.amount, 1870000);

        const amounts = [
            { accountId: drawer1.accountId, amount: 20000 },
            { accountId: drawer2.accountId, amount: 15000 },
            { accountId: id(jazz), amount: 12000 },
            { accountId: id(hbl), amount: 500000 },
            { accountId: cwo.accountId, amount: 100000 },
        ];
        const res = await ctx.api.post("/ledger/start", { confirm: true, amounts, proposalHash: p.proposalHash }, key());
        const data = must(res, 201);
        assert.equal(data.capital, 2517000, "Owner's capital at start, the plan's figure");
        assert.equal(data.started, true);
        assert.equal(data.replayed, false);
        assert.ok(data.openingEntryId);
        assert.equal(data.consistency.ok, true);

        // The opening entry: partitions as in plan section 7.
        const entry = await JournalEntry.findOne({ organizationId: ctx.org._id, postingKey: "opening" }).lean();
        assert.equal(entry.sourceType, "opening");
        assert.equal(String(entry.sourceId), id(ctx.org));
        assert.equal(String(entry.createdBy), id(ctx.admin));
        const state = await ledgerState(ctx.org._id);
        assert.equal(state.net("ho_account", B1._id), -1400000 * 100, "B1 Dr 1,400,000 -> HOacct Cr 1,400,000");
        assert.equal(state.net("ho_account", B2._id), -917000 * 100, "B2 Dr 917,000");
        assert.equal(state.net("ho_account", null), 2317000 * 100, "HO: Dr 600,000, Cr 400,000 + 2,517,000, HOacct Dr 2,317,000");
        assert.equal(state.total("opening_balance_equity"), -2517000 * 100);
        assert.equal(state.net(`drawer:${id(B1)}`, B1._id), 20000 * 100);
        assert.equal(state.net("cash_with_owner", null), 100000 * 100);

        const org = await Organization.findById(ctx.org._id).lean();
        assert.equal(org.ledger.startedBy.toString(), id(ctx.admin));
        assert.equal(String(org.ledger.openingEntryId), String(entry._id));
        assert.equal(org.ledger.openingPending, undefined, "phase 2 removed the flag");
        assert.equal(org.ledger.startDate, data.startDate);

        const status = must(await ctx.api.get("/ledger/status"), 200);
        assert.equal(status.started, true);
        assert.equal(status.openingPending, false);
        assert.equal(status.startDate, data.startDate);

        const checked = await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id, B2._id] });
        assert.ok(checked);
    });

    test("the proposal's stock value equals the stock report, including stock without lots, excess lots and cost 0", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx, "Gulshan");
        const A = await createItem(ctx, { costPrice: 100, sellingPrice: 150 });
        const L = await createItem(ctx, { costPrice: 40, sellingPrice: 80 });   // legacy stock, no lots
        const X = await createItem(ctx, { costPrice: 10, sellingPrice: 20 });   // more lots than stock
        const Z = await createItem(ctx, { costPrice: 0.5, sellingPrice: 1 });   // will be set to cost 0
        await stockIn(ctx, A._id, 10, 120);
        await stockIn(ctx, A._id, 5, 140, B2._id);
        await stockIn(ctx, X._id, 10, 10);
        await stockIn(ctx, Z._id, 2, 1);
        await Stock.create({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: L._id, quantity: 7 });
        await Stock.collection.updateOne({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: new mongoose.Types.ObjectId(X._id) }, { $set: { quantity: 4 } }); // lots 10 > stock 4
        await Item.collection.updateOne({ _id: new mongoose.Types.ObjectId(Z._id) }, { $set: { costPrice: 0 } });
        await Stock.create({ organizationId: ctx.org._id, branchId: B2._id, itemId: Z._id, quantity: 3 }); // unbatched AND cost 0

        const report = must(await ctx.api.get("/reports/period/stock?period=day"), 200);
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        for (const row of report.onHand.branches) {
            const mine = p.lines.find((l) => l.account === "inventory" && l.branchId === row.branchId);
            assert.equal(mine?.amount ?? 0, row.stockValue, `branch ${row.branchName}`);
        }
        const codes = p.preflight.warnings.map((w) => w.code);
        assert.ok(codes.includes("UNBATCHED_STOCK"));
        assert.ok(codes.includes("EXCESS_LOTS"));
        const zero = p.preflight.warnings.find((w) => w.code === "ZERO_COST_ITEMS");
        assert.deepEqual(zero.items, [Z.name]);
        const un = p.preflight.warnings.find((w) => w.code === "UNBATCHED_STOCK");
        assert.equal(un.rows, 2);

        // Start gives the unbatched stock opening lots (fillBatchGaps) and the figures do not move.
        const amounts = await zeroAmounts(ctx);
        const res = must(await ctx.api.post("/ledger/start", { confirm: true, amounts, proposalHash: p.proposalHash }, key()), 201);
        assert.equal(res.openingLots.created, 2);
        assert.ok(await StockBatch.exists({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: L._id, batchNumber: /^GOLIVE-/ }));
        const after = must(await ctx.api.get("/reports/period/stock?period=day"), 200);
        const state = await ledgerState(ctx.org._id);
        for (const row of after.onHand.branches) {
            assert.equal(state.net("inventory", row.branchId) / 100, row.stockValue, "the books open at the report's figure");
        }
    });
});

describe("Start: guards", () => {
    test("pending day closes block it (409 LEDGER_PENDING_CLOSES) until they are decided", async () => {
        const ctx = await seedOrg();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const close = must(await mgr.api.post("/day-close", { countedCash: 100, openingCash: 100 }));
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p.preflight.canStart, false);
        assert.equal(p.preflight.blocks[0].code, "LEDGER_PENDING_CLOSES");
        assert.equal(p.preflight.blocks[0].count, 1);

        const res = await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash }, key());
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "LEDGER_PENDING_CLOSES");
        assert.equal((await Organization.findById(ctx.org._id).lean()).ledger, undefined, "nothing was written");

        must(await ctx.api.post(`/day-close/${close.id}/approve`, {}), 200);
        const p2 = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p2.preflight.canStart, true);
        must(await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p2.proposalHash }, key()), 201);
    });

    test("a second Start is 409 LEDGER_STARTED; the same Idempotency-Key replays the first result with 200", async () => {
        const { ctx, hbl } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const k = key();
        const body = { confirm: true, amounts: await zeroAmounts(ctx, [{ accountId: id(hbl), amount: 1000 }]), proposalHash: p.proposalHash };
        const first = must(await ctx.api.post("/ledger/start", body, k), 201);

        const replay = await ctx.api.post("/ledger/start", body, k);
        assert.equal(replay.status, 200);
        assert.equal(replay.body.data.replayed, true);
        assert.equal(replay.body.data.capital, first.capital);
        assert.equal(replay.body.data.startedAt, first.startedAt);
        assert.equal(replay.body.data.openingEntryId, first.openingEntryId);

        const second = await ctx.api.post("/ledger/start", body, key());
        assert.equal(second.status, 409);
        assert.equal(second.body.code, "LEDGER_STARTED");
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, postingKey: "opening" }), 1);
        // The proposal of a started ledger is refused too.
        const again = await ctx.api.get("/ledger/opening-proposal");
        assert.equal(again.status, 409);
        assert.equal(again.body.code, "LEDGER_STARTED");
    });

    test("two Starts at once: exactly one wins", async () => {
        const { ctx } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const body = { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash };
        const results = await Promise.all([1, 2, 3].map(() => ctx.api.post("/ledger/start", body, key())));
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, postingKey: "opening" }), 1);
        assert.equal(await StockBatch.countDocuments({ organizationId: ctx.org._id, batchNumber: /^GOLIVE-/ }), 0);
    });

    test("data moved since the review: 409 PROPOSAL_CHANGED with the fresh proposal, and nothing is written", async () => {
        const { ctx, B1, item } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        await stockIn(ctx, item._id, 1, 100, B1._id); // the figures move
        const res = await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash }, key());
        assert.equal(res.status, 409);
        assert.equal(res.body.code, "PROPOSAL_CHANGED");
        assert.notEqual(res.body.proposal.proposalHash, p.proposalHash);
        assert.equal(res.body.proposal.lines.find((l) => l.account === "inventory" && l.branchId === id(B1)).amount, 1200100);
        const org = await Organization.findById(ctx.org._id).lean();
        assert.equal(org.ledger, undefined);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 0);
        // With the fresh hash it goes through.
        must(await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: res.body.proposal.proposalHash }, key()), 201);
    });

    test("fillBatchGaps runs during Start (legacy stock gets a GOLIVE- lot at the item's cost, before FIFO's oldest lot)", async () => {
        const ctx = await seedOrg();
        const L = await createItem(ctx, { costPrice: 40, sellingPrice: 80 });
        await stockIn(ctx, L._id, 4, 55); // an existing lot (a stock-in also moves the item's cost to 55)
        await Item.collection.updateOne({ _id: new mongoose.Types.ObjectId(L._id) }, { $set: { costPrice: 40 } });
        await Stock.collection.updateOne({ organizationId: ctx.org._id, branchId: ctx.branch._id, itemId: new mongoose.Types.ObjectId(L._id) }, { $set: { quantity: 10 } }); // 6 units with no lot
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p.lines.find((l) => l.account === "inventory").amount, 4 * 55 + 6 * 40);
        const res = must(await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash }, key()), 201);
        assert.equal(res.openingLots.created, 1);
        assert.equal(res.openingLots.value, 240);
        const gap = await StockBatch.findOne({ organizationId: ctx.org._id, itemId: L._id, batchNumber: /^GOLIVE-/ }).lean();
        assert.equal(gap.remainingQuantity, 6);
        assert.equal(gap.costPrice, 40);
        assert.equal(String(gap.createdBy), id(ctx.admin), "created by the starting owner");
        const oldest = await StockBatch.findOne({ organizationId: ctx.org._id, itemId: L._id, batchNumber: { $not: /^GOLIVE-/ } }).lean();
        assert.ok(gap.createdAt < oldest.createdAt, "FIFO takes the legacy stock first");
        assert.equal((await checkLedger({ organizationId: ctx.org._id })).ok, true);
    });

    test("preflight: the turned-off money accounts warning names them with their branch", async () => {
        const { ctx } = await workedExample();
        const old = must(await ctx.api.post("/money-accounts", { name: "Old bank", moneyKind: "bank", branchId: null }));
        must(await ctx.api.delete(`/money-accounts/${old._id}`, {}), 200);
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const w = p.preflight.warnings.find((x) => x.code === "INACTIVE_MONEY_ACCOUNTS");
        assert.equal(w.count, 1);
        assert.deepEqual(w.accounts, [{ name: "Old bank", branchName: null }]);
    });

    test("amounts: negative, unknown, inactive, duplicate and non-money accounts are refused and nothing starts", async () => {
        const { ctx, hbl } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const old = must(await ctx.api.post("/money-accounts", { name: "Old", moneyKind: "bank", branchId: null }));
        must(await ctx.api.delete(`/money-accounts/${old._id}`, {}), 200);
        const chart = await mongoose.model("Account").findOne({ organizationId: ctx.org._id, systemKey: "ar" }).lean();
        const post = (amounts, extra = {}) => ctx.api.post("/ledger/start", { confirm: true, amounts, proposalHash: p.proposalHash, ...extra }, key());

        let res = await post([{ accountId: id(hbl), amount: -1 }]);
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "VALIDATION_ERROR");
        assert.ok(res.body.errors["amounts.0.amount"]);
        for (const bad of [
            [{ accountId: new mongoose.Types.ObjectId().toString(), amount: 1 }],
            [{ accountId: id(old), amount: 1 }],
            [{ accountId: id(chart), amount: 1 }],
            [{ accountId: id(hbl), amount: 1 }, { accountId: id(hbl), amount: 2 }],
            [{ accountId: id(hbl), amount: 1.234 }],
        ]) {
            res = await post(bad);
            assert.equal(res.status, 400, JSON.stringify(bad));
            assert.equal(res.body.code, "BUSINESS_RULE");
            assert.ok(res.body.errors.amounts);
        }
        res = await post([], { confirm: false });
        assert.equal(res.status, 400);
        res = await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash });
        assert.equal(res.status, 400, "the Idempotency-Key is required");
        assert.equal((await Organization.findById(ctx.org._id).lean()).ledger, undefined);
    });

    test("only the owner: managers and cashiers get 403 on all three endpoints", async () => {
        const ctx = await seedOrg();
        const mgr = await staffUser(ctx, "manager", ctx.branch._id);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        for (const who of [mgr, cashier]) {
            assert.equal((await who.api.get("/ledger/status")).status, 403);
            assert.equal((await who.api.get("/ledger/opening-proposal")).status, 403);
            assert.equal((await who.api.post("/ledger/start", { confirm: true, amounts: [], proposalHash: "x".repeat(20) }, key())).status, 403);
        }
        assert.equal((await Organization.findById(ctx.org._id).lean()).ledger, undefined);
    });

    test("an empty business starts: no opening entry, and events post afterwards", async () => {
        const ctx = await seedOrg();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p.lines.length, 0);
        assert.equal(p.ownerCapital.amount, 0);
        const res = must(await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash }, key()), 201);
        assert.equal(res.openingEntryId, null);
        assert.equal(res.capital, 0);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id }), 0);
        assert.equal(must(await ctx.api.get("/ledger/status"), 200).started, true);
        const item = await createItem(ctx, { costPrice: 10, sellingPrice: 20 });
        await stockIn(ctx, item._id, 5, 10);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "stock_in" }), 1);
    });
});

describe("opening drawer prefill", () => {
    test("prefilled from the latest APPROVED close's leftInDrawer; a close without it asks the owner to type", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx, "Gulshan");
        must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: "2026-12-10", countedCash: 900, leftInDrawer: 300, openingCash: 900 }));
        must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: "2026-12-12", countedCash: 800, leftInDrawer: 500, openingCash: 800 }));
        must(await ctx.api.post("/day-close", { branchId: id(B2), date: "2026-12-12", countedCash: 800, openingCash: 800 }));
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const d1 = p.typedAccounts.find((a) => a.isDrawer && a.branchId === id(ctx.branch));
        const d2 = p.typedAccounts.find((a) => a.isDrawer && a.branchId === id(B2));
        assert.equal(d1.amount, 500);
        assert.equal(d1.prefilled, true);
        assert.match(d1.source, /2026-12-12/);
        assert.equal(d2.amount, null);
        assert.equal(d2.required, true);
        assert.equal(d1.required, false);
        assert.equal(d2.prefilled, false);
        assert.match(d2.source, /did not record/);
        assert.equal(p.ownerCapital.amount, 500, "the prefilled cash is in the capital");
    });
});

describe("the go-live race: no event is lost between the snapshot and the start", () => {
    const hashOf = async (ctx) => (await buildProposal(ctx.org._id)).proposalHash;

    test("events that post between phase 1 and phase 2 are not counted twice", async () => {
        const { ctx, B1, item } = await workedExample();
        const customer = must(await ctx.api.post("/customers", { branchId: id(B1), name: "Late", openingBalance: 0 }));
        const proposalHash = await hashOf(ctx);
        await startForOwner({
            organizationId: ctx.org._id, userId: ctx.admin._id, amounts: await zeroAmounts(ctx), proposalHash, idempotencyKey: "race-1", drain: 0,
            beforeOpening: async () => {
                // The ledger is on (phase 1 committed): these post themselves.
                must(await ctx.api.post("/sales", { branchId: id(B1), paymentType: "cash", amountPaid: 300, items: [{ itemId: item._id, quantity: 2, sellingPrice: 150 }] }));
                must(await ctx.api.post("/sales", { branchId: id(B1), paymentType: "credit", customerId: customer._id, amountPaid: 0, items: [{ itemId: item._id, quantity: 3, sellingPrice: 150 }] }));
                must(await ctx.api.post("/stock/add", { itemId: item._id, branchId: id(B1), quantity: 10, costPrice: 100 }));
            },
        });
        assert.ok(await JournalEntry.exists({ organizationId: ctx.org._id, sourceType: "sale" }));
        await assertLedgerInvariants(ctx.org._id, { branchIds: [B1._id] });
        const checked = await checkLedger({ organizationId: ctx.org._id });
        assert.equal(checked.ok, true, JSON.stringify(checked.checks.filter((c) => !c.ok)));
    });

    test("a transaction that began before phase 1 and commits before the snapshot is taken into the opening", async () => {
        const { ctx, B1, item } = await workedExample();
        const proposalHash = await hashOf(ctx);

        // A straggler: a stock-in transaction that read its snapshot BEFORE Start
        // committed (so it sees no ledger and posts nothing), and is still open.
        const session = await mongoose.startSession();
        session.startTransaction();
        await addStockInSession({ organizationId: ctx.org._id, userId: ctx.admin._id, itemId: item._id, branchId: B1._id, quantity: 7, costPrice: 100 }, session);

        let committedDuringDrain = false;
        await startForOwner({
            organizationId: ctx.org._id, userId: ctx.admin._id, amounts: await zeroAmounts(ctx), proposalHash, idempotencyKey: "race-2", drain: 0,
            beforeOpening: async () => {
                await session.commitTransaction(); // lands in the drain window, before the opening snapshot
                await session.endSession();
                committedDuringDrain = true;
            },
        });
        assert.equal(committedDuringDrain, true);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "stock_in" }), 0, "the straggler posted nothing itself");
        // The opening took its 700 of stock in, so the books still equal the lots.
        const checked = await checkLedger({ organizationId: ctx.org._id });
        assert.equal(checked.ok, true, JSON.stringify(checked.checks.filter((c) => !c.ok)));
        const state = await ledgerState(ctx.org._id);
        assert.equal(state.net("inventory", B1._id), (1200000 + 700) * 100);
    });

    test("a close between the phases posts nothing until the opening exists; the next sweep posts it", async () => {
        const { ctx, B1 } = await workedExample();
        const proposalHash = await hashOf(ctx);
        let closeId;
        await startForOwner({
            organizationId: ctx.org._id, userId: ctx.admin._id,
            amounts: await zeroAmounts(ctx), proposalHash, idempotencyKey: "race-3", drain: 0,
            beforeOpening: async () => {
                closeId = must(await ctx.api.post("/day-close", { branchId: id(B1), countedCash: 100, leftInDrawer: 40, openingCash: 100 })).id;
                assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "day_close" }), 0, "waiting for the opening");
            },
        });
        const { postApprovedCloses } = await import("../src/services/ledger/dayCloseHooks.js");
        const sweep = await postApprovedCloses(null, ctx.org._id, B1._id);
        assert.equal(sweep.posted, 1);
        assert.ok(await JournalEntry.exists({ postingKey: `dclose:${closeId}` }));
    });
});

describe("Start survives a crash between the phases", () => {
    test("the ledger is on with openingPending; events still post; Start again finishes the opening", async () => {
        const { ctx, B1, item } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        await assert.rejects(startForOwner({
            organizationId: ctx.org._id, userId: ctx.admin._id, amounts: await zeroAmounts(ctx), proposalHash: p.proposalHash, idempotencyKey: "crash-1", drain: 0,
            beforeOpening: async () => { throw new Error("the function was killed"); },
        }), /killed/);

        const status = must(await ctx.api.get("/ledger/status"), 200);
        assert.equal(status.started, true);
        assert.equal(status.openingPending, true);
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, postingKey: "opening" }), 0);

        // The ledger is on, so a sale posts itself even now.
        must(await ctx.api.post("/sales", { branchId: id(B1), paymentType: "cash", amountPaid: 150, items: [{ itemId: item._id, quantity: 1, sellingPrice: 150 }] }));
        assert.equal(await JournalEntry.countDocuments({ organizationId: ctx.org._id, sourceType: "sale" }), 1);

        // The proposal can still be read, and Start (any key) resumes.
        const again = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(again.openingPending, true);
        const done = must(await ctx.api.post("/ledger/start", { confirm: true, amounts: await zeroAmounts(ctx), proposalHash: again.proposalHash }, key()), 201);
        assert.equal(done.resumed, true);
        assert.equal(must(await ctx.api.get("/ledger/status"), 200).openingPending, false);
        const checked = await checkLedger({ organizationId: ctx.org._id });
        assert.equal(checked.ok, true, JSON.stringify(checked.checks.filter((c) => !c.ok)));
        // A second finish is refused.
        assert.equal((await ctx.api.post("/ledger/start", { confirm: true, amounts: [], proposalHash: again.proposalHash }, key())).status, 409);
    });
});

describe("Start: a blank amount is never silently 0 (item 9)", () => {
    const post = (ctx, amounts, hash, k = key()) => ctx.api.post("/ledger/start", { confirm: true, amounts, proposalHash: hash }, k);
    const notStarted = async (ctx) => assert.equal((await Organization.findById(ctx.org._id).lean()).ledger, undefined, "nothing was written");

    test("the proposal lists every account with its branch and a null amount, and the hash ignores amounts", async () => {
        const { ctx, B2 } = await workedExample();
        const p1 = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p1.typedAccounts.length, 5);
        for (const a of p1.typedAccounts) {
            assert.ok(a.name);
            assert.strictEqual(a.amount, null);
            assert.equal(a.required, true);
        }
        assert.equal(p1.typedAccounts.find((a) => a.name === "JazzCash").branchName, "Gulshan");
        assert.equal(p1.typedAccounts.find((a) => a.isCashWithOwner).branchName, null);
        assert.equal(p1.typedAccounts.find((a) => a.isDrawer && a.branchId === id(B2)).branchName, "Gulshan");
        const p2 = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        assert.equal(p1.proposalHash, p2.proposalHash, "unchanged and stable");
        assert.equal(p1.ownerCapital.amount, 1870000, "null counts as 0 in the capital figure");
    });

    test("null, blank, text and a missing amount are refused with a clear message on the row", async () => {
        const { ctx, hbl } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        for (const bad of [null, "", "  ", "abc", undefined]) {
            const res = await post(ctx, [{ accountId: id(hbl), amount: bad }], p.proposalHash);
            assert.equal(res.status, 400, `amount ${JSON.stringify(bad)}`);
            assert.equal(res.body.code, "VALIDATION_ERROR");
            assert.match(res.body.errors["amounts.0.amount"], /Type an amount/);
        }
        await notStarted(ctx);
    });

    test("an account left out of the amounts is refused (400 BUSINESS_RULE) and names what is missing", async () => {
        const { ctx, hbl, jazz } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        let res = await post(ctx, [], p.proposalHash);
        assert.equal(res.status, 400);
        assert.equal(res.body.code, "BUSINESS_RULE");
        assert.ok(res.body.errors.amounts);
        assert.equal(res.body.missing.length, 5);

        const some = await zeroAmounts(ctx, [{ accountId: id(hbl), amount: 5 }]);
        const without = some.filter((a) => a.accountId !== id(jazz));
        res = await post(ctx, without, p.proposalHash);
        assert.equal(res.status, 400);
        assert.deepEqual(res.body.missing.map((m) => m.name), ["JazzCash"]);
        assert.equal(res.body.missing[0].branchName, "Gulshan");
        assert.match(res.body.message, /JazzCash \(Gulshan\)/);
        await notStarted(ctx);
    });

    test("an explicit 0 is accepted and every typed amount lands in the books", async () => {
        const { ctx, hbl, jazz } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const amounts = await zeroAmounts(ctx, [{ accountId: id(hbl), amount: 2500 }]);
        assert.equal(amounts.find((a) => a.accountId === id(jazz)).amount, 0);
        const data = must(await post(ctx, amounts, p.proposalHash), 201);
        assert.equal(data.capital, 1870000 + 2500);
    });

    test("a drawer prefilled from a day close is not required; the other accounts still are", async () => {
        const ctx = await seedOrg();
        must(await ctx.api.post("/day-close", { branchId: id(ctx.branch), date: "2026-12-12", countedCash: 800, leftInDrawer: 500, openingCash: 800 }));
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const drawer = p.typedAccounts.find((a) => a.isDrawer);
        const cwo = p.typedAccounts.find((a) => a.isCashWithOwner);
        assert.equal(drawer.amount, 500);
        assert.equal(drawer.required, false);
        let res = await post(ctx, [], p.proposalHash);
        assert.equal(res.status, 400);
        assert.deepEqual(res.body.missing.map((m) => m.accountId), [cwo.accountId]);
        // Sending the prefilled number back as typed keeps it.
        const data = must(await post(ctx, [{ accountId: drawer.accountId, amount: 500 }, { accountId: cwo.accountId, amount: 0 }], p.proposalHash), 201);
        assert.equal(data.capital, 500);
    });

    test("Idempotency-Key unchanged: same key replays 200, header still required", async () => {
        const { ctx } = await workedExample();
        const p = must(await ctx.api.get("/ledger/opening-proposal"), 200);
        const amounts = await zeroAmounts(ctx);
        const k = key();
        const first = must(await post(ctx, amounts, p.proposalHash, k), 201);
        const replay = await post(ctx, amounts, p.proposalHash, k);
        assert.equal(replay.status, 200);
        assert.equal(replay.body.data.openingEntryId, first.openingEntryId);
        const none = await ctx.api.post("/ledger/start", { confirm: true, amounts, proposalHash: p.proposalHash });
        assert.equal(none.status, 400, "the Idempotency-Key header is still required");
    });
});
