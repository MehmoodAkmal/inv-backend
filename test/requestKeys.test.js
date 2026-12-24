// Phase 6, nothing is recorded twice (plans/phase-6-contract.md): one
// Idempotency-Key = one record, on every form that sends one.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, createItem, stockIn, staffUser, addBranch, cashSale } from "./helpers.js";
import { todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const M = (name) => mongoose.model(name);
const id = (x) => String(x?._id ?? x);
let n = 0;
const newKey = () => `req-key-${Date.now()}-${++n}`;
const send = (api, path, body, key) => api.post(path, body, key ? { "Idempotency-Key": key } : {});
const customer = (ctx) => M("Customer").create({
    organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Rafiq", openingBalance: 5000, currentBalance: 5000,
});
const stockOf = async (item, branch) => (await M("Stock").findOne({ itemId: item._id, branchId: branch._id }).lean()).quantity;

/**
 * Each form: setup(ctx) gives { path, body, changed (another amount), amounts
 * (what 409 must say was saved), count() records, effect() the figure that
 * moves once, once (its value after one save) }. recordId reads the answer.
 */
const FORMS = {
    sale: {
        view: ["sales", "view"], right: ["sales", "create"], recordId: (d) => d._id,
        async setup(ctx) {
            const item = await createItem(ctx);
            await stockIn(ctx, item._id, 50, 100);
            return {
                path: "/sales", body: cashSale(ctx, item._id, 2), changed: cashSale(ctx, item._id, 3), amount: 300,
                count: () => M("Sale").countDocuments({ organizationId: ctx.org._id }),
                effect: async () => (await M("Stock").findOne({ itemId: item._id }).lean()).quantity, once: 48, twice: 46,
            };
        },
    },
    "customer payment": {
        view: ["payments", "viewLedger"], right: ["payments", "record"], recordId: (d) => d.entry._id,
        async setup(ctx) {
            const c = await customer(ctx);
            const body = { customerId: id(c), branchId: id(ctx.branch), amount: 1000 };
            return {
                path: "/payments", body, changed: { ...body, amount: 1500 }, amount: 1000,
                count: () => M("LedgerEntry").countDocuments({ customerId: c._id, type: "payment" }),
                effect: async () => (await M("Customer").findById(c._id).lean()).currentBalance, once: 4000, twice: 3000,
            };
        },
    },
    "supplier payment": {
        view: ["suppliers", "view"], right: ["suppliers", "pay"], recordId: (d) => d.entry._id,
        async setup(ctx) {
            const s = (await ctx.api.post("/suppliers", { name: `Mill ${++n}`, openingBalance: 5000 })).body.data;
            const body = { branchId: id(ctx.branch), amount: 1000 };
            return {
                path: `/suppliers/${s._id}/payments`, body, changed: { ...body, amount: 1500 }, amount: 1000,
                count: () => M("SupplierLedger").countDocuments({ supplierId: s._id, type: "payment" }),
                effect: async () => (await M("Supplier").findById(s._id).lean()).currentBalance, once: 4000, twice: 3000,
            };
        },
    },
    expense: {
        view: ["expenses", "view"], right: ["expenses", "create"], recordId: (d) => d._id,
        async setup(ctx) {
            const body = { branchId: id(ctx.branch), category: "rent", amount: 1000, date: todayLocal() };
            const total = async () => (await M("Expense").find({ organizationId: ctx.org._id }).lean()).reduce((t, e) => t + e.amount, 0);
            return {
                path: "/expenses", body, changed: { ...body, amount: 1500 }, amount: 1000,
                count: () => M("Expense").countDocuments({ organizationId: ctx.org._id }), effect: total, once: 1000, twice: 2000,
            };
        },
    },
    "stock correction": {
        view: ["adjustments", "view"], right: ["adjustments", "create"], recordId: (d) => d._id,
        async setup(ctx) {
            const item = await createItem(ctx);
            await stockIn(ctx, item._id, 50, 100);
            const body = { branchId: id(ctx.branch), itemId: item._id, quantityChange: -3, reason: "damaged" };
            return {
                path: "/stock/adjustments", body, changed: { ...body, quantityChange: -4 }, amount: -3,
                count: () => M("StockAdjustment").countDocuments({ organizationId: ctx.org._id }),
                effect: async () => (await M("Stock").findOne({ itemId: item._id }).lean()).quantity, once: 47, twice: 44,
            };
        },
    },
    salary: {
        view: ["salary", "view"], right: ["salary", "record"], recordId: (d) => d._id,
        async setup(ctx) {
            const emp = (await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Ali", monthlySalary: 30000 })).body.data;
            const body = { employeeId: emp._id, month: todayLocal().slice(0, 7), amount: 1000 };
            const doc = () => M("SalaryPayment").findOne({ employeeId: emp._id }).lean();
            return {
                path: "/salary", body, changed: { ...body, amount: 1500 }, amount: 1000, emp,
                count: async () => (await doc())?.payments.length ?? 0,
                effect: async () => (await doc()).amount, once: 1000, twice: 2000,
            };
        },
    },
    "stock in": {
        view: ["stock", "view"], right: ["stock", "addPurchase"], recordId: (d) => d.batch._id,
        hidden: (_id) => ({ batch: { _id }, replayed: true }),
        async setup(ctx) {
            const item = await createItem(ctx);
            const body = { branchId: id(ctx.branch), itemId: item._id, quantity: 10, costPrice: 100 };
            return {
                path: "/stock/add", body, changed: { ...body, quantity: 11 }, amount: 10,
                count: () => M("StockBatch").countDocuments({ itemId: item._id }),
                effect: () => stockOf(item, ctx.branch), once: 10, twice: 20,
            };
        },
    },
    "sale return": {
        view: ["sales", "view"], right: ["returns", "create"], recordId: (d) => d._id,
        async setup(ctx) {
            const item = await createItem(ctx);
            await stockIn(ctx, item._id, 50, 100);
            const sale = (await ctx.api.post("/sales", cashSale(ctx, item._id, 10))).body.data;
            const body = { items: [{ itemId: item._id, quantity: 2 }] };
            return {
                path: `/sales/${sale._id}/returns`, body, changed: { items: [{ itemId: item._id, quantity: 3 }] }, amount: 300,
                all: { items: [{ itemId: item._id, quantity: 10 }] },
                count: () => M("SaleReturn").countDocuments({ saleId: sale._id }),
                effect: () => stockOf(item, ctx.branch), once: 42, twice: 44,
            };
        },
    },
    "stock transfer": {
        view: ["transfers", "view"], right: ["transfers", "send"], recordId: (d) => d._id,
        async setup(ctx) {
            const item = await createItem(ctx);
            await stockIn(ctx, item._id, 50, 100);
            const to = await addBranch(ctx, `Branch ${++n}`);
            const body = { fromBranchId: id(ctx.branch), toBranchId: id(to), items: [{ itemId: item._id, quantity: 3 }] };
            return {
                path: "/transfers", body, changed: { ...body, items: [{ itemId: item._id, quantity: 4 }] }, amount: null, to,
                all: { ...body, items: [{ itemId: item._id, quantity: 50 }] },
                count: () => M("StockTransfer").countDocuments({ organizationId: ctx.org._id }),
                effect: () => stockOf(item, ctx.branch), once: 47, twice: 44,
            };
        },
    },
};

const setRights = (ctx, who, role, permissions) =>
    M("Permission").create({ organizationId: ctx.org._id, userId: who.user._id, role, permissions });

function assertReused(res, amount) {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(typeof res.body.message, "string");
    assert.deepEqual(Object.keys(res.body.data), ["saved"]);
    assert.deepEqual(Object.keys(res.body.data.saved).sort(), ["_id", "amount", "createdAt"]);
    assert.equal(res.body.data.saved.amount, amount);
}

for (const [name, form] of Object.entries(FORMS)) {
    describe(name, () => {
        test("lost reply, same request again: the first record, 200, replayed", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            const a = await send(ctx.api, f.path, f.body, key);
            assert.equal(a.status, 201, a.body.message);
            assert.ok(!a.body.replayed, "a first save is not a replay");
            const b = await send(ctx.api, f.path, f.body, key);
            assert.equal(b.status, 200, b.body.message);
            assert.equal(b.body.success, true);
            assert.equal(b.body.replayed, true);
            assert.equal(form.recordId(b.body.data), form.recordId(a.body.data));
            assert.equal(await f.count(), 1);
            assert.equal(await f.effect(), f.once);
        });

        test("changed amount with the same key: 409 with what was saved, nothing changed", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            const a = await send(ctx.api, f.path, f.body, key);
            const b = await send(ctx.api, f.path, f.changed, key);
            assertReused(b, f.amount);
            assert.equal(b.body.data.saved._id, form.recordId(a.body.data));
            assert.ok(!Number.isNaN(Date.parse(b.body.data.saved.createdAt)));
            assert.equal(await f.effect(), f.once);
            assert.equal(await f.count(), 1);
            // the key still answers for the first details
            assert.equal((await send(ctx.api, f.path, f.body, key)).status, 200);
        });

        test("a changed note is another detail too", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const field = name === "expense" ? "description" : "note";
            const key = newKey();
            await send(ctx.api, f.path, { ...f.body, [field]: "" }, key);
            assert.equal((await send(ctx.api, f.path, f.body, key)).status, 200, "empty and absent are the same");
            assertReused(await send(ctx.api, f.path, { ...f.body, [field]: "for Eid" }, key), f.amount);
        });

        test("five requests at once give one record", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            const all = await Promise.all(Array.from({ length: 5 }, () => send(ctx.api, f.path, f.body, key)));
            assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 200, 200, 201], all.map((r) => r.body.message).join(" | "));
            assert.equal(new Set(all.map((r) => form.recordId(r.body.data))).size, 1);
            assert.equal(await f.count(), 1);
            assert.equal(await f.effect(), f.once);
        });

        test("two different amounts at once with one key: one is saved, the other gets 409", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            const both = await Promise.all([f.body, f.changed].map((b) => send(ctx.api, f.path, b, key)));
            assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], both.map((r) => r.body.message).join(" | "));
            assert.equal(await f.count(), 1);
        });

        test("no key: saved every time, no key stored", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            for (let i = 0; i < 2; i += 1) {
                const r = await send(ctx.api, f.path, f.body);
                assert.ok([200, 201].includes(r.status), r.body.message);
                assert.ok(!r.body.replayed);
                assert.equal(JSON.stringify(r.body).includes("clientRequest"), false);
            }
            assert.equal(await f.count(), 2);
            assert.equal(await f.effect(), f.twice);
        });

        test("another shop can use the same key", async () => {
            const one = await seedOrg();
            const two = await seedOrg();
            const f1 = await form.setup(one);
            const f2 = await form.setup(two);
            const key = newKey();
            assert.equal((await send(one.api, f1.path, f1.body, key)).status, 201);
            assert.equal((await send(two.api, f2.path, f2.body, key)).status, 201);
            assert.equal(await f1.count(), 1);
            assert.equal(await f2.count(), 1);
        });

        test("a record without a fingerprint (saved before this release) still replays", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            await send(ctx.api, f.path, f.body, key);
            const models = ["Sale", "LedgerEntry", "SupplierLedger", "Expense", "StockAdjustment", "StockBatch", "SaleReturn", "StockTransfer"];
            for (const m of models) await M(m).collection.updateMany({ organizationId: ctx.org._id }, { $unset: { clientRequestHash: "" } });
            await M("SalaryPayment").collection.updateMany({ organizationId: ctx.org._id }, { $unset: { "payments.$[].clientRequestHash": "" } });
            const again = await send(ctx.api, f.path, f.changed, key);
            assert.equal(again.status, 200, again.body.message);
            assert.equal(again.body.replayed, true);
            assert.equal(await f.effect(), f.once);
        });

        test("a refused request does not use up the key", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            assert.equal((await send(ctx.api, f.path, { ...f.body, moneyAccountId: "zz", quantityChange: 0 }, key)).status, 400);
            assert.equal((await send(ctx.api, f.path, f.body, key)).status, 201);
        });

        test("another person with the key: the record when they may see it, else its id only", async () => {
            const ctx = await seedOrg();
            const f = await form.setup(ctx);
            const key = newKey();
            const a = await send(ctx.api, f.path, f.body, key);
            const recordId = form.recordId(a.body.data);
            const rights = (view) => ({
                [form.right[0]]: { [form.right[1]]: true },
                [form.view[0]]: { [form.view[1]]: view, ...(form.right[0] === form.view[0] ? { [form.right[1]]: true } : {}) },
            });

            const seer = await staffUser(ctx, "manager", ctx.branch._id);
            await setRights(ctx, seer, "manager", rights(true));
            const full = await send(seer.api, f.path, f.body, key);
            assert.equal(full.status, 200, full.body.message);
            assert.equal(form.recordId(full.body.data), recordId);
            assert.ok(Object.keys(full.body.data.entry ?? full.body.data).length > 1);
            assertReused(await send(seer.api, f.path, f.changed, key), f.amount);

            const blind = await staffUser(ctx, "manager", ctx.branch._id);
            await setRights(ctx, blind, "manager", rights(false));
            const bare = await send(blind.api, f.path, f.body, key);
            assert.equal(bare.status, 200, bare.body.message);
            assert.deepEqual(bare.body.data, form.hidden ? form.hidden(recordId) : a.body.data.entry ? { entry: { _id: recordId } } : { _id: recordId });
            const refused = await send(blind.api, f.path, f.changed, key);
            assertReused(refused, null);
            assert.equal(refused.body.data.saved.createdAt, null);
            assert.equal(/\d/.test(refused.body.message), false, "no figure in the message");
            assert.equal(await f.count(), 1);
        });
    });
}

