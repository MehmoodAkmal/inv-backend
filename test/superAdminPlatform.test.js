// Super Admin platform pages: stats cards, signup trend and search.
// Days and months follow Karachi time, never UTC; billing counts on the stats
// cards use the same rule as the ?billing= list filter.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";
import { escapeRegex } from "../src/utils/escapeRegex.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";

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
    test("keeps the old fields and adds billing counts", async () => {
        const res = await get("/admin/stats");
        assert.equal(res.status, 200, res.body.message);
        for (const key of [
            "totalOrganizations", "activeOrganizations", "suspendedOrganizations",
            "newOrganizationsThisMonth", "totalUsers", "totalBranches",
            "overdueOrganizations", "dueSoonOrganizations",
        ]) {
            assert.equal(typeof res.body.data[key], "number", key);
        }
    });

    test("overdue and dueSoon counts match the ?billing= list totals", async () => {
        await insertOrg({ paidUntil: new Date(Date.now() - 3 * DAY) });
        await insertOrg({ paidUntil: new Date(Date.now() - 1 * DAY) });
        await insertOrg({ paidUntil: new Date(Date.now() + 2 * DAY) });
        await insertOrg({ paidUntil: new Date(Date.now() + 40 * DAY) });
        await insertOrg();

        const stats = await get("/admin/stats");
        const overdue = await get("/admin/organizations?billing=overdue&limit=1");
        const dueSoon = await get("/admin/organizations?billing=dueSoon&limit=1");
        assert.equal(stats.status, 200, stats.body.message);

        assert.ok(stats.body.data.overdueOrganizations >= 2);
        assert.ok(stats.body.data.dueSoonOrganizations >= 1);
        assert.equal(stats.body.data.overdueOrganizations, overdue.body.pagination.total);
        assert.equal(stats.body.data.dueSoonOrganizations, dueSoon.body.pagination.total);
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

    test("billingMatch uses one rule for stats and the list", () => {
        const now = new Date("2026-06-01T00:00:00.000Z");
        assert.deepEqual(controller.billingMatch("overdue", now), { paidUntil: { $lt: now } });
        const soon = controller.billingMatch("dueSoon", now);
        assert.equal(soon.paidUntil.$gte.getTime(), now.getTime());
        assert.equal(soon.paidUntil.$lte.getTime(), now.getTime() + 7 * DAY);
        assert.equal(controller.billingMatch("all", now), null);
        assert.equal(controller.billingMatch(undefined, now), null);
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
