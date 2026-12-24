// Phase 8: days in Pakistan time, totals of everything (not one page), search
// as plain text, removing a barcode, and clear answers for broken bodies.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startApp, stopApp, seedOrg, addBranch, staffUser, createItem, stockIn } from "./helpers.js";
import { M, id, saleAt, returnAt, paymentAt, expense, customer, line, cash } from "./reportFixtures.js";
import { dateFilter, dayRange } from "../src/utils/controllerHelpers.js";
import { phonePattern } from "../src/utils/personSearch.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const pk = (day, time) => new Date(`${day}T${time}+05:00`);
const q = encodeURIComponent;
const ok = async (req) => {
    const res = await req;
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
    return res.body;
};

describe("day ranges", () => {
    test("a plain day is the whole Pakistan day, a full time is exact", () => {
        const plain = dayRange("2026-12-01", "2026-12-31");
        assert.equal(plain.start.toISOString(), "2026-11-30T19:00:00.000Z");
        assert.equal(plain.end.toISOString(), "2026-12-31T19:00:00.000Z");
        const f = dateFilter("2026-12-01T10:00:00.000Z", "2026-12-01T12:00:00.000Z");
        assert.equal(f.$gte.toISOString(), "2026-12-01T10:00:00.000Z");
        assert.equal(f.$lt.toISOString(), "2026-12-01T12:00:00.001Z", "the end time itself is included");
        assert.equal(dateFilter(undefined, undefined), null);
        assert.deepEqual(Object.keys(dateFilter(undefined, "2026-12-31")), ["$lt"]);
    });

    test("sales at 00:30 on the 1st and 23:30 on the last day are in that month, everywhere", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 100, 100);
        const sell = (qty, when) => saleAt(ctx, cash(ctx.branch, [line(A._id, qty, 150)]), when);
        await sell(1, pk("2026-10-31", "23:30:00"));
        const first = await sell(2, pk("2026-11-01", "00:30:00"));
        const last = await sell(4, pk("2026-11-30", "23:30:00"));
        await sell(8, pk("2026-12-01", "00:30:00"));
        await returnAt(ctx, first._id, [{ itemId: id(A), quantity: 1 }], pk("2026-11-01", "00:45:00"));
        await expense(ctx, ctx.branch, "rent", 10, "2026-11-30");
        await expense(ctx, ctx.branch, "misc", 5, pk("2026-12-01", "00:30:00").toISOString());

        const nov = "startDate=2026-11-01&endDate=2026-11-30";
        const list = await ok(ctx.api.get(`/sales?${nov}`));
        assert.deepEqual(list.data.map((s) => s._id), [last._id, first._id]);
        assert.equal(list.pagination.total, 2);

        const pl = (await ok(ctx.api.get(`/reports/profit-loss?${nov}`))).data;
        assert.equal(pl.salesBeforeReturns, 900);
        assert.equal(pl.totalRevenue, 750);
        assert.equal(pl.totalExpenses, 10);
        assert.equal(pl.startDate, "2026-11-01T00:00:00.000Z", "response dates keep their form");
        assert.equal(pl.endDate, "2026-11-30T00:00:00.000Z");

        const cmp = (await ok(ctx.api.get(`/reports/branch-comparison?${nov}`))).data;
        assert.equal(cmp.branches[0].totalRevenue, 750);
        assert.equal(cmp.branches[0].totalExpenses, 10);

        // Same numbers as the period report, which was already right.
        const period = (await ok(ctx.api.get("/reports/period/business-summary?period=month&date=2026-11-10&compare=none"))).data;
        assert.equal(period.netSales, 750);

        const exp = await ok(ctx.api.get(`/expenses?${nov}`));
        assert.equal(exp.summary.totalAmount, 10);

        // One single day
        const day = (await ok(ctx.api.get("/reports/profit-loss?startDate=2026-12-01&endDate=2026-12-01"))).data;
        assert.equal(day.totalRevenue, 1200);
        // Backwards is still refused
        assert.equal((await ctx.api.get("/reports/profit-loss?startDate=2026-12-02&endDate=2026-12-01")).status, 400);
        assert.equal((await ctx.api.get("/sales?startDate=hello")).status, 400);
    });

    test("full ISO times keep their exact meaning (sales, profit)", async () => {
        const ctx = await seedOrg();
        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 100, 100);
        const at = pk("2026-11-10", "14:00:00");
        const s = await saleAt(ctx, cash(ctx.branch, [line(A._id, 1, 150)]), at);
        await saleAt(ctx, cash(ctx.branch, [line(A._id, 1, 150)]), pk("2026-11-11", "02:00:00"));
        // What the Counter's "Today's sales" sends: the local day as two instants.
        const range = `startDate=${q("2026-11-09T19:00:00.000Z")}&endDate=${q("2026-11-10T18:59:59.999Z")}`;
        assert.deepEqual((await ok(ctx.api.get(`/sales?${range}`))).data.map((x) => x._id), [s._id]);
        const exact = `startDate=${q(at.toISOString())}&endDate=${q(at.toISOString())}`;
        assert.equal((await ok(ctx.api.get(`/sales?${exact}`))).data.length, 1);
        assert.equal((await ok(ctx.api.get(`/reports/profit-loss?${exact}`))).data.totalRevenue, 150);
    });

    test("customer ledger, transfers, corrections and counts use the same day", async () => {
        const ctx = await seedOrg();
        const c = await customer(ctx, ctx.branch, "Ali", 1000);
        await paymentAt(ctx, c, ctx.branch, 100, pk("2026-11-01", "00:30:00"));
        await paymentAt(ctx, c, ctx.branch, 200, pk("2026-11-30", "23:30:00"));
        await paymentAt(ctx, c, ctx.branch, 300, pk("2026-12-01", "00:30:00"));
        const led = await ok(ctx.api.get(`/payments/customer/${id(c)}?startDate=2026-11-01&endDate=2026-11-30`));
        assert.deepEqual(led.data.entries.map((e) => e.amount), [100, 200]);

        const A = await createItem(ctx);
        await stockIn(ctx, A._id, 5, 100);
        const count = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) });
        assert.equal(count.status, 201, count.body.message);
        await M("StockCount").collection.updateMany({ organizationId: ctx.org._id }, { $set: { createdAt: pk("2026-11-01", "00:30:00") } });
        assert.equal((await ok(ctx.api.get("/stock-counts?startDate=2026-11-01"))).pagination.total, 1);
        assert.equal((await ok(ctx.api.get("/stock-counts?endDate=2026-10-31"))).pagination.total, 0);
        await ok(ctx.api.get("/transfers?startDate=2026-11-01&endDate=2026-11-30"));
        await ok(ctx.api.get("/stock/adjustments?startDate=2026-11-01&endDate=2026-11-30"));
    });
});