describe("sales: the Counter and its offline queue", () => {
    // frontend counter/offline/syncWorker.js offlineBody()
    const queued = (payload, minutesAgo = 1) =>
        ({ ...payload, offline: true, soldAt: new Date(Date.now() - minutesAgo * 60000).toISOString() });

    async function shop() {
        const ctx = await seedOrg();
        const sugar = await createItem(ctx, { unit: "kg", sellingPrice: 145 });
        await stockIn(ctx, sugar._id, 20, 100);
        const payload = {
            branchId: id(ctx.branch), paymentType: "cash", amountPaid: 34.07, discount: 0,
            items: [{ itemId: sugar._id, quantity: 0.235, sellingPrice: 145 }],
        };
        const left = async () => (await M("Stock").findOne({ itemId: sugar._id }).lean()).quantity;
        return { ctx, sugar, payload, left };
    }

    test("sent online, reply lost, resent from the queue: the first sale, with 1 paisa of rounding", async () => {
        const { ctx, payload, left } = await shop();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const key = newKey();
        const first = await send(cashier.api, "/sales", payload, key);
        assert.equal(first.status, 201, first.body.message);
        for (let i = 0; i < 2; i += 1) {
            const res = await send(cashier.api, "/sales", queued(payload), key);
            assert.equal(res.status, 200, res.body.message);
            assert.equal(res.body.data._id, first.body.data._id);
            assert.equal(res.body.data.amountPaid, 34.08);
        }
        assert.equal(await left(), 19.765);
    });

    test("whatever the queue sends, it is never a 409", async () => {
        const { ctx, payload } = await shop();
        const branch2 = await addBranch(ctx);
        const c = await customer(ctx);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const key = newKey();
        const first = await send(cashier.api, "/sales", payload, key);
        const others = [
            { ...payload, items: [{ ...payload.items[0], quantity: 2 }], amountPaid: 290 },
            { ...payload, branchId: id(branch2) }, { ...payload, note: "late" }, { ...payload, moneyAccountId: "not-an-id" },
            { ...payload, paymentType: "credit", customerId: id(c), amountPaid: 0 }, { ...payload, discount: 5, amountPaid: 29.08 },
        ];
        for (const body of others) {
            const res = await send(cashier.api, "/sales", queued(body), key);
            assert.equal(res.status, 200, JSON.stringify(res.body));
            assert.equal(res.body.data._id, first.body.data._id);
        }
        // older than the 30 day window: the first sale is still the answer
        assert.equal((await send(cashier.api, "/sales", queued(payload, 40 * 24 * 60), key)).status, 200);
    });

    test("the online request and the queued one arrive together: one sale, no 409", async () => {
        const { ctx, payload } = await shop();
        const changed = { ...payload, note: "x" };
        for (let i = 0; i < 5; i += 1) {
            const key = newKey();
            const res = await Promise.all([
                send(ctx.api, "/sales", payload, key), send(ctx.api, "/sales", queued(changed), key), send(ctx.api, "/sales", queued(changed), key),
            ]);
            assert.deepEqual(res.map((r) => r.status).sort(), [200, 200, 201], res.map((r) => r.body.message).join(" | "));
            assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id, clientRequestId: key }), 1);
        }
    });

    test("the queue was first: an online request with the key returns that sale, whatever the details", async () => {
        const { ctx, payload } = await shop();
        const key = newKey();
        const first = await send(ctx.api, "/sales", queued(payload), key);
        assert.equal(first.status, 201, first.body.message);
        const res = await send(ctx.api, "/sales", { ...payload, note: "again" }, key);
        assert.equal(res.status, 200);
        assert.equal(res.body.data._id, first.body.data._id);
    });

    test("online twice, 34.07 then 34.08 (the app was updated in between): the same details", async () => {
        const { ctx, payload } = await shop();
        const key = newKey();
        assert.equal((await send(ctx.api, "/sales", payload, key)).status, 201);
        assert.equal((await send(ctx.api, "/sales", { ...payload, amountPaid: 34.08 }, key)).status, 200);
    });

    test("credit: 1 paisa less paid on purpose is another detail", async () => {
        const { ctx, sugar } = await shop();
        const c = await customer(ctx);
        const body = {
            branchId: id(ctx.branch), paymentType: "credit", customerId: id(c), amountPaid: 100,
            items: [{ itemId: sugar._id, quantity: 2, sellingPrice: 145 }],
        };
        const key = newKey();
        assert.equal((await send(ctx.api, "/sales", body, key)).status, 201);
        assertReused(await send(ctx.api, "/sales", { ...body, amountPaid: 99.99 }, key), 290);
    });

    test("other details in every field", async () => {
        const { ctx, payload } = await shop();
        const c = await customer(ctx);
        const key = newKey();
        await send(ctx.api, "/sales", payload, key);
        for (const extra of [
            { customerId: id(c) }, { discount: 1, amountPaid: 33.08 }, { branchId: id(await addBranch(ctx)) },
            { items: [{ ...payload.items[0], sellingPrice: 146 }], amountPaid: 34.31 },
        ]) assertReused(await send(ctx.api, "/sales", { ...payload, ...extra }, key), 34.08);
    });
});

