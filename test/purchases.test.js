// Phase 13: purchase bills (plans/purchase-bills.md). A bill must leave exactly
// what the same lines through POST /stock/add leave, in one step, and its undo
// must take exactly that back.
process.env.LEDGER_STRICT = "1";
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem } from "./helpers.js";
import { assertLedgerInvariants, ledgerState } from "./ledgerInvariant.js";
import { startLedger } from "../src/services/ledger/startLedger.js";
import { runChecksSection, SECTIONS } from "../src/services/ledger/checks.js";
import { checkLedger } from "../src/services/ledger/consistency.js";
import { postMany } from "../src/services/ledger/postingService.js";
import { repostMissing } from "../src/services/ledger/repost.js";
import { runInTransaction } from "../src/utils/transaction.js";
import { addDays, addMonthsToFirst, todayLocal } from "../src/utils/period.js";

// The real commands sent to MongoDB, commits included.
const connect = mongoose.connect;
mongoose.connect = (uri, options) => connect.call(mongoose, uri, { ...options, monitorCommands: true });

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => String(x?._id ?? x);
let n = 0;
const key = () => ({ "Idempotency-Key": `bill-${Date.now()}-${++n}` });
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const refused = (res, status, code, field) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code);
    if (field) assert.deepEqual(Object.keys(res.body.errors ?? {}), [].concat(field));
    return res.body;
};
const pause = (ms = 15) => new Promise((r) => { setTimeout(r, ms); });

async function commandsOf(fn) {
    const seen = [];
    const client = mongoose.connection.getClient();
    const listen = (e) => { if (!/^(hello|ping|endSessions)$/.test(e.commandName)) seen.push(e.commandName); };
    client.on("commandStarted", listen);
    try { await fn(); } finally { client.off("commandStarted", listen); }
    return seen;
}