describe("totals of everything that matches", () => {
    test("201 expenses", async () => {
        const ctx = await seedOrg();
        const B2 = await addBranch(ctx);
        const doc = (i, more = {}) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, createdBy: ctx.admin._id,
            category: i % 2 ? "rent" : "misc", amount: 10.1, date: new Date("2026-11-15T00:00:00Z"), ...more,
        });
        await M("Expense").insertMany([
            ...Array.from({ length: 201 }, (_, i) => doc(i)),
            doc(0, { branchId: B2._id, amount: 1000 }),
            doc(0, { date: pk("2026-12-01", "00:10:00"), amount: 7 }),
        ]);
        const nov = "startDate=2026-11-01&endDate=2026-11-30";
        const res = await ok(ctx.api.get(`/expenses?${nov}&branchId=${id(ctx.branch)}&limit=200`));
        assert.equal(res.data.length, 200);
        assert.deepEqual(res.summary, {
            totalAmount: 2030.1, count: 201,
            byCategory: [{ category: "misc", amount: 1020.1, count: 101 }, { category: "rent", amount: 1010, count: 100 }],
        });
        assert.deepEqual(res.pagination, { total: 201, page: 1, limit: 200, totalPages: 2 });
        assert.equal((await ok(ctx.api.get(`/expenses?${nov}`))).summary.totalAmount, 3030.1);
        assert.deepEqual((await ok(ctx.api.get(`/expenses?${nov}&category=rent`))).summary.byCategory.map((c) => c.category), ["rent"]);
        const none = await ok(ctx.api.get("/expenses?endDate=2020-01-01"));
        assert.deepEqual(none.summary, { totalAmount: 0, count: 0, byCategory: [] });
        assert.equal(none.pagination.totalPages, 0);
        // Staff get the totals of their own branch only
        const mgr = await staffUser(ctx, "manager", B2._id);
        assert.equal((await ok(mgr.api.get(`/expenses?${nov}&branchId=${id(ctx.branch)}`))).summary.totalAmount, 1000);
    });

    test("customers over one page", async () => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const B2 = await addBranch(ctx);
        const doc = (i, more = {}) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, name: `Cust ${String(i).padStart(3, "0")}`,
            phone: null, currentBalance: 0, ...more,
        });
        await M("Customer").insertMany([
            ...Array.from({ length: 30 }, (_, i) => doc(i, { currentBalance: 100.1 })),
            doc(90, { currentBalance: -500 }), doc(91),
            doc(92, { branchId: B2._id, currentBalance: 50 }),
            doc(93, { isActive: false, currentBalance: 25 }),
            doc(94, { organizationId: other.org._id, branchId: other.branch._id, currentBalance: 9999 }),
        ]);
        const res = await ok(ctx.api.get("/customers?page=2&limit=20"));
        assert.deepEqual(res.summary, { totalBalance: 3053, withBalanceCount: 31, activeCount: 33, count: 33 });
        assert.equal(res.pagination.total, 33);
        assert.equal(res.data.length, 13);
        assert.deepEqual((await ok(ctx.api.get("/customers?page=1&includeInactive=true"))).summary,
            { totalBalance: 3078, withBalanceCount: 32, activeCount: 33, count: 34 });
        assert.equal((await ok(ctx.api.get(`/customers?page=1&branchId=${id(B2)}`))).summary.totalBalance, 50);
        assert.equal((await ok(ctx.api.get("/customers?page=1&search=092"))).summary.count, 1);
        const all = await ok(ctx.api.get("/customers"));
        assert.equal(all.data.length, 33);
        assert.equal(all.pagination, undefined);
        assert.equal(all.summary.count, 33);
        assert.deepEqual((await ok(ctx.api.get("/customers?page=1&search=zzz"))).summary,
            { totalBalance: 0, withBalanceCount: 0, activeCount: 0, count: 0 });
        const cashier = await staffUser(ctx, "manager", B2._id);
        assert.equal((await ok(cashier.api.get("/customers?page=1"))).summary.totalBalance, 50);
    });

    test("products over one page; the margin only with cost rights", async () => {
        const ctx = await seedOrg();
        const cat2 = await M("Category").create({ organizationId: ctx.org._id, name: "Seeds" });
        const doc = (i, more = {}) => ({ organizationId: ctx.org._id, categoryId: ctx.category._id, name: `P ${i}`, costPrice: 60, sellingPrice: 100, ...more });
        await M("Item").insertMany([
            ...Array.from({ length: 25 }, (_, i) => doc(i)),
            ...Array.from({ length: 5 }, (_, i) => doc(100 + i, { categoryId: cat2._id, costPrice: 90 })),
            doc(200, { isActive: false }),
        ]);
        const all = await ok(ctx.api.get("/items?page=1&limit=20"));
        assert.equal(all.data.length, 20);
        assert.equal(all.summary.count, 30);
        assert.equal(all.summary.allCategoriesCount, 30);
        assert.equal(all.summary.avgMargin, 35);
        assert.deepEqual(new Map(all.summary.byCategory.map((c) => [c.categoryId, c.count])),
            new Map([[id(ctx.category), 25], [id(cat2), 5]]));

        const seeds = await ok(ctx.api.get(`/items?page=1&categoryId=${id(cat2)}`));
        assert.equal(seeds.pagination.total, 5);
        assert.equal(seeds.summary.count, 5);
        assert.equal(seeds.summary.avgMargin, 10);
        assert.equal(seeds.summary.allCategoriesCount, 30, "the other categories keep their numbers");
        assert.equal(seeds.summary.byCategory.length, 2);

        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        const seen = await ok(cashier.api.get("/items?page=1"));
        assert.deepEqual(Object.keys(seen.summary).sort(), ["allCategoriesCount", "byCategory", "count"]);
        assert.equal((await ok(ctx.api.get("/items"))).summary, undefined, "the full list for pickers is as before");
    });

    test("201 salaries load page by page, each once; employees all at once", async () => {
        const ctx = await seedOrg();
        const createdAt = new Date("2026-11-30T10:00:00Z");
        const emps = await M("Employee").insertMany(Array.from({ length: 201 }, (_, i) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, name: `E ${i}`, monthlySalary: 100,
        })));
        await M("SalaryPayment").collection.insertMany(emps.map((e) => ({
            organizationId: ctx.org._id, branchId: ctx.branch._id, employeeId: e._id, month: "2026-11",
            amount: 100, paidOn: createdAt, status: "paid", createdBy: ctx.admin._id, createdAt, updatedAt: createdAt,
        })));
        assert.equal((await ok(ctx.api.get("/employees"))).data.length, 201);
        const p1 = await ok(ctx.api.get("/salary?month=2026-11&limit=200"));
        const p2 = await ok(ctx.api.get("/salary?month=2026-11&limit=200&page=2"));
        assert.deepEqual(p1.pagination, { total: 201, page: 1, limit: 200, totalPages: 2 });
        assert.equal(new Set([...p1.data, ...p2.data].map((p) => p.employeeId._id)).size, 201);
    });
});

