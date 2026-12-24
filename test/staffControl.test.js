// Phase 7: owner control over staff. Debts cannot be hidden, a changed opening
// amount needs a note, staff cannot rename or pay themselves, cost stays
// hidden, and access rights that do nothing are named.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg, staffUser, addBranch, createItem, stockIn, cashSale } from "./helpers.js";
import { addDays, todayLocal } from "../src/utils/period.js";
import { PERMISSION_CATALOG } from "../src/utils/permissionDefaults.js";
import { routeRights, unusedPermissions } from "../src/utils/unusedPermissions.js";

const M = (name) => mongoose.model(name);
let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const is = (res, status, code) => {
    assert.equal(res.status, status, JSON.stringify(res.body));
    if (code) assert.equal(res.body.code, code, JSON.stringify(res.body));
    return res.body.data;
};
let n = 0;
const phone = () => `0300${String(1000000 + (n += 1))}`;
const addCustomer = async (ctx, openingBalance = 0, branch = ctx.branch) => is(await ctx.api.post("/customers", {
    branchId: String(branch._id), name: `Customer ${n + 1}`, phone: phone(), openingBalance,
}), 201);
const stored = (id) => M("Customer").findById(id).lean();
/** Switched off while owing, as shops may already have it from before this rule. */
const switchOffOldWay = (id) => M("Customer").updateOne({ _id: id }, { $set: { isActive: false } });

const TODAY = todayLocal();
const reportRange = `startDate=${addDays(TODAY, -40)}&endDate=${addDays(TODAY, 1)}`;
/** Every "to receive" figure of the shop, by where it is shown. */
const toReceive = async (api, owner = true) => {
    const get = async (path) => is(await api.get(path), 200);
    const payments = await api.get("/payments/outstanding");
    const out = {
        payments: payments.body.summary.totalOutstanding,
        paymentsCount: payments.body.summary.customerCount,
        home: (await get("/reports/dashboard-summary")).outstandingCreditTotal,
        profitLoss: (await get(`/reports/profit-loss?${reportRange}`)).totalOutstandingCredit,
        summary: (await get("/reports/period/business-summary")).moneyOwedNow,
        dues: (await get("/reports/period/customer-dues")).totalOwed,
    };
    if (owner) {
const { totalOutstandingDebt, debtorCount } = (await get("/reports/comprehensive?interval=monthly")).receivables;
        out.comprehensive = [totalOutstandingDebt, debtorCount];
        out.branches = (await get("/reports/period/branch-performance")).total.moneyOwedNow;
    }
    return out;
};