describe("expense and stock correction before the owner builds the index", () => {
    const INDEX = "organizationId_1_clientRequestId_1";
    before(async () => { for (const m of ["Expense", "StockAdjustment"]) await M(m).collection.dropIndex(INDEX); });
    after(async () => { for (const m of ["Expense", "StockAdjustment"]) await M(m).syncIndexes(); });

    for (const name of ["expense", "stock correction"]) {
        test(`${name}: the ordinary repeat and the changed amount are caught`, async () => {
            const ctx = await seedOrg();
            const f = await FORMS[name].setup(ctx);
            const key = newKey();
            assert.equal((await send(ctx.api, f.path, f.body, key)).status, 201);
            assert.equal((await send(ctx.api, f.path, f.body, key)).status, 200);
            assertReused(await send(ctx.api, f.path, f.changed, key), f.amount);
            assert.equal(await f.effect(), f.once);
        });
    }

    test("stock correction: several at once still give one (they write the same stock row)", async () => {
        const ctx = await seedOrg();
        const f = await FORMS["stock correction"].setup(ctx);
        const key = newKey();
        const all = await Promise.all(Array.from({ length: 4 }, () => send(ctx.api, f.path, f.body, key)));
        assert.equal(all.filter((r) => r.status === 201).length, 1, all.map((r) => `${r.status} ${r.body.message}`).join(" | "));
        assert.equal(await f.effect(), f.once);
    });
});