describe("search", () => {
    test("special letters are plain text in every search", async () => {
        const ctx = await seedOrg();
        const names = ["Dettol (250ml)", "C++ tool", "50.5 kg bag", "5*5 tile", "Plain"];
        for (const [i, name] of names.entries()) {
            await createItem(ctx, { name, barcode: `B.${i}` });
            await customer(ctx, ctx.branch, name);
            await M("Employee").create({ organizationId: ctx.org._id, branchId: ctx.branch._id, name, monthlySalary: 1 });
            await M("Supplier").create({ organizationId: ctx.org._id, name });
        }
        const found = async (path, s) => (await ok(ctx.api.get(`${path}${path.includes("?") ? "&" : "?"}search=${q(s)}`))).data.map((r) => r.name);
        for (const [s, want] of [["Dettol (250ml", names[0]], ["(", names[0]], ["C++", names[1]], ["+", names[1]], ["50.5", names[2]], ["5*5", names[3]], ["*", names[3]]]) {
            assert.deepEqual(await found("/items?page=1", s), [want], `items ${s}`);
            assert.deepEqual(await found("/customers?page=1", s), [want], `customers ${s}`);
            assert.deepEqual(await found("/suppliers", s), [want], `suppliers ${s}`);
        }
        assert.deepEqual(await found("/employees", "Dettol ("), [names[0]]);
        assert.deepEqual(await found("/items", "[a-z"), []);
        assert.deepEqual(await found("/items", "\\"), []);
        assert.deepEqual(await found("/items", "B.3"), [names[3]], "barcode");
        assert.equal((await found("/items", "  ")).length, 5, "only spaces = no search");
        await ok(ctx.api.get(`/stock?search=${q("(")}`));
        await ok(ctx.api.get(`/payments/outstanding?search=${q("(+")}`));
    });

    test("customers by any part of the name, or the phone in any style", async () => {
        const ctx = await seedOrg();
        const rows = [["Muhammad Ali Khan", "03001234567"], ["Old Style", "0300-1234567"], ["Plus Style", "+92 300 1234567"],
            ["Someone", "03219230012"], ["No Phone", null], ["Shop 12", "03330000000"]];
        await M("Customer").insertMany(rows.map(([name, phone]) => ({ organizationId: ctx.org._id, branchId: ctx.branch._id, name, phone, currentBalance: 5 })));
        const found = async (s) => {
            const a = (await ok(ctx.api.get(`/customers?page=1&search=${q(s)}`))).data.map((r) => r.name).sort();
            const b = (await ok(ctx.api.get(`/payments/outstanding?search=${q(s)}`))).data.map((r) => r.name).sort();
            assert.deepEqual(a, b, `Customers and Payments agree on ${s}`);
            return a;
        };
        const three = ["Muhammad Ali Khan", "Old Style", "Plus Style"];
        for (const s of ["03001234567", "0300 1234567", "0300-123-4567", "+923001234567", "+92 300 1234567", "0092 300 1234567",
            "923001234567", "3001234567", "0300", "+92 300", "1234567", "4567", "(0300) 1234567"]) {
            assert.deepEqual(await found(s), three, s);
        }
        assert.deepEqual(await found("ali kh"), ["Muhammad Ali Khan"]);
        assert.deepEqual(await found("12").then((x) => x.includes("Shop 12")), true);
        assert.deepEqual(await found("0321"), ["Someone"]);
        assert.ok((await found("9230012")).includes("Someone"), "without a + the digits also match inside a number");
        assert.deepEqual(await found("phone"), ["No Phone"]);
        assert.equal(phonePattern("Shop 12"), null);
        assert.equal(phonePattern("("), null);
        assert.equal(phonePattern("1".repeat(21)), null);
    });

    test("5,000 customers: the shop's index is used and other shops are not read", async (t) => {
        const ctx = await seedOrg();
        const other = await seedOrg();
        const make = (o, n) => Array.from({ length: n }, (_, i) => ({
            organizationId: o.org._id, branchId: o.branch._id, name: `Customer ${i} ${i % 50 ? "x" : "Khan"}`,
            phone: `03${String(100000000 + i * 7919).slice(0, 9)}`, currentBalance: i % 3, isActive: true,
        }));
        await M("Customer").insertMany(make(ctx, 5000));
        await M("Customer").insertMany(make(other, 5000));
        const { personSearch } = await import("../src/utils/personSearch.js");
        for (const s of ["khan", "0300 123"]) {
            const filter = { organizationId: ctx.org._id, isActive: true, $or: personSearch(s) };
            const stats = (await M("Customer").find(filter).sort({ name: 1 }).limit(20).explain("executionStats")).executionStats;
            assert.ok(stats.totalDocsExamined <= 5000, String(stats.totalDocsExamined));
            assert.ok(!JSON.stringify(stats).includes("COLLSCAN"));
            const agg = await M("Customer").aggregate([{ $match: filter }, { $count: "n" }]).explain("executionStats");
            assert.ok(!JSON.stringify(agg).includes("COLLSCAN"));
            const t0 = performance.now();
            const res = await ok(ctx.api.get(`/customers?page=1&search=${q(s)}`));
            t.diagnostic(`"${s}": ${stats.totalDocsExamined} docs read, find ${stats.executionTimeMillis} ms, whole request ${Math.round(performance.now() - t0)} ms, ${res.summary.count} found`);
        }
        const t0 = performance.now();
        await ok(ctx.api.get("/customers?page=1"));
        t.diagnostic(`no search: ${Math.round(performance.now() - t0)} ms`);
    });
});