describe("a customer with a balance cannot be switched off", () => {
    test("owes: 409 with the balance, for owner and manager; settled: switched off", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const c = await addCustomer(ctx, 50000);
        for (const api of [ctx.api, manager.api]) {
            const res = await api.delete(`/customers/${c._id}`);
            assert.deepEqual(is(res, 409, "CUSTOMER_HAS_BALANCE"), { balance: 50000 });
            assert.equal(res.body.success, false);
            assert.match(res.body.message, /50,000.*[Cc]ollect.*write it off/);
        }
        assert.equal((await stored(c._id)).isActive, true);

        is(await manager.api.post("/payments", { customerId: c._id, branchId: String(ctx.branch._id), amount: 50000 }), 201);
        const off = await manager.api.delete(`/customers/${c._id}`);
        assert.equal(is(off, 200), null);
        assert.equal(off.body.message, "Customer deactivated successfully");
        assert.equal((await stored(c._id)).isActive, false);
        is(await manager.api.delete(`/customers/${c._id}`), 400);
    });

    test("an advance or 1 paisa also blocks it; float noise does not; a write-off clears it", async () => {
        const ctx = await seedOrg();
        const c = await addCustomer(ctx);
        const setBalance = (currentBalance) => M("Customer").updateOne({ _id: c._id }, { $set: { currentBalance } });
        await setBalance(-200.5);
        const advance = await ctx.api.delete(`/customers/${c._id}`);
        assert.deepEqual(is(advance, 409, "CUSTOMER_HAS_BALANCE"), { balance: -200.5 });
        assert.match(advance.body.message, /advance of Rs 200\.5/);
        await setBalance(0.01);
        assert.deepEqual(is(await ctx.api.delete(`/customers/${c._id}`), 409), { balance: 0.01 });
        await setBalance(1e-10);
        is(await ctx.api.delete(`/customers/${c._id}`), 200);

        const debtor = await addCustomer(ctx, 300);
        is(await ctx.api.post(`/customers/${debtor._id}/write-off`, { amount: 300, reason: "Moved away" }, { "Idempotency-Key": "wo-1" }), 201);
        is(await ctx.api.delete(`/customers/${debtor._id}`), 200);
    });

    test("another branch's customer stays 404", async () => {
        const ctx = await seedOrg();
        const other = await addBranch(ctx);
        const manager = await staffUser(ctx, "manager", other._id);
        const c = await addCustomer(ctx, 100);
        is(await manager.api.delete(`/customers/${c._id}`), 404);
    });

    test("a credit sale at the same moment: only one of the two happens", async () => {
        const ctx = await seedOrg();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 100, 100);
        for (let i = 0; i < 16; i += 1) {
            const c = await addCustomer(ctx);
            const sell = () => ctx.api.post("/sales", {
                ...cashSale(ctx, item._id, 1), paymentType: "credit", customerId: c._id, amountPaid: 0,
            });
            // Start the switch-off a little later each time, to hit every moment of the sale
            const switchOff = async () => {
                await new Promise((r) => setTimeout(r, i * 4));
                return ctx.api.delete(`/customers/${c._id}`);
            };
            const [sale, off] = await Promise.all([sell(), switchOff()]);
            const now = await stored(c._id);
            if (sale.status === 201) {
                is(off, 409, "CUSTOMER_HAS_BALANCE");
                assert.equal(now.isActive, true);
                assert.equal(now.currentBalance, 150);
            } else {
                is(sale, 400);
                is(off, 200);
                assert.equal(now.isActive, false);
                assert.equal(now.currentBalance, 0);
            }
        }
    });

    test("a debt that is being saved right now is waited for, not missed", async () => {
        const ctx = await seedOrg();
        const c = await addCustomer(ctx);
        const session = await mongoose.startSession();
        session.startTransaction();
        await M("Customer").updateOne({ _id: c._id }, { $inc: { currentBalance: 700 } }, { session });
        const off = ctx.api.delete(`/customers/${c._id}`).then((r) => r);
        await new Promise((r) => setTimeout(r, 150));
        await session.commitTransaction();
        await session.endSession();
        assert.deepEqual(is(await off, 409, "CUSTOMER_HAS_BALANCE"), { balance: 700 });
        assert.equal((await stored(c._id)).isActive, true);
    });
});

describe("debts of switched-off customers are counted", () => {
    test("every total is the same before and after, the rows are marked, and it can be collected", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const a = await addCustomer(ctx, 700);
        await addCustomer(ctx, 300);

        const before_ = await toReceive(ctx.api);
        assert.deepEqual(before_, {
            payments: 1000, paymentsCount: 2, home: 1000, profitLoss: 1000, summary: 1000, dues: 1000,
            comprehensive: [1000, 2], branches: 1000,
        });
        const staffBefore = await toReceive(manager.api, false);
        await switchOffOldWay(a._id);
        assert.deepEqual(await toReceive(ctx.api), before_);
        assert.deepEqual(await toReceive(manager.api, false), staffBefore);

        const rows = is(await manager.api.get("/payments/outstanding"), 200);
        assert.deepEqual(rows.map((r) => [r.currentBalance, r.isActive, r.percentOfTotal]), [[700, false, 70], [300, true, 30]]);
        const dues = is(await ctx.api.get("/reports/period/customer-dues"), 200).customers;
        assert.deepEqual(dues.map((r) => r.isActive), [false, true]);
        assert.equal(is(await manager.api.get(`/payments/customer/${a._id}`), 200).customer.isActive, false);
        // The plain customer list still leaves switched-off people out
        assert.equal(is(await ctx.api.get("/customers"), 200).length, 1);

        // Collected while still switched off
        const paid = is(await manager.api.post("/payments", { customerId: a._id, branchId: String(ctx.branch._id), amount: 700 }), 201);
        assert.equal(paid.currentBalance, 0);
        const after_ = await toReceive(ctx.api);
        assert.equal(after_.payments, 300);
        assert.equal(after_.paymentsCount, 1);
        assert.equal(after_.home, 300);
    });

    test("an offline credit sale for a customer switched off meanwhile is kept, and its debt shows", async () => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 5, 100);
        const c = await addCustomer(ctx);
        is(await ctx.api.delete(`/customers/${c._id}`), 200);
        is(await cashier.api.post("/sales", {
            ...cashSale(ctx, item._id, 1), paymentType: "credit", customerId: c._id, amountPaid: 0,
            offline: true, soldAt: new Date(Date.now() - 60000).toISOString(),
        }, { "Idempotency-Key": "off-1" }), 201);
        const totals = await toReceive(ctx.api);
        assert.equal(totals.payments, 150);
        assert.equal(totals.home, 150);
        assert.equal(totals.dues, 150);
    });
});