/** A shop with the books started, a supplier owed 500, a bank account and three products. */
async function shop({ books = true, startedAgoMs = 3600 * 1000 } = {}) {
    const ctx = await seedOrg();
    if (books) {
        await startLedger({
            organizationId: ctx.org._id, userId: ctx.admin._id, now: new Date(Date.now() - startedAgoMs),
            openingLines: [
                { account: "cash_with_owner", branchId: null, debit: 1, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
            ],
        });
    }
    const supplier = ok(await ctx.api.post("/suppliers", { name: "Ali Traders", openingBalance: 500 }), 201);
    const bank = ok(await ctx.api.post("/money-accounts", { name: "HBL", moneyKind: "bank", branchId: null }), 201);
    const items = [
        await createItem(ctx, { name: "Soap", unit: "piece", costPrice: 100, sellingPrice: 150 }),
        await createItem(ctx, { name: "Sugar", unit: "kg", costPrice: 140, sellingPrice: 160 }),
        await createItem(ctx, { name: "Oil", unit: "litre", costPrice: 33.33, sellingPrice: 50 }),
    ];
    return { ctx, supplier, bank, items };
}
// 1000 + 49.98 + 33.50 = 1083.48. For the paisa between the books and the supplier see its own test.
const threeLines = (s) => [
    { itemId: id(s.items[0]), quantity: 10, costPrice: 100 },
    { itemId: id(s.items[1]), quantity: 2.5, costPrice: 19.992 },
    { itemId: id(s.items[2]), quantity: 1.005, costPrice: 33.33 },
];
const billBody = (s, extra = {}) => ({
    branchId: id(s.ctx.branch), supplierId: id(s.supplier), lines: threeLines(s), ...extra,
});
const save = (s, extra = {}, headers = {}, api = s.ctx.api) => api.post("/purchases", billBody(s, extra), headers);
const bill = async (s, extra) => ok(await save(s, extra), 201).purchase;
const undo = (s, b, headers = {}, reason = "Wrong bill") => s.ctx.api.post(`/purchases/${id(b)}/reverse`, { reason }, headers);
const undoLot = (s, batchId, body = {}, headers = {}) => s.ctx.api.post(`/stock/batches/${batchId}/reverse`, { reason: "Typed wrong", ...body }, headers);
const open = async (s, b) => ok(await s.ctx.api.get(`/purchases/${id(b)}`));
const owed = async (s) => (await M("Supplier").findById(id(s.supplier)).lean()).currentBalance;
const onHand = async (s, item) => (await M("Stock").findOne({ itemId: id(item), branchId: id(s.ctx.branch) }).lean())?.quantity ?? 0;
const sell = async (s, item, quantity, price = 200) => ok(await s.ctx.api.post("/sales", {
    branchId: id(s.ctx.branch), paymentType: "cash", amountPaid: quantity * price, items: [{ itemId: id(item), quantity, sellingPrice: price }],
}), 201);
const counts = async (s) => Object.fromEntries(await Promise.all(
    ["Purchase", "Stock", "StockBatch", "StockMovement", "SupplierLedger", "JournalEntry", "DayCloseChange"]
        .map(async (m) => [m, await M(m).countDocuments({ organizationId: s.ctx.org._id })])));

async function booksAgree(s) {
    const organizationId = s.ctx.org._id;
    await assertLedgerInvariants(organizationId);
    const r = await repostMissing({ organizationId, dryRun: true });
    assert.deepEqual([r.missing, r.drift, r.ruleErrors], [[], [], []]);
    assert.equal((await checkLedger({ organizationId })).ok, true);
}

/** Everything a stock in writes, with ids as names, without times, for comparing two shops. */
async function everything(s) {
    const organizationId = s.ctx.org._id;
    const names = new Map([[id(organizationId), "org"], [id(s.ctx.branch), "branch"], [id(s.ctx.admin), "owner"]]);
    for (const m of ["Item", "Supplier", "Account"]) {
        for (const d of await M(m).find({ organizationId }).lean()) names.set(id(d), `${m} ${d.systemKey?.replace(/[0-9a-f]{24}/, "x") ?? d.name}`);
    }
    const lots = await M("StockBatch").find({ organizationId }).sort({ _id: 1 }).lean();
    lots.forEach((l, i) => names.set(id(l), `lot ${i}`));
    const skip = new Set(["_id", "id", "purchaseId", "batchNumber", "createdAt", "updatedAt", "date", "closeId", "clientRequestId", "clientRequestHash"]);
    const clean = (v, k) => {
        if (v instanceof Date) return "date";
        if (v?._bsontype === "ObjectId") return names.get(String(v)) ?? "an id";
        if (Array.isArray(v)) return v.map((x) => clean(x));
        if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([x]) => !skip.has(x)).map(([x, y]) => [x, clean(y, x)]));
        return k === "postingKey" ? String(v).replace(/[0-9a-f]{24}/, (x) => names.get(x)) : v;
    };
    const out = {};
    for (const m of ["Stock", "StockBatch", "StockMovement", "Item", "Supplier", "SupplierLedger", "JournalEntry", "DayCloseChange"]) {
        out[m] = clean(await M(m).find({ organizationId }).sort({ _id: 1 }).lean());
    }
    out.day = ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`));
    delete out.day.branchId;
    out.dues = ok(await s.ctx.api.get("/reports/period/supplier-dues")).totalOwed;
    out.stock = ok(await s.ctx.api.get("/reports/period/stock?period=month")).movements.total;
    out.accounts = [...(await ledgerState(organizationId)).byAccount].map(([k, v]) => [names.get(k) ?? k, [...v].map(([b, x]) => [names.get(b) ?? b, x])]);
    return JSON.parse(JSON.stringify(out).replace(/drawer:[0-9a-f]{24}/g, "drawer"));
}

describe("a bill leaves what the same lines through /stock/add leave", () => {
    /** The app splits the paid amount over the lines itself for /stock/add. */
    async function byLine(s, { lines, supplierId, note, paidFromAccountId }, parts) {
        const answers = [];
        for (const [i, line] of lines.entries()) {
            answers.push(ok(await s.ctx.api.post("/stock/add", {
                ...line, branchId: id(s.ctx.branch), ...(note ? { note } : {}),
                ...(supplierId ? { supplierId, paidAmount: parts[i] } : {}),
                ...(paidFromAccountId && (!supplierId || parts[i] > 0) ? { paidFromAccountId } : {}),
            }), 201));
        }
        return answers;
    }
    const cases = {
        "nothing paid": { parts: [0, 0, 0] },
        "paid in part, across two lines to the paisa": { paid: 1020.37, parts: [1000, 20.37, 0] },
        "paid in full, fractional quantities": { paid: 1083.48, parts: [1000, 49.98, 33.5] },
        "paid from a bank account": { paid: 1010.01, parts: [1000, 10.01, 0], bank: true },
        "no supplier": { supplier: false },
        "no supplier, from a bank account": { supplier: false, bank: true },
        "after today's close": { paid: 1000.5, parts: [1000, 0.5, 0], closed: true },
        "after today's close, from a bank account": { paid: 1000.5, parts: [1000, 0.5, 0], closed: true, bank: true },
        "new selling prices and a note": { parts: [0, 0, 0], note: "came late", selling: true },
    };
    for (const [name, c] of Object.entries(cases)) {
        test(name, async () => {
            const [one, many] = [await shop(), await shop()];
            const answers = [];
            for (const [s, way] of [[one, "bill"], [many, "lines"]]) {
                // An older lot at another price, so FIFO has something to go through first
                ok(await s.ctx.api.post("/stock/add", { itemId: id(s.items[1]), branchId: id(s.ctx.branch), quantity: 0.3, costPrice: 12.34 }), 201);
                if (c.closed) ok(await s.ctx.api.post("/day-close", { branchId: id(s.ctx.branch), countedCash: 0, openingCash: 0 }), 201);
                const lines = threeLines(s).map((l, i) => (c.selling ? { ...l, sellingPrice: 170 + i } : l));
                const body = {
                    lines, ...(c.supplier === false ? { supplierId: undefined } : { supplierId: id(s.supplier) }),
                    ...(c.bank ? { paidFromAccountId: id(s.bank) } : {}), ...(c.note ? { note: c.note } : {}),
                };
                if (way === "bill") answers.push(ok(await save(s, { ...body, ...(c.paid ? { paidAmount: c.paid } : {}) }), 201));
                else answers.push(await byLine(s, body, c.parts));
            }
            assert.deepEqual(await everything(one), await everything(many));
            const [bills, singles] = answers;
            const last = singles.at(-1).supplier;
            assert.equal(bills.supplier?.currentBalance, last?.currentBalance);
            assert.equal(Boolean(bills.supplier?.afterDayClose), singles.some((x) => x.supplier?.afterDayClose));
            assert.equal(Boolean(bills.supplier?.afterDayClose), Boolean(c.closed));
            assert.deepEqual(bills.purchase.lines.map((l) => l.paid), c.parts ?? [0, 0, 0]);

            // FIFO: the same sale takes from the same lots at the same cost.
            const sales = [];
            for (const s of [one, many]) sales.push((await sell(s, s.items[1], 1)).items[0]);
            const lot = (l) => [l.costPriceAtSale, l.batchAllocations.map((b) => [b.quantity, b.costPrice])];
            assert.deepEqual(lot(sales[0]), lot(sales[1]));
            assert.deepEqual(sales[0].batchAllocations.map((b) => b.quantity), [0.3, 0.7]);
            assert.deepEqual(await everything(one), await everything(many));
            for (const s of [one, many]) await booksAgree(s);
        });
    }

    test("2.5 kg at 19.99: the supplier row and the books have the same amount, as through /stock/add", async () => {
        const [one, many] = [await shop(), await shop()];
        const lines = (s) => [1, 2].map((i) => ({ itemId: id(s.items[i]), quantity: 2.5, costPrice: 19.99 }));
        ok(await save(one, { lines: lines(one), paidAmount: 60 }), 201);
        await byLine(many, { lines: lines(many), supplierId: id(many.supplier) }, [49.98, 10.02]);
        const a = await everything(one);
        assert.deepEqual(a, await everything(many));
        assert.deepEqual(a.SupplierLedger.filter((r) => r.type === "purchase").map((r) => r.amount), [49.98, 49.98]);
        assert.deepEqual(a.JournalEntry.filter((e) => e.sourceType === "stock_in").map((e) => e.lines[0].debit), [49.98, 49.98]);
    });
});

describe("POST /purchases", () => {
    test("the answer, the notes, the list and the bill itself", async () => {
        const s = await shop();
        const body = { billNumber: " INV-4521 ", billDate: todayLocal(), note: "two boxes wet", paidAmount: 1020, paidFromAccountId: id(s.bank) };
        const res = await save(s, body);
        const d = ok(res, 201);
        assert.equal(res.body.replayed, false);
        assert.deepEqual(d.supplier, { id: id(s.supplier), name: "Ali Traders", currentBalance: 563.48 });
        const { _id, createdAt, lines, ...rest } = d.purchase;
        const person = { _id: id(s.ctx.admin), firstName: "Owner", lastName: "Test" };
        assert.deepEqual(rest, {
            billNumber: "INV-4521", billDate: todayLocal(), branch: { _id: id(s.ctx.branch), name: "Main Branch" }, lineCount: 3,
            total: 1083.48, reversedValue: 0, undone: false, supplier: { _id: id(s.supplier), name: "Ali Traders" }, paidAmount: 1020,
            paidFromAccountId: id(s.bank), note: "two boxes wet", createdBy: person, undo: null,
        });
        const lots = await M("StockBatch").find({ purchaseId: _id }).sort({ _id: 1 }).lean();
        assert.deepEqual(lines, [
            { itemId: id(s.items[0]), name: "Soap", unit: "piece", quantity: 10, costPrice: 100, amount: 1000, batchId: id(lots[0]), paid: 1000, left: 10, reversedQuantity: 0 },
            { itemId: id(s.items[1]), name: "Sugar", unit: "kg", quantity: 2.5, costPrice: 19.992, amount: 49.98, batchId: id(lots[1]), paid: 20, left: 2.5, reversedQuantity: 0 },
            { itemId: id(s.items[2]), name: "Oil", unit: "litre", quantity: 1.005, costPrice: 33.33, amount: 33.5, batchId: id(lots[2]), paid: 0, left: 1.005, reversedQuantity: 0 },
        ]);
        assert.deepEqual(await open(s, _id), d.purchase);
        assert.doesNotMatch(JSON.stringify(res.body), /clientRequest/);

        const rows = await M("SupplierLedger").find({ purchaseId: _id }).sort({ _id: 1 }).lean();
        assert.deepEqual(rows.map((r) => [r.type, r.note]), [
            ["purchase", "Bill INV-4521: 10 × Soap @ 100"], ["payment", "Paid at stock in"],
            ["purchase", "Bill INV-4521: 2.5 × Sugar @ 19.99"], ["payment", "Paid at stock in"],
            ["purchase", "Bill INV-4521: 1.005 × Oil @ 33.33"],
        ]);
        assert.ok(rows.every((r) => r.createdAt.toISOString() === createdAt));
        assert.ok(lots.every((l) => l.note === "Bill INV-4521: two boxes wet" && l.createdAt.toISOString() === createdAt));
        assert.equal(new Set(lots.map((l) => l.batchNumber)).size, 3);

        const list = await s.ctx.api.get("/purchases");
        const { paidFromAccountId, note, createdBy, undo: u, lines: l, ...row } = d.purchase;
        assert.deepEqual(ok(list), [row]);
        assert.deepEqual(list.body.pagination, { page: 1, limit: 20, hasMore: false });
    });

    test("the smallest bill: no supplier, number, date or note", async () => {
        const s = await shop();
        const d = ok(await save(s, { supplierId: "", billNumber: "", billDate: null, note: "", paidFromAccountId: "", lines: [threeLines(s)[0]] }), 201);
        assert.equal(d.supplier, null);
        assert.deepEqual([d.purchase.billNumber, d.purchase.billDate, d.purchase.note, d.purchase.supplier, d.purchase.paidAmount], [null, null, null, null, 0]);
        const lot = await M("StockBatch").findById(d.purchase.lines[0].batchId).lean();
        assert.equal(lot.note, null);
        await booksAgree(s);
    });

    test("a wrong line 7 saves nothing at all", async () => {
        const s = await shop();
        const lines = [];
        for (let i = 0; i < 9; i += 1) lines.push({ itemId: id(await createItem(s.ctx, { unit: i === 6 ? "piece" : "kg" })), quantity: 1.5, costPrice: 10, sellingPrice: 99 });
        const was = await counts(s);
        refused(await save(s, { lines, paidAmount: 50 }), 400, "BUSINESS_RULE", "lines.6.quantity");

        // Also when everything was written and the very last write fails.
        lines[6].quantity = 2;
        const real = M("Purchase").create;
        const quiet = console.error;
        M("Purchase").create = async () => { throw new Error("disk full (test)"); };
        console.error = () => {};
        try { assert.equal((await save(s, { lines, paidAmount: 50 })).status, 500); } finally { M("Purchase").create = real; console.error = quiet; }
        assert.deepEqual(await counts(s), was);
        assert.equal(await owed(s), 500);
        assert.equal((await M("Item").findById(lines[0].itemId).lean()).sellingPrice, 150);
        ok(await save(s, { lines, paidAmount: 50 }), 201);
    });

    test("what is refused, and on which field", async () => {
        const s = await shop();
        const [a, b, c] = threeLines(s);
        const off = await createItem(s.ctx);
        ok(await s.ctx.api.delete(`/items/${id(off)}`));
        const dead = ok(await s.ctx.api.post("/suppliers", { name: "Gone" }), 201);
        ok(await s.ctx.api.delete(`/suppliers/${id(dead)}`));
        const other = await shop();
        const was = await counts(s);
        const V = "VALIDATION_ERROR";
        const R = "BUSINESS_RULE";
        const many = Array.from({ length: 101 }, () => ({ ...a, itemId: id(new mongoose.Types.ObjectId()) }));
        for (const [extra, code, field] of [
            [{ lines: [] }, V, "lines"],
            [{ lines: many }, V, "lines"],
            [{ lines: undefined }, V, "lines"],
            [{ lines: [a, b, { ...c, quantity: 0 }] }, V, "lines.2.quantity"],
            [{ lines: [a, { ...b, quantity: 1.2345 }, { ...c, costPrice: -1 }] }, V, ["lines.1.quantity", "lines.2.costPrice"]],
            [{ lines: [{ ...a, costPrice: undefined }] }, V, "lines.0.costPrice"],
            [{ branchId: undefined }, V, "branchId"],
            [{ billNumber: "9".repeat(51) }, V, "billNumber"],
            [{ note: "n".repeat(501) }, V, "note"],
            [{ billDate: addDays(todayLocal(), 1) }, V, "billDate"],
            [{ billDate: "2026-02-30" }, V, "billDate"],
            [{ billDate: "3 Dec 2026" }, V, "billDate"],
            [{ lines: [a, b, { ...c, itemId: a.itemId.toUpperCase() }] }, R, "lines.2.itemId"],
            [{ lines: [a, { ...b, itemId: id(off) }] }, R, "lines.1.itemId"],
            [{ lines: [{ ...a, itemId: id(other.items[0]) }] }, R, "lines.0.itemId"],
            [{ lines: [b, { ...a, quantity: 1.5 }] }, R, "lines.1.quantity"],
            [{ lines: [a, { ...b, batchNumber: "gapfill-9" }] }, R, "lines.1.batchNumber"],
            [{ supplierId: id(dead) }, R, "supplierId"],
            [{ supplierId: id(other.supplier) }, R, "supplierId"],
            [{ paidAmount: 1083.49 }, R, "paidAmount"],
            [{ supplierId: null, paidAmount: 5 }, R, "paidAmount"],
            [{ paidAmount: 5, paidFromAccountId: id(other.bank) }, R, "paidFromAccountId"],
            [{ branchId: id(other.ctx.branch) }, R, "branchId"],
        ]) refused(await save(s, extra), 400, code, field);
        assert.deepEqual(await counts(s), was);
        ok(await save(s, { paidAmount: 1083.48 }), 201);
    });

    test("100 lines are allowed, each lot has its own number and the body fits", async () => {
        const s = await shop({ books: false });
        const lines = [];
        const docs = await M("Item").insertMany(Array.from({ length: 100 }, (_, i) => ({
            organizationId: s.ctx.org._id, categoryId: s.ctx.category._id, name: `P${i}`, unit: "kg", costPrice: 5, sellingPrice: 9,
        })));
        for (const d of docs) lines.push({ itemId: id(d), quantity: 1.125, costPrice: 1234.56, sellingPrice: 1500.5, batchNumber: "" });
        assert.ok(JSON.stringify(billBody(s, { lines, note: "ن".repeat(500) })).length < 50_000);
        const b = await bill(s, { lines, note: "ن".repeat(500) });
        assert.equal(b.lineCount, 100);
        assert.equal((await M("StockBatch").distinct("batchNumber", { purchaseId: b._id })).length, 100);
        const page = async (p) => ok(await s.ctx.api.get(`/stock/movements?limit=50&page=${p}`)).map((m) => m._id);
        assert.equal(new Set([...await page(1), ...await page(2)]).size, 100, "history pages do not repeat rows");
    });

    describe("Idempotency-Key", () => {
        test("the same details again: the same bill; other details: refused with the first total", async () => {
            const s = await shop();
            const k = key();
            const first = ok(await save(s, { billNumber: "77", paidAmount: 5 }, k), 201);
            // The number is now "already entered": a replay must not warn about itself.
            for (const extra of [{}, { confirmDuplicate: true }, { note: " " }]) {
                const res = await save(s, { billNumber: "77", paidAmount: 5, ...extra }, k);
                assert.equal(ok(res).purchase._id, first.purchase._id);
                assert.equal(res.body.replayed, true);
                assert.equal(res.body.data.supplier.currentBalance, first.supplier.currentBalance);
            }
            const [a, b, c] = threeLines(s);
            for (const extra of [
                { paidAmount: 6 }, { paidAmount: undefined }, { billNumber: "78" }, { billDate: todayLocal() }, { note: "x" }, { supplierId: null, paidAmount: undefined },
                { lines: [a, b] }, { lines: [b, a, c] }, { lines: [{ ...a, quantity: 11 }, b, c] }, { lines: [{ ...a, sellingPrice: 1 }, b, c] }, { lines: [{ ...a, batchNumber: "L" }, b, c] },
            ]) {
                const body = refused(await save(s, { billNumber: "77", paidAmount: 5, ...extra }, k), 409, "IDEMPOTENCY_KEY_REUSED");
                assert.deepEqual(body.data.saved, { _id: first.purchase._id, amount: 1083.48, createdAt: first.purchase.createdAt });
            }
            assert.equal(await M("Purchase").countDocuments({ organizationId: s.ctx.org._id }), 1);
            await booksAgree(s);
        });

        test("three at once with one key: one bill, no duplicate warning, with and without the key index", async () => {
            const index = "organizationId_1_clientRequestId_1";
            for (const indexed of [true, false]) {
                if (!indexed) await M("Purchase").collection.dropIndex(index);
                for (let i = 0; i < 4; i += 1) {
                    const s = await shop();
                    const k = key();
                    const all = await Promise.all([1, 2, 3].map(() => save(s, { billNumber: "9001" }, k)));
                    assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 201], JSON.stringify(all.map((r) => r.body.message)));
                    assert.equal(new Set(all.map((r) => r.body.data.purchase._id)).size, 1);
                    assert.equal(await owed(s), 1583.48);
                    assert.equal(await onHand(s, s.items[0]), 10);
                }
            }
            await M("Purchase").syncIndexes();
        });

        test("a bill and /stock/add with one key are two different forms: both are saved, each replays itself", async () => {
            const s = await shop();
            const k = key();
            const line = { ...threeLines(s)[0], branchId: id(s.ctx.branch), supplierId: id(s.supplier) };
            const b = ok(await save(s, {}, k), 201).purchase;
            const lot = ok(await s.ctx.api.post("/stock/add", line, k), 201).batch;
            assert.equal(ok(await save(s, {}, k)).purchase._id, b._id);
            assert.equal(ok(await s.ctx.api.post("/stock/add", line, k)).batch._id, lot._id);
            assert.equal(await onHand(s, s.items[0]), 20);
            assert.equal(await M("StockBatch").countDocuments({ purchaseId: b._id, clientRequestId: { $exists: true } }), 0);

            const other = await shop();
            ok(await save(other, {}, k), 201); // another shop may use the same key
        });

        test("a refused bill does not use up the key; the saved one replays after a feature is turned off", async () => {
            const s = await shop();
            const k = key();
            refused(await save(s, { paidAmount: 99999 }, k), 400, "BUSINESS_RULE");
            const b = ok(await save(s, {}, k), 201).purchase;
            await M("Organization").updateOne({ _id: s.ctx.org._id }, { $set: { enabledFeatures: ["udhaar"] } });
            const again = ok(await save(s, {}, k));
            assert.equal(again.purchase._id, b._id);
            assert.equal(again.supplier, null, "the Suppliers feature is off");
            assert.equal("supplier" in again.purchase, false);
        });
    });

    describe("already entered", () => {
        test("a warning for the same supplier and number, in any branch and way of writing; not after an undo", async () => {
            const s = await shop();
            const b2 = await addBranch(s.ctx);
            const b = await bill(s, { billNumber: "INV 4521", billDate: "2026-12-03" });
            const k = key();
            for (const billNumber of ["inv-4521", "Inv4521", " INV / 4521. "]) {
                const res = refused(await save(s, { billNumber, branchId: id(b2) }, k), 409, "BILL_ALREADY_ENTERED");
                assert.deepEqual(res.data.existing, {
                    _id: b._id, billNumber: "INV 4521", billDate: "2026-12-03", total: 1083.48, createdAt: b.createdAt, branch: { _id: id(s.ctx.branch), name: "Main Branch" },
                });
            }
            assert.equal(await M("Purchase").countDocuments({ organizationId: s.ctx.org._id }), 1);
            const otherSupplier = ok(await s.ctx.api.post("/suppliers", { name: "Second" }), 201);
            await bill(s, { billNumber: "INV 4521", supplierId: id(otherSupplier) });
            await bill(s, { billNumber: "INV 4522" });
            for (const extra of [{ supplierId: null, billNumber: "INV 4521" }, {}, { billNumber: "--" }]) { await bill(s, extra); await bill(s, extra); }

            // "Save anyway", with the key of the warned form.
            const sure = ok(await save(s, { billNumber: "inv-4521", branchId: id(b2), confirmDuplicate: true }, k), 201);
            refused(await save(s, { billNumber: "INV 4521" }), 409, "BILL_ALREADY_ENTERED");
            ok(await undo(s, sure.purchase));
            ok(await undo(s, b));
            await bill(s, { billNumber: "INV 4521" });
        });

        test("a bill of another branch: its _id only, unless the person may see suppliers", async () => {
            const s = await shop();
            const b2 = await addBranch(s.ctx);
            const mine = await staffUser(s.ctx, "manager", b2._id);
            const b = await bill(s, { billNumber: "1" });
            const again = () => save(s, { billNumber: "1", branchId: id(b2) }, {}, mine.api);
            assert.equal(refused(await again(), 409, "BILL_ALREADY_ENTERED").data.existing.total, 1083.48);
            await denySuppliers(s, mine);
            assert.deepEqual(refused(await again(), 409, "BILL_ALREADY_ENTERED").data, { existing: { _id: b._id } });
            const own = await staffUser(s.ctx, "manager", s.ctx.branch._id);
            await denySuppliers(s, own);
            assert.equal(refused(await save(s, { billNumber: "1" }, {}, own.api), 409, "BILL_ALREADY_ENTERED").data.existing.total, 1083.48, "their own branch");
        });
    });

    test("a bill dated in a closed month is saved today and changes nothing there; after today's close it is a late change", async () => {
        const s = await shop();
        const lastMonth = addMonthsToFirst(`${todayLocal().slice(0, 7)}-01`, -1);
        // A month needs a sale to be closed
        const then = new Date(`${addDays(lastMonth, 3)}T10:00:00Z`);
        await M("Sale").collection.insertOne({
            _id: mongoose.Types.ObjectId.createFromTime(then.getTime() / 1000), createdAt: then,
            organizationId: s.ctx.org._id, branchId: s.ctx.branch._id, items: [], totalAmount: 0, amountPaid: 0,
        });
        const [year, month] = lastMonth.split("-").map(Number);
        ok(await s.ctx.api.post("/reports/month-close", { year, month }), 201);
        const report = async () => JSON.stringify(ok(await s.ctx.api.get(`/reports/period/stock?period=month&date=${lastMonth}`)).movements);
        const was = await report();
        ok(await s.ctx.api.post("/day-close", { branchId: id(s.ctx.branch), countedCash: 0, openingCash: 0 }), 201);
        const d = ok(await save(s, { billDate: addDays(lastMonth, 4), paidAmount: 1010 }), 201);
        assert.equal(d.supplier.afterDayClose, true);
        assert.equal(d.purchase.billDate, addDays(lastMonth, 4));
        assert.equal(await report(), was);
        assert.equal(await M("JournalEntry").countDocuments({ organizationId: s.ctx.org._id, monthKey: lastMonth.slice(0, 7) }), 0);
        const [close] = ok(await s.ctx.api.get(`/day-close?branchId=${id(s.ctx.branch)}&month=${todayLocal().slice(0, 7)}`)).closes;
        assert.deepEqual([close.expectedCash, close.lateChanges.count, close.lateChanges.cashEffect], [0, 2, -1010]);
        await booksAgree(s);
    });

    test("at the same moment as sales of the same goods and other bills: everything adds up", async () => {
        const s = await shop();
        await bill(s);
        const results = await Promise.all([
            save(s), save(s, { lines: [...threeLines(s)].reverse(), paidAmount: 40 }),
            ...[1, 2, 3].map(() => s.ctx.api.post("/sales", {
                branchId: id(s.ctx.branch), paymentType: "cash", amountPaid: 200, items: [{ itemId: id(s.items[0]), quantity: 1, sellingPrice: 200 }],
            })),
            s.ctx.api.post("/stock/add", { ...threeLines(s)[0], branchId: id(s.ctx.branch), supplierId: id(s.supplier) }),
            s.ctx.api.post(`/suppliers/${id(s.supplier)}/payments`, { amount: 100, branchId: id(s.ctx.branch) }),
        ]);
        for (const r of results) assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(await onHand(s, s.items[0]), 37);
        assert.equal(await owed(s), Math.round((500 + 3 * 1083.48 + 1000 - 40 - 100) * 100) / 100);
        await booksAgree(s);
    });

    test("a new product in a new branch, by two bills at once: one stock row", async () => {
        const s = await shop();
        for (let i = 0; i < 5; i += 1) {
            const fresh = await createItem(s.ctx, { unit: "kg" });
            const lines = [{ itemId: id(fresh), quantity: 0.1, costPrice: 10 }];
            const all = await Promise.all([1, 2, 3].map(() => save(s, { lines })));
            assert.deepEqual(all.map((r) => r.status), [201, 201, 201], JSON.stringify(all.map((r) => r.body.message)));
            assert.equal(await onHand(s, fresh), 0.3);
        }
    });
});

/** This person may add purchases and not see suppliers. */
async function denySuppliers(s, staff) {
    const saved = ok(await s.ctx.api.get(`/permissions/users/${id(staff.user)}`));
    ok(await s.ctx.api.put(`/permissions/users/${id(staff.user)}`, {
        permissions: { ...(saved.permissions ?? saved), suppliers: { view: false, create: false, edit: false, pay: false } },
    }));
}

describe("who sees which bill", () => {
    test("staff: their own branch; no stock in right: nothing; undo: the owner only", async () => {
        const s = await shop();
        const b2 = await addBranch(s.ctx);
        const mine = await bill(s, { billNumber: "A-1" });
        const theirs = await bill(s, { billNumber: "A-2", branchId: id(b2) });
        const m = await staffUser(s.ctx, "manager", s.ctx.branch._id);
        assert.deepEqual(ok(await m.api.get("/purchases")).map((b) => b._id), [mine._id]);
        assert.deepEqual(ok(await m.api.get(`/purchases?branchId=${id(b2)}`)).map((b) => b._id), [mine._id]);
        ok(await m.api.get(`/purchases/${mine._id}`));
        assert.equal((await m.api.get(`/purchases/${theirs._id}`)).status, 404);
        assert.equal((await save(s, { branchId: id(b2) }, {}, m.api)).status, 403);
        const made = ok(await save(s, {}, {}, m.api), 201).purchase;
        assert.equal(made.createdBy.firstName, "manager");
        for (const res of [await m.api.get(`/purchases/${mine._id}/reverse-check`), await m.api.post(`/purchases/${mine._id}/reverse`, { reason: "Wrong bill" })]) {
            assert.equal(res.status, 403);
        }
        const cashier = await staffUser(s.ctx, "cashier", s.ctx.branch._id);
        for (const res of [await cashier.api.get("/purchases"), await cashier.api.get(`/purchases/${mine._id}`), await save(s, {}, {}, cashier.api)]) {
            assert.equal(res.status, 403);
        }
        const other = await shop();
        for (const p of [`/purchases/${mine._id}`, "/purchases/nonsense", `/purchases/${mine._id}/reverse-check`]) {
            const res = await other.ctx.api.get(p);
            assert.equal(res.status, 404);
            assert.equal(res.body.message, "Bill not found"); // the app tells an old server by "Route not found"
        }
        const unknown = await s.ctx.api.get("/purchases-nothing");
        assert.deepEqual([unknown.status, unknown.body.message], [404, "Route not found"]);
        assert.equal((await undo(other, mine)).status, 404);

        const [a, b] = threeLines(s);
        refused(await save(s, { lines: [a, { ...b, sellingPrice: 5 }] }, {}, m.api), 403, "BUSINESS_RULE", "lines.1.sellingPrice");
    });

    test("a replay by someone of another branch shows nothing but the _id", async () => {
        const s = await shop();
        const b2 = await addBranch(s.ctx);
        const k = key();
        const b = ok(await save(s, {}, k), 201).purchase;
        const other = await staffUser(s.ctx, "manager", b2._id);
        assert.equal((await save(s, {}, k, other.api)).status, 403);
        const res = refused(await save(s, { branchId: id(b2) }, k, other.api), 409, "IDEMPOTENCY_KEY_REUSED");
        assert.deepEqual(res.data.saved, { _id: b._id, amount: null, createdAt: null });
    });

    test("without suppliers.view, or with the feature off: no supplier and no paid amounts", async () => {
        const s = await shop();
        const b = await bill(s, { billNumber: "55", paidAmount: 100, paidFromAccountId: id(s.bank) });
        const m = await staffUser(s.ctx, "manager", s.ctx.branch._id);
        await denySuppliers(s, m);
        const plain = await bill(s, { supplierId: null });
        const check = async (api) => {
            const seen = [ok(await api.get("/purchases")), ok(await api.get(`/purchases/${b._id}`))];
            assert.doesNotMatch(JSON.stringify(seen), /supplier|paid|Ali Traders/i);
            assert.equal(seen[1].total, 1083.48);
            assert.equal(seen[1].lines[0].costPrice, 100);
        };
        await check(m.api);
        assert.equal((await m.api.get(`/purchases?supplierId=${id(s.supplier)}`)).status, 403);
        const saved = ok(await save(s, {}, {}, m.api), 201);
        assert.deepEqual([saved.supplier, "supplier" in saved.purchase], [null, false]);

        await M("Organization").updateOne({ _id: s.ctx.org._id }, { $set: { enabledFeatures: ["udhaar"] } });
        await check(s.ctx.api);
        refused(await s.ctx.api.get(`/purchases?supplierId=${id(s.supplier)}`), 403, "FEATURE_NOT_AVAILABLE");
        for (const [extra, field] of [
            [{}, "supplierId"], [{ supplierId: null, paidAmount: 0 }, "paidAmount"], [{ supplierId: null, paidFromAccountId: id(s.bank) }, "paidFromAccountId"],
        ]) refused(await save(s, extra), 403, "FEATURE_NOT_AVAILABLE", field);
        ok(await save(s, { supplierId: null }), 201);
        const c = ok(await s.ctx.api.get(`/purchases/${plain._id}/reverse-check`));
        assert.equal("supplierBalance" in c || "paidAmount" in c, false);
        const u = ok(await undo(s, b));
        assert.doesNotMatch(JSON.stringify(u), /supplier|paid/i);
    });
});

test("the bill list: newest first, pages, supplier, branch and number", async () => {
    const s = await shop();
    const b2 = await addBranch(s.ctx);
    const second = ok(await s.ctx.api.post("/suppliers", { name: "Second" }), 201);
    const line = [threeLines(s)[0]];
    const made = [];
    for (const [billNumber, extra] of [["AB-1", {}], ["ab 12", { supplierId: id(second) }], ["AC-1", {}], [undefined, { supplierId: null }], ["AB-13", { branchId: id(b2) }]]) {
        made.push(id(await bill(s, { billNumber, lines: line, ...extra })));
        await pause(3);
    }
    const [one, two, three, none, five] = made;
    const get = async (q) => { const r = await s.ctx.api.get(`/purchases?${q}`); return [ok(r).map((b) => b._id), r.body.pagination.hasMore]; };
    assert.deepEqual(await get(""), [[five, none, three, two, one], false]);
    assert.deepEqual(await get("limit=2"), [[five, none], true]);
    assert.deepEqual(await get("limit=2&page=2"), [[three, two], true]);
    assert.deepEqual(await get("limit=2&page=3"), [[one], false]);
    assert.deepEqual(await get("limit=5"), [made.toReversed(), false]);
    assert.deepEqual(await get(`supplierId=${id(second)}`), [[two], false]);
    assert.deepEqual(await get(`branchId=${id(b2)}`), [[five], false]);
    assert.deepEqual(await get("search=ab"), [[five, two, one], false]);
    assert.deepEqual(await get("search=AB%201"), [[five, two, one], false]);
    assert.deepEqual(await get("search=ab-13"), [[five], false]);
    assert.deepEqual(await get("search=zz"), [[], false]);
    assert.deepEqual((await get("search=a"))[0].length, 5, "one letter is no search");
    for (const q of ["limit=101", "limit=0", "page=0", "supplierId=x"]) refused(await s.ctx.api.get(`/purchases?${q}`), 400, "VALIDATION_ERROR");
});

describe("undo a whole bill", () => {
    test("nothing sold: every total as before, books too, once only", async () => {
        const s = await shop();
        const keep = await bill(s);
        const was = [await owed(s), await onHand(s, s.items[1]), (await ledgerState(s.ctx.org._id)).total("inventory")];
        const b = await bill(s, { billNumber: "4521" });
        const check = ok(await s.ctx.api.get(`/purchases/${b._id}/reverse-check`));
        assert.deepEqual(check, {
            canReverse: true, why: null, value: 1083.48, supplierBalance: 2666.96, paidAmount: 0,
            lines: b.lines.map((l) => ({ itemId: l.itemId, name: l.name, unit: l.unit, received: l.quantity, left: l.quantity, sold: 0, takenBack: 0 })),
        });
        const k = key();
        const res = await undo(s, b, k);
        const d = ok(res);
        assert.equal("replayed" in res.body, false);
        assert.deepEqual([d.reversed, d.notReversed, d.supplierBalance], [{ lines: 3, value: 1083.48 }, [], was[0]]);
        assert.deepEqual([d.purchase.undone, d.purchase.reversedValue, d.purchase.total], [true, 1083.48, 1083.48]);
        assert.deepEqual({ ...d.purchase.undo, at: 0 }, { at: 0, by: { _id: id(s.ctx.admin), firstName: "Owner", lastName: "Test" }, reason: "Wrong bill", value: 1083.48 });
        assert.deepEqual(d.purchase.lines.map((l) => [l.left, l.reversedQuantity]), [[0, 10], [0, 2.5], [0, 1.005]]);
        assert.deepEqual([await owed(s), await onHand(s, s.items[1]), (await ledgerState(s.ctx.org._id)).total("inventory")], was);

        const rows = await M("SupplierLedger").find({ purchaseId: b._id, type: "purchase_reversal" }).sort({ _id: 1 }).lean();
        assert.deepEqual(rows.map((r) => [r.amount, r.balanceAfter, r.note, r.createdAt.toISOString()]), [
            [1000, 1666.96, "Wrong bill", d.purchase.undo.at], [49.98, 1616.98, "Wrong bill", d.purchase.undo.at], [33.5, 1583.48, "Wrong bill", d.purchase.undo.at],
        ]);

        const again = await undo(s, b, k);
        assert.equal(again.body.replayed, true);
        assert.deepEqual(ok(again), d);
        refused(await undo(s, b, k, "Another reason"), 409, "IDEMPOTENCY_KEY_REUSED");
        refused(await undo(s, b, key()), 409, "ALREADY_REVERSED");
        refused(await undo(s, b), 409, "ALREADY_REVERSED");
        assert.deepEqual([(await check2(s, b)).canReverse, (await check2(s, b)).why], [false, "ALREADY_REVERSED"]);
        refused(await undo(s, keep, {}, "ab"), 400, "VALIDATION_ERROR", "reason");
        assert.equal((await open(s, keep)).undone, false);
        await booksAgree(s);
    });
    const check2 = async (s, b) => ok(await s.ctx.api.get(`/purchases/${id(b)}/reverse-check`));

    test("the same as undoing its lines one by one through Phase 12", async () => {
        const [whole, lines] = [await shop(), await shop()];
        for (const s of [whole, lines]) {
            const b = await bill(s, { paidAmount: 1020 });
            await sell(s, s.items[0], 3);
            await sell(s, s.items[1], 0.7);
            if (s === whole) ok(await undo(s, b, {}, "Typed wrong"));
            else for (const l of b.lines) ok(await undoLot(s, l.batchId));
        }
        const [a, b] = [await everything(whole), await everything(lines)];
        assert.deepEqual(a, b);
        assert.deepEqual((await M("Purchase").find({ organizationId: { $in: [whole.ctx.org._id, lines.ctx.org._id] } }).lean())
            .map((p) => [Math.round(p.reversedValue * 100), Boolean(p.undo)]), [[76949, true], [76949, false]]);
        await booksAgree(whole);
    });

    test("partly sold, one line already undone, paid: takes what is left, tells what is not, an advance, no cash", async () => {
        const s = await shop();
        ok(await s.ctx.api.post(`/suppliers/${id(s.supplier)}/payments`, { amount: 500, branchId: id(s.ctx.branch) }), 201);
        const b = await bill(s, { paidAmount: 1083.48 });
        await sell(s, s.items[0], 4);
        const first = ok(await undoLot(s, b.lines[1].batchId)).reversal;
        assert.equal(first.value, 49.98);
        assert.deepEqual([(await open(s, b)).reversedValue, (await open(s, b)).undone], [49.98, false]);
        const cash = ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`)).expectedCash;
        const check = await check2(s, b);
        assert.deepEqual([check.value, check.paidAmount, check.supplierBalance], [633.5, 1083.48, -49.98]);
        assert.deepEqual(check.lines.map((l) => [l.left, l.sold, l.takenBack]), [[6, 4, 0], [0, 0, 2.5], [1.005, 0, 0]]);
        const d = ok(await undo(s, b));
        assert.deepEqual(d.reversed, { lines: 2, value: 633.5 });
        assert.deepEqual(d.notReversed, [{ itemId: id(s.items[0]), name: "Soap", sold: 4 }]);
        assert.deepEqual([d.purchase.reversedValue, d.purchase.undo.value, d.supplierBalance], [683.48, 633.5, -683.48]);
        assert.equal(ok(await s.ctx.api.get(`/day-close/expected?branchId=${id(s.ctx.branch)}`)).expectedCash, cash);
        assert.equal((await M("Item").findById(id(s.items[1])).lean()).costPrice, 19.992, "prices stay");
        await booksAgree(s);
    });

    test("one line in parts, with the Phase 12 answer and key rules", async () => {
        const s = await shop();
        const b = await bill(s);
        const lot = b.lines[2].batchId;
        const k = key();
        const d = ok(await undoLot(s, lot, { quantity: 0.4 }, k));
        assert.deepEqual(Object.keys(d).sort(), ["batch", "reversal", "stockQuantity", "supplierBalance"]);
        assert.deepEqual([d.batch.remainingQuantity, d.batch.reversedQuantity, d.batch.purchaseId], [0.605, 0.4, b._id]);
        assert.equal((await undoLot(s, lot, { quantity: 0.4 }, k)).body.replayed, true);
        assert.equal((await open(s, b)).reversedValue, d.reversal.value, "a replay is not added again");
        ok(await undoLot(s, lot));
        assert.equal((await open(s, b)).reversedValue, 33.5);
        refused(await undoLot(s, lot), 409, "ALREADY_REVERSED");
        const c = ok(await s.ctx.api.get(`/stock/batches/${b.lines[0].batchId}/reverse-check`));
        assert.deepEqual([c.canReverse, c.left], [true, 10]);
        await booksAgree(s);
    });

    test("nothing left: sold out, or every line undone one by one", async () => {
        const s = await shop();
        const sold = await bill(s, { lines: [threeLines(s)[0]] });
        await sell(s, s.items[0], 10);
        refused(await undo(s, sold, key()), 409, "NOTHING_LEFT");
        assert.equal((await check2(s, sold)).why, "NOTHING_LEFT");
        const b = await bill(s);
        for (const l of b.lines) ok(await undoLot(s, l.batchId));
        refused(await undo(s, b), 409, "NOTHING_LEFT");
        assert.equal((await open(s, b)).undone, false);
    });

    test("at once: two undos, one key, a line's undo and sales", async () => {
        const s = await shop();
        const b = await bill(s);
        assert.deepEqual((await Promise.all([undo(s, b), undo(s, b), undo(s, b)])).map((r) => r.status).sort(), [200, 409, 409]);
        const c = await bill(s);
        const k = key();
        const same = await Promise.all([1, 2, 3].map(() => undo(s, c, k)));
        assert.deepEqual(same.map((r) => r.status), [200, 200, 200]);
        assert.equal(same.filter((r) => r.body.replayed).length, 2);

        const d = await bill(s);
        const [whole, one, ...sales] = await Promise.all([
            undo(s, d), undoLot(s, d.lines[1].batchId),
            ...[1, 2].map(() => s.ctx.api.post("/sales", {
                branchId: id(s.ctx.branch), paymentType: "cash", amountPaid: 200, items: [{ itemId: id(s.items[0]), quantity: 1, sellingPrice: 200 }],
            })),
        ]);
        ok(whole);
        assert.ok([200, 409].includes(one.status));
        const sold = sales.filter((r) => r.status === 201).length;
        assert.equal(await owed(s), 500 + sold * 100);
        assert.equal((await open(s, d)).reversedValue, Math.round((1083.48 - sold * 100) * 100) / 100);
        await booksAgree(s);
    });

    test("no supplier; after today's close the supplier rows are marked", async () => {
        const s = await shop();
        const none = await bill(s, { supplierId: null, paidFromAccountId: id(s.bank) });
        assert.equal(ok(await undo(s, none)).supplierBalance, null);
        const b = await bill(s, { paidAmount: 100 });
        ok(await s.ctx.api.post("/day-close", { branchId: id(s.ctx.branch), countedCash: -0, openingCash: 100 }), 201);
        ok(await undo(s, b));
        assert.equal(await M("SupplierLedger").countDocuments({ purchaseId: b._id, type: "purchase_reversal", afterDayClose: true }), 3);
        assert.equal(await M("DayCloseChange").countDocuments({ organizationId: s.ctx.org._id }), 0, "no cash moved");
        await booksAgree(s);
    });
});

