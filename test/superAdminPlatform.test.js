// Super Admin platform pages: stats cards, signup trend and search.
// Days and months follow Karachi time, never UTC; subscription counts on the
// stats cards use the same $expr rule as the ?type= / ?subscription= filters.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { escapeRegex } from "../src/utils/escapeRegex.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";
import { endOfKarachiDay } from "../src/utils/subscription.js";

const M = (name) => mongoose.model(name);
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

let app;
let superToken;
let controller;
let counter = 0;

before(async () => {
    app = await startApp();
    controller = await import("../src/controller/superAdminController.js");

    const User = M("User");
    let superAdmin = await User.findOne({ role: "superAdmin" });
    if (!superAdmin) {
        try {
            superAdmin = await User.create({
                firstName: "Super", lastName: "Admin",
                email: process.env.SUPER_EMAIL,
                password: process.env.SUPER_PASS,
                role: "superAdmin",
            });
        } catch {
            superAdmin = await User.findOne({ role: "superAdmin" });
        }
    }
    superToken = jwt.sign(
        { id: superAdmin._id, role: "superAdmin", organizationId: null, branchId: null, tv: 0 },
        process.env.ACCESS_SECRET,
        { expiresIn: "1h" }
    );
});
after(async () => { await stopApp(); });

const get = (path, token = superToken) =>
    request(app).get(`/api/v1${path}`).set("Authorization", `Bearer ${token}`);

/** Insert an org directly so createdAt / paidUntil are exactly what we set. */
const insertOrg = async (fields = {}) => {
    counter += 1;
    const now = new Date();
    const doc = {
        name: `Platform Store ${counter}`,
        isActive: true,
        subscriptionPlan: "free",
        createdAt: now,
        updatedAt: now,
        ...fields,
    };
    const { insertedId } = await M("Organization").collection.insertOne(doc);
    return { _id: insertedId, ...doc };
};