describe("day close: an opening amount that differs from the suggested one", () => {
    const shop = async (left = 5000) => {
        const ctx = await seedOrg();
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const own = is(await ctx.api.post("/day-close", {
            branchId: String(ctx.branch._id), date: addDays(TODAY, -1), countedCash: left, leftInDrawer: left, openingCash: left, note: "start",
        }), 201);
        return { ctx, cashier, own };
    };

    test("lower by 4,000: note needed, then the record shows both amounts", async () => {
        const { ctx, cashier, own } = await shop();
        assert.equal(own.openingSuggested, null, "nothing to suggest on the first close");
        const body = { countedCash: 1000, openingCash: 1000, leftInDrawer: 1000 };
        for (const extra of [{}, { note: "" }, { note: "   " }]) {
            const res = await cashier.api.post("/day-close", { ...body, ...extra });
            is(res, 400, "OPENING_NOTE_REQUIRED");
            assert.deepEqual(res.body.errors, { note: res.body.message });
            assert.match(res.body.message, /1000.*5000/);
        }
        assert.equal(await M("DayClose").countDocuments({ organizationId: ctx.org._id }), 1);

        const saved = is(await cashier.api.post("/day-close", { ...body, note: "Owner took 4,000" }), 201);
        assert.equal(saved.openingCash, 1000);
        assert.equal(saved.openingSuggested, 5000);
        assert.equal(saved.difference, 0);
        const pending = is(await ctx.api.get("/day-close/pending"), 200).closes[0];
        assert.equal(pending.openingSuggested, 5000);
        const listed = is(await ctx.api.get(`/day-close?month=${TODAY.slice(0, 7)}`), 200).closes.find((c) => c.date === TODAY);
        assert.equal(listed.openingSuggested, 5000);
    });

    test("the owner needs a note too; exactly Rs 500 does not; higher counts as well", async () => {
        const { ctx, cashier } = await shop();
        is(await ctx.api.post("/day-close", { branchId: String(ctx.branch._id), countedCash: 5500.01, openingCash: 5500.01 }), 400, "OPENING_NOTE_REQUIRED");
        is(await cashier.api.post("/day-close", { countedCash: 4499.99, openingCash: 4499.99 }), 400, "OPENING_NOTE_REQUIRED");
        assert.equal(is(await cashier.api.post("/day-close", { countedCash: 4500, openingCash: 4500 }), 201).openingSuggested, 5000);
    });

    test("an old app that sends no opening amount closes as before", async () => {
        const { cashier } = await shop();
        const saved = is(await cashier.api.post("/day-close", { countedCash: 5000 }), 201);
        assert.equal(saved.openingCash, 5000);
        assert.equal(saved.openingSuggested, 5000);
        assert.equal(saved.difference, 0);
    });

    test("the app cannot send its own suggested amount", async () => {
        const { cashier } = await shop();
        is(await cashier.api.post("/day-close", { countedCash: 1000, openingCash: 1000, openingSuggested: 1000 }), 400, "VALIDATION_ERROR");
    });

    test("a cash difference alone keeps its old answer; nothing suggested needs no note", async () => {
        const { cashier } = await shop();
        is(await cashier.api.post("/day-close", { countedCash: 1000, openingCash: 5000 }), 400, "BUSINESS_RULE");
        const fresh = await seedOrg();
        const saved = is(await fresh.api.post("/day-close", { branchId: String(fresh.branch._id), countedCash: 9000, openingCash: 9000 }), 201);
        assert.equal(saved.openingSuggested, null);
    });

    test("sent back and closed again: the attempt keeps its amount; a close from before this has null", async () => {
        const { ctx, cashier } = await shop();
        const first = is(await cashier.api.post("/day-close", { countedCash: 1000, openingCash: 1000, note: "?" }), 201);
        is(await ctx.api.post(`/day-close/${first.id}/reject`, { reason: "Count again" }), 200);
        is(await cashier.api.post("/day-close", { countedCash: 1000, openingCash: 1000 }), 400, "OPENING_NOTE_REQUIRED");
        const again = is(await cashier.api.post("/day-close", { countedCash: 5000, openingCash: 5000 }), 201);
        assert.equal(again.openingSuggested, 5000);
        assert.equal(again.attempts[0].openingSuggested, 5000);
        assert.equal(again.attempts[0].openingCash, 1000);

        await M("DayClose").collection.updateOne({ _id: new mongoose.Types.ObjectId(first.id) }, { $unset: { openingSuggested: "" } });
        const old = is(await ctx.api.get(`/day-close?month=${TODAY.slice(0, 7)}`), 200).closes.find((c) => c.date === TODAY);
        assert.equal(old.openingSuggested, null);
        assert.equal(old.openingCash, 5000);
    });
});