test("stock counts: a bill saved while a count is open is counted by its own time, also when undone", async () => {
    const s = await shop();
    const [soap, sugar] = s.items;
    await bill(s); // 10 and 2.5 on the shelf
    const count = id(ok(await s.ctx.api.post("/stock-counts", { branchId: id(s.ctx.branch) }), 201));
    await pause();
    const enter = async (item, countedQuantity) => ok(await s.ctx.api.put(`/stock-counts/${count}/lines`, {
        lines: [{ itemId: id(item), countedQuantity, secondsSinceFirstEdit: 0, secondsSinceLastEdit: 0 }],
    }));
    await enter(soap, 9); // one is missing
    await pause();
    const b = await bill(s); // after soap was counted, before sugar
    await pause(150);
    await enter(sugar, 5);
    await pause();
    const lines = ok(await s.ctx.api.post(`/stock-counts/${count}/submit`, {})).lines;
    const of = (item) => lines.find((l) => id(l.itemId) === id(item));
    assert.deepEqual([of(soap).movedAfterCount, of(soap).difference], [10, -1]);
    assert.deepEqual([of(sugar).movedAfterCount, of(sugar).difference, of(sugar).countAgain], [0, 0, false]);
    ok(await undo(s, b));
    ok(await s.ctx.api.post(`/stock-counts/${count}/approve`, {}));
    assert.equal(await onHand(s, soap), 9);
    // The five that were counted are on the shelf: the entry was wrong, not the goods.
    assert.equal(await onHand(s, sugar), 5);
    await booksAgree(s);
});