describe("GET /admin/stats", () => {
    test("keeps the old fields and adds subscription counts", async () => {
        const res = await get("/admin/stats");
        assert.equal(res.status, 200, res.body.message);
        for (const key of [
            "totalOrganizations", "activeOrganizations", "suspendedOrganizations",
            "newOrganizationsThisMonth", "totalUsers", "totalBranches",
            "overdueOrganizations", "dueSoonOrganizations", "trialsEndingSoon",
        ]) {
            assert.equal(typeof res.body.data[key], "number", key);
        }
        assert.deepEqual(Object.keys(res.body.data.subscriptionCounts).sort(),
            ["active", "due_soon", "expired", "grace", "no_date", "unlimited"]);
        assert.deepEqual(Object.keys(res.body.data.typeCounts).sort(), ["paid", "trial", "unlimited"]);
    });

    test("subscriptionCounts, typeCounts and trialsEndingSoon match the list filters", async () => {
        const today = todayLocal();
        const day = (n) => endOfKarachiDay(addDays(today, n));
        // Legacy orgs (no stored type): date → paid, none → unlimited
        await insertOrg({ paidUntil: day(-10) });                  // paid, expired
        await insertOrg({ paidUntil: day(-1) });                   // paid, grace
        await insertOrg({ paidUntil: new Date(Date.now() + 2 * DAY) }); // paid, due_soon (UTC instant)
        await insertOrg({ paidUntil: day(40) });                   // paid, active
        await insertOrg();                                         // unlimited
        // Typed orgs
        await insertOrg({ subscriptionType: "trial", paidUntil: day(3) });   // trial ending soon
        await insertOrg({ subscriptionType: "trial", paidUntil: day(12) });  // trial active
        await insertOrg({ subscriptionType: "trial", paidUntil: day(-2), graceDays: 5 }); // trial grace
        await insertOrg({ subscriptionType: "paid" });                       // no_date
        await insertOrg({ subscriptionType: "unlimited", paidUntil: day(-100) }); // never blocked

        const stats = await get("/admin/stats");
        assert.equal(stats.status, 200, stats.body.message);
        const { subscriptionCounts: sc, typeCounts: tc, trialsEndingSoon, totalOrganizations } = stats.body.data;

        const total = async (q) => (await get(`/admin/organizations?limit=1&${q}`)).body.pagination.total;
        for (const status of Object.keys(sc)) {
            assert.equal(sc[status], await total(`subscription=${status}`), status);
        }
        for (const type of Object.keys(tc)) {
            assert.equal(tc[type], await total(`type=${type}`), type);
        }
        assert.equal(trialsEndingSoon, await total("type=trial&subscription=due_soon"));
        assert.ok(trialsEndingSoon >= 1);
        assert.ok(sc.expired >= 1 && sc.grace >= 2 && sc.due_soon >= 2 && sc.no_date >= 1 && sc.unlimited >= 2);

        const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
        assert.equal(sum(sc), totalOrganizations);
        assert.equal(sum(tc), totalOrganizations);

        // Kept for one release
        assert.equal(stats.body.data.overdueOrganizations, sc.grace + sc.expired);
        assert.equal(stats.body.data.dueSoonOrganizations, sc.due_soon);
    });

    test("new this month starts at Karachi midnight on the 1st, not UTC", async () => {
        const monthStart = controller.monthStartLocal(new Date());
        const before = await get("/admin/stats");

        // 00:30 Karachi on the 1st (19:30 UTC the day before): this month
        await insertOrg({ createdAt: new Date(monthStart.getTime() + 30 * 60 * 1000) });
        // 23:30 Karachi on the last day of last month: not this month
        await insertOrg({ createdAt: new Date(monthStart.getTime() - 30 * 60 * 1000) });

        const after = await get("/admin/stats");
        assert.equal(
            after.body.data.newOrganizationsThisMonth,
            before.body.data.newOrganizationsThisMonth + 1
        );
    });

    test("monthStartLocal: 23:30 Karachi on the month's last day stays in that month", () => {
        // 31 Jan 2026 23:30 Karachi = 31 Jan 18:30 UTC
        const lastDayLate = new Date("2026-01-31T18:30:00.000Z");
        assert.equal(
            controller.monthStartLocal(lastDayLate).toISOString(),
            "2025-12-31T19:00:00.000Z" // 1 Jan 2026 00:00 Karachi
        );
        // 1 Feb 2026 00:30 Karachi = 31 Jan 19:30 UTC → already February
        const firstDayEarly = new Date("2026-01-31T19:30:00.000Z");
        assert.equal(
            controller.monthStartLocal(firstDayEarly).toISOString(),
            "2026-01-31T19:00:00.000Z" // 1 Feb 2026 00:00 Karachi
        );
    });

    test("subscriptionFilterExpr: unknown values mean no filter", () => {
        assert.equal(controller.subscriptionFilterExpr({}), null);
        assert.equal(controller.subscriptionFilterExpr({ type: "gold", subscription: "overdue" }), null);
        assert.ok(controller.subscriptionFilterExpr({ type: "trial" }).$eq);
        assert.equal(controller.subscriptionFilterExpr({ type: "paid", subscription: "grace" }).$and.length, 2);
        assert.equal(controller.billingMatch, undefined);
    });

    test("only the super admin can read platform stats", async () => {
        const ctx = await seedOrg();
        const owner = await ctx.api.get("/admin/stats");
        assert.equal(owner.status, 403);
        const manager = await staffUser(ctx, "manager", ctx.branch._id);
        assert.equal((await manager.api.get("/admin/stats")).status, 403);
        const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
        assert.equal((await cashier.api.get("/admin/stats")).status, 403);
        const noToken = await request(app).get("/api/v1/admin/stats");
        assert.equal(noToken.status, 401);
    });
});