describe("barcode", () => {
    test('"" or null removes it, and another product can take it', async () => {
        const ctx = await seedOrg();
        const a = await createItem(ctx, { barcode: "111" });
        const b = await createItem(ctx);
        const taken = await ctx.api.put(`/items/${b._id}`, { barcode: "111" });
        assert.equal(taken.status, 400);
        const cleared = await ok(ctx.api.put(`/items/${a._id}`, { barcode: "", name: "Renamed" }));
        assert.equal(cleared.data.name, "Renamed");
        assert.ok(!("barcode" in cleared.data));
        const raw = await M("Item").collection.findOne({ name: "Renamed" });
        assert.ok(!("barcode" in raw), "no empty text stays behind for the unique index");
        assert.equal((await ok(ctx.api.put(`/items/${b._id}`, { barcode: "111" }))).data.barcode, "111");
        assert.ok(!("barcode" in (await ok(ctx.api.put(`/items/${b._id}`, { barcode: null }))).data));
        await ok(ctx.api.put(`/items/${a._id}`, { barcode: " " })); // already without: no clash
        assert.equal((await ok(ctx.api.put(`/items/${a._id}`, { barcode: "111" }))).data.barcode, "111");
        assert.equal((await ok(ctx.api.put(`/items/${a._id}`, { sellingPrice: 200 }))).data.barcode, "111", "not sent = kept");
    });
});