describe("the supplier's statement with group=bill", () => {
    const names = (rows) => rows.map((r) => [r.kind, r.type ?? r.billNumber, r.amount, r.paid, r.balanceAfter]);

    test("one row per bill and per undo, other rows as before, never cut across pages", async () => {
        const s = await shop();
        const path = `/suppliers/${id(s.supplier)}/ledger`;
        ok(await s.ctx.api.post("/stock/add", { ...threeLines(s)[0], branchId: id(s.ctx.branch), supplierId: id(s.supplier), paidAmount: 10 }), 201);
        const b = await bill(s, { billNumber: "4521", billDate: "2026-12-03", paidAmount: 1020 });
        ok(await s.ctx.api.post(`/suppliers/${id(s.supplier)}/payments`, { amount: 50, branchId: id(s.ctx.branch) }), 201);
        const c = await bill(s);
        ok(await undoLot(s, b.lines[1].batchId));
        ok(await undo(s, b));

        const all = await s.ctx.api.get(`${path}?group=bill`);
        const { entries, supplier } = ok(all);
        assert.deepEqual(names(entries), [
            ["bill_undo", "4521", 1033.5, undefined, 1503.48],
            ["bill_undo", "4521", 49.98, undefined, 2536.98],
            ["bill", null, 1083.48, 0, 2586.96],
            ["entry", "payment", 50, undefined, 1503.48],
            ["bill", "4521", 1083.48, 1020, 1553.48],
            ["entry", "payment", 10, undefined, 1490],
            ["entry", "purchase", 1000, undefined, 1500],
            ["entry", "opening", 500, undefined, 500],
        ]);
        assert.equal(supplier.currentBalance, entries[0].balanceAfter);
        assert.deepEqual(entries[4], {
            kind: "bill", purchaseId: b._id, billNumber: "4521", billDate: "2026-12-03", lineCount: 3, amount: 1083.48, paid: 1020,
            balanceAfter: 1553.48, branchId: { _id: id(s.ctx.branch), name: "Main Branch" }, createdAt: b.createdAt,
        });
        assert.deepEqual(Object.keys(entries[0]).sort(), ["amount", "balanceAfter", "billNumber", "branchId", "createdAt", "kind", "purchaseId"]);
        assert.equal(entries[2].purchaseId, c._id);
        for (const e of entries.slice(0, 3)) assert.deepEqual(e.branchId, { _id: id(s.ctx.branch), name: "Main Branch" });
        assert.deepEqual(all.body.pagination, { total: 8, page: 1, limit: 20, totalPages: 1, hasNextPage: false, hasPrevPage: false });

        // Page by page gives the same rows; the ungrouped answer still has every line.
        const paged = [];
        for (let page = 1; page <= 3; page += 1) {
            const r = await s.ctx.api.get(`${path}?group=bill&limit=3&page=${page}`);
            assert.equal(r.body.pagination.totalPages, 3);
            paged.push(...ok(r).entries);
        }
        assert.deepEqual(paged, entries);
        assert.deepEqual(ok(await s.ctx.api.get(`${path}?group=bill&limit=all`)).entries, entries);
        const plain = await s.ctx.api.get(`${path}?limit=100`);
        assert.equal(plain.body.pagination.total, 1 + 2 + 5 + 1 + 3 + 1 + 2);
        assert.ok(ok(plain).entries.every((e) => !("kind" in e)));
        // An "entry" row is the row of the plain answer.
        const { kind, ...payment } = entries[3];
        assert.deepEqual(payment, ok(plain).entries.find((e) => e._id === payment._id));
    });

    test("a supplier with nothing", async () => {
        const s = await shop();
        const sup = ok(await s.ctx.api.post("/suppliers", { name: "Nobody" }), 201);
        const r = await s.ctx.api.get(`/suppliers/${id(sup)}/ledger?group=bill`);
        assert.deepEqual([ok(r).entries, r.body.pagination.total], [[], 0]);
    });
});