describe("names and own salary", () => {
    /** A person made the normal way: a login with a linked employee record. */
    const person = async (ctx, role = "manager") => {
        const staff = await staffUser(ctx, role, ctx.branch._id);
        const employee = await M("Employee").create({
            organizationId: ctx.org._id, branchId: ctx.branch._id, userId: staff.user._id, name: "Payroll Name", monthlySalary: 40000,
        });
        return { ...staff, employee };
    };
    const profileBody = (user, over = {}) => ({ firstName: user.firstName, lastName: user.lastName, email: `${user._id}@example.com`, ...over });

    test("staff cannot change their first or last name, and nothing is saved", async () => {
        const ctx = await seedOrg();
        for (const role of ["manager", "cashier"]) {
            const { user, api } = await person(ctx, role);
            for (const over of [{ firstName: "Ahmed" }, { lastName: "Khan" }]) {
                is(await api.put("/account/profile", profileBody(user, { ...over, phone: "03001234567" })), 403, "NAME_OWNER_ONLY");
            }
            const now = await M("User").findById(user._id).lean();
            assert.equal(`${now.firstName} ${now.lastName}`, `${role} Test`);
            assert.equal(now.phone, null);
        }
    });

    test("the same name again (an old app's form) still saves phone and email", async () => {
        const ctx = await seedOrg();
        const { user, api, employee } = await person(ctx);
        const res = await api.put("/account/profile", {
            firstName: ` ${user.firstName} `, lastName: user.lastName, email: "new.mail@example.com", phone: "03001234567",
        });
        is(res, 200);
        assert.equal(res.body.user.email, "new.mail@example.com");
        assert.equal(res.body.user.firstName, user.firstName);
        assert.ok(res.body.user.phone);
        const linked = await M("Employee").findById(employee._id).lean();
        assert.equal(linked.phone, res.body.user.phone);
        assert.equal(linked.name, "Payroll Name", "the payroll name is the owner's");
    });

    test("the owner renames themselves and their staff", async () => {
        const ctx = await seedOrg();
        const { user } = await person(ctx);
        const own = await ctx.api.put("/account/profile", profileBody(ctx.admin, { firstName: "Malik" }));
        is(own, 200);
        assert.equal(own.body.user.firstName, "Malik");
        assert.equal(is(await ctx.api.put(`/staff/${user._id}`, { firstName: "Bilal" }), 200).firstName, "Bilal");
    });

    test("the profile shows the linked employee only, never a namesake", async () => {
        const ctx = await seedOrg();
        const unlinked = await staffUser(ctx, "cashier", ctx.branch._id); // "cashier Test"
        await M("Employee").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name: "cashier Test", monthlySalary: 77000 });
        const data = is(await unlinked.api.get("/account/profile"), 200);
        assert.equal("employee" in data, false);
        assert.equal(data.user.role, "cashier");

        const linked = await person(ctx);
        const mine = is(await linked.api.get("/account/profile"), 200);
        assert.equal(mine.employee.monthlySalary, 40000);
    });

    test("staff cannot pay their own salary; colleagues and the owner still can", async () => {
        const ctx = await seedOrg();
        const me = await person(ctx);
        const other = await person(ctx, "cashier");
        const pay = (api, employee, over = {}) => api.post("/salary", { employeeId: String(employee._id), month: TODAY.slice(0, 7), amount: 1000, ...over });

        is(await pay(me.api, me.employee), 403, "SALARY_OWN_RECORD");
        is(await pay(me.api, me.employee, { isBonus: true, note: "Eid" }), 403, "SALARY_OWN_RECORD");
        is(await me.api.post("/salary-payments", { employeeId: String(me.employee._id), month: TODAY.slice(0, 7), amount: 1 }), 403, "SALARY_OWN_RECORD");
        assert.equal(await M("SalaryPayment").countDocuments({ organizationId: ctx.org._id }), 0);

        is(await pay(me.api, other.employee), 201);
        is(await pay(ctx.api, me.employee), 201);
    });
});