describe("request bodies", () => {
    const send = (ctx, method, path, text) => request(app)[method](`/api/v1${path}`)
        .set("Authorization", `Bearer ${ctx.token}`).set("Content-Type", "application/json").send(text);

    test("broken JSON is 400, too large is 413", async () => {
        const ctx = await seedOrg();
        const broken = await send(ctx, "post", "/customers", '{"name": "Ali"');
        assert.equal(broken.status, 400);
        assert.equal(broken.body.code, "INVALID_JSON");
        assert.equal(broken.body.success, false);
        const big = await send(ctx, "post", "/customers", JSON.stringify({ name: "x".repeat(110 * 1024) }));
        assert.equal(big.status, 413);
        assert.equal(big.body.code, "TOO_LARGE");
    });

    test("only the count lines take a larger body", async (t) => {
        const ctx = await seedOrg();
        const items = await M("Item").insertMany(Array.from({ length: 2000 }, (_, i) => ({
            organizationId: ctx.org._id, categoryId: ctx.category._id, name: `I ${i}`, costPrice: 1, sellingPrice: 2,
        })));
        const count = await ctx.api.post("/stock-counts", { branchId: id(ctx.branch) });
        assert.equal(count.status, 201, count.body.message);
        const lines = items.map((i) => ({ itemId: id(i), countedQuantity: 1, secondsSinceFirstEdit: 500, secondsSinceLastEdit: 400 }));
        const text = JSON.stringify({ lines });
        assert.ok(text.length > 200 * 1024);
        const path = `/stock-counts/${count.body.data._id}/lines`;
        const t0 = performance.now();
        const saved = await ok(send(ctx, "put", path, text));
        t.diagnostic(`2,000 lines (${Math.round(text.length / 1024)} KB) saved in ${Math.round(performance.now() - t0)} ms`);
        assert.equal(saved.data.lines.filter((l) => l.countedQuantity === 1).length, 2000);
        assert.equal((await send(ctx, "post", "/stock-counts", text)).status, 413);
        const broken = await send(ctx, "put", path, "{");
        assert.equal(broken.body.code, "INVALID_JSON");
        const huge = await send(ctx, "put", path, `"${"x".repeat(1.1 * 1024 * 1024)}"`);
        assert.equal(huge.status, 413);
        assert.equal(huge.body.code, "TOO_LARGE");
    });
});