describe("the books", () => {
    test("posting was off: repost-missing writes the same entries, for bills and undos", async () => {
        // Started before today: the period and sources checks begin the day after go-live
        const started = { startedAgoMs: 2.2 * 86400 * 1000 };
        const [on, off] = [await shop(started), await shop(started)];
        const act = async (s) => {
            const b = await bill(s, { paidAmount: 1020.37, paidFromAccountId: id(s.bank) });
            await bill(s, { supplierId: null });
            await sell(s, s.items[0], 2);
            ok(await undoLot(s, b.lines[1].batchId, { quantity: 1.1 }));
            ok(await undo(s, b));
        };
        await act(on);
        process.env.LEDGER_POSTING = "off";
        try { await act(off); } finally { delete process.env.LEDGER_POSTING; }
        const r = await repostMissing({ organizationId: off.ctx.org._id });
        assert.deepEqual(r.missingByType, { sale: 1, stock_in: 6, stock_in_undone: 4 });
        const entries = async (s) => (await everything(s)).JournalEntry.map((e) => JSON.stringify([e.sourceType, e.lines])).sort();
        assert.deepEqual(await entries(off), await entries(on));
        for (const s of [on, off]) {
            await booksAgree(s);
            for (const section of SECTIONS) {
                const out = await runChecksSection({ organizationId: s.ctx.org._id, section, query: { period: "month" } });
                for (const c of out.checks) if (c.severity === "error") assert.equal(c.status, "ok", `${section}.${c.key}: ${c.problems}`);
            }
        }
    });

    test("postMany: a rule bug skips its own entry only, a database error undoes everything", async () => {
        const s = await shop();
        const organizationId = s.ctx.org._id;
        const was = await M("JournalEntry").countDocuments({ organizationId });
        const draft = (postingKey, credit = 5) => ({
            date: new Date(), sourceType: "stock_in", sourceId: new mongoose.Types.ObjectId(), postingKey,
            lines: [{ account: "inventory", branchId: null, debit: 5, credit: 0 }, { account: "ap", branchId: null, debit: 0, credit }],
        });
        const quiet = console.error;
        const logged = [];
        console.error = (...a) => logged.push(a[0]);
        delete process.env.LEDGER_STRICT;
        try {
            const out = await runInTransaction((session) => postMany(session, organizationId, [draft("a"), draft("b", 4), () => null, () => draft("c")]));
            assert.deepEqual(out.map((o) => o.reason ?? o.posted), [true, "rule_error", "no_draft", true]);
        } finally { process.env.LEDGER_STRICT = "1"; console.error = quiet; }
        assert.deepEqual(logged, ["LEDGER_POST_SKIPPED"]);
        assert.equal(await M("JournalEntry").countDocuments({ organizationId }), was + 2);
        await assert.rejects(runInTransaction((session) => postMany(session, organizationId, [draft("d"), draft("a")])), /E11000/);
        assert.equal(await M("JournalEntry").countDocuments({ organizationId }), was + 2);
        assert.deepEqual(await postMany(null, organizationId, []), []);
        assert.deepEqual(await postMany(null, organizationId, [draft("e")], { ledger: null }), [{ posted: false, reason: "not_started" }]);
    });
});