describe("GET /admin/signup-trend", () => {
    test("every day is a Karachi date, filled with 0, ending today", async () => {
        for (const days of [30, 90]) {
            const res = await get(`/admin/signup-trend?days=${days}`);
            assert.equal(res.status, 200, res.body.message);
            const trend = res.body.data;
            assert.equal(trend.length, days);
            assert.equal(trend[trend.length - 1].date, todayLocal());
            assert.equal(trend[0].date, addDays(todayLocal(), -(days - 1)));
            trend.forEach((row, i) => {
                assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/);
                assert.equal(typeof row.count, "number");
                if (i > 0) assert.equal(row.date, addDays(trend[i - 1].date, 1));
            });
        }
    });

    test("an org created just after Karachi midnight counts on that Karachi day", async () => {
        const today = todayLocal();
        const yesterday = addDays(today, -1);
        const before = await get("/admin/signup-trend?days=30");
        const countOn = (res, date) => res.body.data.find((r) => r.date === date)?.count ?? 0;

        // 00:10 Karachi today is still "yesterday" in UTC
        await insertOrg({ createdAt: new Date(localMidnight(today).getTime() + 10 * 60 * 1000) });
        // 23:50 Karachi yesterday
        await insertOrg({ createdAt: new Date(localMidnight(today).getTime() - 10 * 60 * 1000) });
        // Before the 30-day window: not counted anywhere
        await insertOrg({ createdAt: new Date(localMidnight(addDays(today, -29)).getTime() - HOUR) });

        const after = await get("/admin/signup-trend?days=30");
        assert.equal(countOn(after, today), countOn(before, today) + 1);
        assert.equal(countOn(after, yesterday), countOn(before, yesterday) + 1);
        const total = (res) => res.body.data.reduce((s, r) => s + r.count, 0);
        assert.equal(total(after), total(before) + 2);
    });
});

describe("search matches text literally", () => {
    test("escapeRegex escapes every special character", () => {
        const text = "a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o";
        assert.ok(new RegExp(`^${escapeRegex(text)}$`).test(text));
        assert.ok(!new RegExp(escapeRegex(".*")).test("anything"));
    });

    test("organizations: '(' and '.*' don't error and match literally", async () => {
        const literal = await insertOrg({ name: `Ali (Pvt) .* Traders ${Date.now()}` });

        const paren = await get(`/admin/organizations?search=${encodeURIComponent("(")}&limit=200`);
        assert.equal(paren.status, 200, paren.body.message);
        assert.ok(paren.body.data.length >= 1);
        assert.ok(paren.body.data.every((o) => o.name.includes("(")));
        assert.ok(paren.body.data.some((o) => String(o._id) === String(literal._id)));

        const star = await get(`/admin/organizations?search=${encodeURIComponent(".*")}&limit=200`);
        assert.equal(star.status, 200, star.body.message);
        assert.ok(star.body.data.every((o) => o.name.includes(".*")));
        assert.ok(star.body.data.some((o) => String(o._id) === String(literal._id)));
        const all = await get("/admin/organizations?limit=1");
        assert.ok(star.body.pagination.total < all.body.pagination.total);
    });

    test("users: '(' and '.*' don't error and match literally", async () => {
        const ctx = await seedOrg();
        const user = await M("User").create({
            firstName: "Bilal (Shop)", lastName: "Khan.*",
            email: `bilal.literal${Date.now()}@test.local`,
            password: "password123",
            role: "cashier",
            organizationId: ctx.org._id,
            branchId: ctx.branch._id,
        });

        const paren = await get(`/admin/users?search=${encodeURIComponent("(")}&limit=200`);
        assert.equal(paren.status, 200, paren.body.message);
        assert.ok(paren.body.data.some((u) => String(u._id) === String(user._id)));
        assert.ok(paren.body.data.every((u) =>
            [u.firstName, u.lastName, u.email].some((f) => f.includes("("))));

        const star = await get(`/admin/users?search=${encodeURIComponent(".*")}&limit=200`);
        assert.equal(star.status, 200, star.body.message);
        assert.ok(star.body.data.some((u) => String(u._id) === String(user._id)));
        assert.ok(star.body.data.every((u) =>
            [u.firstName, u.lastName, u.email].some((f) => f.includes(".*"))));
    });
});
