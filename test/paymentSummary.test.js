// QA fix A6 (item 10): the paginated outstanding summary used string ids in
// aggregate() and so always showed 0. It must equal the sum of the balances.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, addBranch, staffUser } from "./helpers.js";
import { M, id, customer } from "./reportFixtures.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

const get = async (api, q = "") => {
    const res = await api.get(`/payments/outstanding${q}`);
    assert.equal(res.status, 200, res.body.message);
    return res.body;
};

async function setup() {
    const ctx = await seedOrg();
    const b2 = await addBranch(ctx, "Second");
    await customer(ctx, ctx.branch, "Aslam", 600);
    await customer(ctx, ctx.branch, "Bilal", 300);
    await customer(ctx, b2._id, "Chand", 100);
    await customer(ctx, ctx.branch, "Zero", 0);
    return { ctx, b2 };
}

describe("payments outstanding summary", () => {
    test("paginated total equals the sum of balances (all branches)", async () => {
        const { ctx } = await setup();
        const body = await get(ctx.api, "?page=1&limit=1");
        assert.equal(body.data.length, 1);
        assert.equal(body.summary.totalOutstanding, 1000);
        assert.equal(body.summary.customerCount, 3);
        assert.equal(body.pagination.total, 3);
        // Largest balance first: 600 of 1000.
        assert.equal(body.data[0].percentOfTotal, 60);
    });

    test("branch filter, and the unpaginated call agrees", async () => {
        const { ctx, b2 } = await setup();
        const paged = await get(ctx.api, `?page=1&limit=10&branchId=${id(ctx.branch)}`);
        assert.equal(paged.summary.totalOutstanding, 900);
        assert.equal(paged.summary.customerCount, 2);
        const all = await get(ctx.api, `?branchId=${id(ctx.branch)}`);
        assert.deepEqual(all.summary, paged.summary);
        assert.deepEqual(paged.data.map((c) => c.percentOfTotal), [66.67, 33.33]);
        const one = await get(ctx.api, `?page=1&limit=10&branchId=${id(b2)}`);
        assert.equal(one.summary.totalOutstanding, 100);
        assert.equal(one.data[0].percentOfTotal, 100);
    });

    test("a search narrows the rows but not the total or the percentages", async () => {
        const { ctx } = await setup();
        const body = await get(ctx.api, "?page=1&limit=10&search=bilal");
        assert.equal(body.data.length, 1);
        assert.equal(body.pagination.total, 1);
        assert.equal(body.summary.totalOutstanding, 1000);
        assert.equal(body.data[0].percentOfTotal, 30);
    });

    test("a manager only sees the branch they belong to", async () => {
        const { ctx, b2 } = await setup();
        const mgr = await staffUser(ctx, "manager", b2._id);
        const body = await get(mgr.api, "?page=1&limit=10");
        assert.equal(body.summary.totalOutstanding, 100);
        assert.equal(body.summary.customerCount, 1);
    });

    test("no customers owing gives zeros and no divide by zero", async () => {
        const ctx = await seedOrg();
        const body = await get(ctx.api, "?page=1&limit=10");
        assert.equal(body.summary.totalOutstanding, 0);
        assert.equal(body.summary.customerCount, 0);
        assert.deepEqual(body.data, []);
    });

    test("collected this month starts at the Karachi month start", async () => {
        const { ctx } = await setup();
        const cust = await M("Customer").findOne({ name: "Aslam" });
        const monthStart = localMidnight(`${todayLocal().slice(0, 7)}-01`);
        const mk = (amount, createdAt) => M("LedgerEntry").collection.insertOne({
            organizationId: ctx.org._id, branchId: ctx.branch._id, customerId: cust._id,
            type: "payment", amount, createdAt, updatedAt: createdAt,
        });
        await mk(40, new Date(monthStart.getTime() - 60e3)); // last month, Karachi
        await mk(25, new Date(monthStart.getTime() + 60e3)); // this month
        const body = await get(ctx.api, "?page=1&limit=10");
        assert.equal(body.summary.totalCollectedThisMonth, 25);
        assert.ok(addDays(todayLocal(), 0));
    });
});