test("the number of commands does not depend on the number of lines", async (t) => {
    const s = await shop();
    const docs = await M("Item").insertMany(Array.from({ length: 100 }, (_, i) => ({
        organizationId: s.ctx.org._id, categoryId: s.ctx.category._id, name: `Product ${i}`, unit: "kg", costPrice: 5, sellingPrice: 9,
    })));
    const linesOf = (count) => docs.slice(0, count).map((d, i) => ({ itemId: id(d), quantity: 1.5 + i, costPrice: 12.5, sellingPrice: 20 + count }));
    const total = (count) => linesOf(count).reduce((sum, l) => sum + l.quantity * l.costPrice, 0);
    await bill(s, { lines: linesOf(1) }); // caches
    const seen = {};
    for (const count of [5, 10, 100]) {
        const out = seen[count] = {};
        let made;
        const timed = async (fn) => { const from = performance.now(); const commands = await commandsOf(fn); return [commands.length, Math.round(performance.now() - from), commands]; };
        out.save = await timed(async () => { made = await bill(s, { lines: linesOf(count), paidAmount: total(count) }); });
        out.undo = await timed(async () => { ok(await undo(s, made)); });
        for (const what of ["save", "undo"]) t.diagnostic(`${count} lines, ${what}: ${out[what][0]} commands, ${out[what][1]} ms: ${out[what][2].join(" ")}`);
    }
    for (const what of ["save", "undo"]) {
        assert.deepEqual([seen[10][what][0], seen[100][what][0]], [seen[5][what][0], seen[5][what][0]]);
        assert.ok(seen[100][what][0] <= 35, `${seen[100][what][0]} commands`);
    }
    await booksAgree(s);
});