describe("reversing a salary payment", () => {
    test("staff cannot reverse their own; a colleague's and the owner's reversal still work", async () => {
        const ctx = await seedOrg();
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        const colleague = await staffUser(ctx, "cashier", ctx.branch._id);
        const paid = async (userId) => {
            const employee = await M("Employee").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, userId, name: "Person", monthlySalary: 40000 });
            return is(await ctx.api.post("/salary", { employeeId: String(employee._id), month: TODAY.slice(0, 7), amount: 1000 }), 201)._id;
        };
        const reverse = (api, id, path = "salary") => api.post(`/${path}/${id}/reverse`, { paymentIndex: 0, reason: "Wrong month" });
        const own = await paid(manager.user._id);
        const other = await paid(colleague.user._id);

        for (const path of ["salary", "salary-payments"]) {
            const res = await reverse(manager.api, own, path);
            is(res, 403, "SALARY_OWN_RECORD");
            assert.equal(res.body.message, "You can't reverse your own salary payment. Ask the owner to do it.");
        }
        const kept = await M("SalaryPayment").findById(own).lean();
        assert.equal(kept.amount, 1000);
        assert.equal(kept.payments.length, 1);

        is(await reverse(manager.api, other), 200);
        assert.equal(is(await reverse(ctx.api, own), 200).amount, 0);
    });
});

describe("stock report without cost rights", () => {
    const VALUE_KEYS = ["stockValue", "value", "valueAdded", "valueRemoved"];
    const keysIn = (v, out = new Set()) => {
        if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.add(k); keysIn(x, out); }
        return out;
    };

    test("value fields are absent, everything else is the same; with cost rights nothing changes", async () => {
        const ctx = await seedOrg();
        const cheap = await createItem(ctx, { costPrice: 1, sellingPrice: 5 });
        const dear = await createItem(ctx, { costPrice: 100 });
        await stockIn(ctx, cheap._id, 50, 1);
        await stockIn(ctx, dear._id, 10, 100);
        is(await ctx.api.post("/stock/adjustments", { itemId: dear._id, branchId: String(ctx.branch._id), quantityChange: -1, reason: "damaged" }), 201);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        is(await ctx.api.put(`/permissions/users/${cashier.user._id}`, { permissions: { reports: { lowStock: true } } }), 200);
        const path = `/reports/period/stock?branchId=${ctx.branch._id}`;

        const full = is(await ctx.api.get(path), 200);
        for (const k of VALUE_KEYS) assert.ok(keysIn(full).has(k), k);
        assert.equal(full.onHand.stockValue, 950);
        assert.deepEqual(is(await manager.api.get(path), 200), full);

        const res = await cashier.api.get(path);
        const data = is(res, 200);
        for (const k of VALUE_KEYS) {
            assert.equal(keysIn(data).has(k), false, k);
            assert.equal(keysIn(res.body.compare).has(k), false, k);
        }
        assert.equal(data.onHand.units, 59);
        assert.equal(data.movements.total.purchased.units, full.movements.total.purchased.units);
        assert.equal(data.movements.total.adjusted.removed, 1);
        assert.deepEqual(full.onHand.slowMovers.map((s) => s.quantity), [9, 50], "by value");
        assert.deepEqual(data.onHand.slowMovers.map((s) => s.quantity), [50, 9], "by quantity: the order gives nothing away");

        // The right to add purchases shows cost again
        is(await ctx.api.put(`/permissions/users/${cashier.user._id}`, { permissions: { reports: { lowStock: true }, stock: { addPurchase: true } } }), 200);
        assert.equal(is(await cashier.api.get(path), 200).onHand.stockValue, 950);
    });
});