describe("details of one form", () => {
    for (const name of ["sale return", "stock transfer"]) {
        test(`${name}: everything there is, sent four times at once: one record, never "not enough"`, async () => {
            const ctx = await seedOrg();
            const f = await FORMS[name].setup(ctx);
            const key = newKey();
            const all = await Promise.all(Array.from({ length: 4 }, () => send(ctx.api, f.path, f.all, key)));
            assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 200, 201], all.map((r) => r.body.message).join(" | "));
            assert.equal(await f.count(), 1);
        });
    }

    test("sale return: another reason, restock or account is another detail; the order of the lines is not", async () => {
        const ctx = await seedOrg();
        const [a, b] = [await createItem(ctx), await createItem(ctx)];
        for (const i of [a, b]) await stockIn(ctx, i._id, 20, 100);
        const sale = (await ctx.api.post("/sales", {
            ...cashSale(ctx, a._id, 2), amountPaid: 600,
            items: [a, b].map((i) => ({ itemId: i._id, quantity: 2, sellingPrice: 150 })),
        })).body.data;
        const path = `/sales/${sale._id}/returns`;
        const body = { items: [a, b].map((i) => ({ itemId: i._id, quantity: 1 })), reasonCode: "notNeeded" };
        const key = newKey();
        assert.equal((await send(ctx.api, path, body, key)).status, 201);
        assert.equal((await send(ctx.api, path, { ...body, items: [...body.items].reverse() }, key)).status, 200);
        for (const extra of [{ reasonCode: "damaged" }, { restock: false }, { reason: "late" }, { refundAccountId: id(ctx.branch) }]) {
            assertReused(await send(ctx.api, path, { ...body, ...extra }, key), 300);
        }
    });

    test("stock transfer: the receiving branch may see it, a third branch may not", async () => {
        const ctx = await seedOrg();
        const f = await FORMS["stock transfer"].setup(ctx);
        const key = newKey();
        await send(ctx.api, f.path, f.body, key);
        const third = await addBranch(ctx, "Third");
        for (const [branch, sees] of [[f.to, true], [third, false]]) {
            const manager = await staffUser(ctx, "manager", branch._id);
            const res = await send(manager.api, f.path, { ...f.body, fromBranchId: id(branch), toBranchId: id(ctx.branch) }, key);
            assertReused(res, null);
            assert.equal(res.body.data.saved.createdAt !== null, sees);
        }
    });

    test("expense: another time on the same day, or no date twice, is the same; another day is not", async () => {
        const ctx = await seedOrg();
        const { date: _date, ...body } = (await FORMS.expense.setup(ctx)).body;
        const k1 = newKey();
        assert.equal((await send(ctx.api, "/expenses", body, k1)).status, 201);
        assert.equal((await send(ctx.api, "/expenses", body, k1)).status, 200);
        const k2 = newKey();
        assert.equal((await send(ctx.api, "/expenses", { ...body, date: "2026-03-05" }, k2)).status, 201);
        assert.equal((await send(ctx.api, "/expenses", { ...body, date: "2026-03-05T10:00:00+05:00" }, k2)).status, 200);
        assertReused(await send(ctx.api, "/expenses", { ...body, date: "2026-03-06" }, k2), 1000);
    });

    test("expense: a repeat still answers after its day was closed", async () => {
        const ctx = await seedOrg();
        const f = await FORMS.expense.setup(ctx);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const body = { ...f.body, date: "2026-03-05" };
        const key = newKey();
        assert.equal((await send(manager.api, f.path, body, key)).status, 201);
        await M("DayClose").collection.insertOne({ organizationId: ctx.org._id, branchId: ctx.branch._id, date: "2026-03-05", status: "approved", closedAt: new Date() });
        assert.equal((await send(manager.api, f.path, body)).status, 409, "the day is closed");
        assert.equal((await send(manager.api, f.path, body, key)).status, 200);
    });

    test("salary: the key is found in another month and for another employee", async () => {
        const ctx = await seedOrg();
        const f = await FORMS.salary.setup(ctx);
        const other = (await ctx.api.post("/employees", { branchId: id(ctx.branch), name: "Bilal", monthlySalary: 30000 })).body.data;
        const key = newKey();
        await send(ctx.api, "/salary", { ...f.body, amount: 500 }, newKey());
        assert.equal((await send(ctx.api, "/salary", f.body, key)).status, 200, "a second payout answers 200 as before");
        for (const extra of [{ month: "2026-01" }, { employeeId: other._id }, { isBonus: true, note: "Eid" }]) {
            assertReused(await send(ctx.api, "/salary", { ...f.body, ...extra }, key), 1000);
        }
        assert.equal(await f.count(), 2);
        assert.equal(await f.effect(), 1500);
    });

    test("salary: a repeat of the payout that filled the month is not 'more than the salary'", async () => {
        const ctx = await seedOrg();
        const f = await FORMS.salary.setup(ctx);
        const key = newKey();
        const body = { ...f.body, amount: 30000 };
        assert.equal((await send(ctx.api, "/salary", body, key)).status, 201);
        await M("Employee").updateOne({ _id: f.emp._id }, { isActive: false });
        const again = await send(ctx.api, "/salary", body, key);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data.amount, 30000);
        assert.equal((await send(ctx.api, "/salary", body, newKey())).status, 400, "switched off: no new payout");
    });

    test("salary: the fingerprint is not in the list", async () => {
        const ctx = await seedOrg();
        const f = await FORMS.salary.setup(ctx);
        await send(ctx.api, "/salary", f.body, newKey());
        const list = await ctx.api.get("/salary");
        assert.equal(list.body.data.length, 1);
        assert.equal(JSON.stringify(list.body).includes("clientRequestHash"), false);
    });

    test("stock correction waiting for approval: one record at once; a repeat after approval returns it", async () => {
        const ctx = await seedOrg();
        const f = await FORMS["stock correction"].setup(ctx);
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { adjustmentApprovalLimit: 1 } });
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const key = newKey();
        const all = await Promise.all([1, 2, 3].map(() => send(manager.api, f.path, f.body, key)));
        assert.deepEqual(all.map((r) => r.status).sort(), [200, 200, 201]);
        assert.equal(await f.count(), 1);
        const adjId = all[0].body.data._id;
        assert.equal((await ctx.api.post(`/stock/adjustments/${adjId}/approve`, {})).status, 200);
        const again = await send(manager.api, f.path, f.body, key);
        assert.equal(again.body.data.status, "applied");
        assert.equal(await f.effect(), 47);
    });

    test("supplier: allowAdvance is not a detail of the payment", async () => {
        const ctx = await seedOrg();
        const f = await FORMS["supplier payment"].setup(ctx);
        const key = newKey();
        await send(ctx.api, f.path, f.body, key);
        assert.equal((await send(ctx.api, f.path, { ...f.body, allowAdvance: true }, key)).status, 200);
    });
});