describe("access rights that do nothing", () => {
    const APPROVE_ONLY = { adjustments: ["approve"], stockCounts: ["approve"] };
    const ROLES = ["manager", "cashier"];

    test("both endpoints name them, and saving them still works", async () => {
        const ctx = await seedOrg();
        for (const role of ROLES) {
            assert.deepEqual(is(await ctx.api.get(`/permissions/roles/${role}`), 200).notUsed, APPROVE_ONLY);
            const { user } = await staffUser(ctx, role, ctx.branch._id);
            assert.deepEqual(is(await ctx.api.get(`/permissions/users/${user._id}`), 200).notUsed, APPROVE_ONLY);
        }
        const saved = is(await ctx.api.put("/permissions/roles/manager", { permissions: { adjustments: { approve: true } } }), 200);
        assert.equal(saved.permissions.adjustments.approve, true);
    });

    test("rights of a feature the shop does not have are left out, like in the catalog", () => {
        assert.deepEqual(unusedPermissions(app, "manager", ["stockCounts"]), { adjustments: ["approve"] });
    });

    test("every right is asked for by a route, except the ones a controller reads", () => {
        const rights = routeRights(app);
        const all = Object.entries(PERMISSION_CATALOG).flatMap(([m, actions]) => actions.map((a) => `${m}.${a}`));
        // A right added here must work inside a controller, or it does nothing.
        assert.deepEqual(all.filter((k) => !rights.has(k)), ["sales.editPrice"]);
        assert.deepEqual([...rights.keys()].filter((k) => !all.includes(k)), [], "a guard asks for a right nobody can be given");
    });

    test("the list agrees with what the server really answers a person with every right", async () => {
        const REFUSED = "You do not have permission to perform this action"; // authorization()
        const everything = Object.fromEntries(Object.entries(PERMISSION_CATALOG)
            .map(([m, actions]) => [m, Object.fromEntries(actions.map((a) => [a, true]))]));
        const ctx = await seedOrg();
        const routes = app.router.stack.flatMap((l) => l.handle?.stack ?? []).map((l) => l.route).filter(Boolean);

        for (const role of ROLES) {
            is(await ctx.api.put(`/permissions/roles/${role}`, { permissions: everything }), 200);
            const { api } = await staffUser(ctx, role, ctx.branch._id);
            const letIn = new Map(); // right → did any route let this person in
            for (const route of routes) {
                const guard = route.stack.map((l) => l.handle.permission).find(Boolean);
                if (!guard) continue;
                const key = `${guard.module}.${guard.action}`;
                const url = [].concat(route.path)[0].replace(/:\w+/g, "0123456789abcdef01234567");
                const res = await api[Object.keys(route.methods)[0]](url, {});
                const refused = res.status === 403 && res.body.message === REFUSED;
                letIn.set(key, Boolean(letIn.get(key)) || !refused);
            }
            assert.ok(letIn.size > 40, "the guards carry their right");
            const nothing = [...letIn].filter(([, ok]) => !ok).map(([k]) => k).sort();
            const listed = Object.entries(unusedPermissions(app, role)).flatMap(([m, actions]) => actions.map((a) => `${m}.${a}`)).sort();
            assert.deepEqual(listed, nothing, role);
        }
    });
});
