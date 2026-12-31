// Subscription expiry: who may sign in and use the API when an org's plan
// (trial / paid) has ended, behind the SUBSCRIPTION_ENFORCE kill switch.
//   - login: expired staff → 403; expired owner → 200 with blocked: true and
//     only the EXPIRED_OWNER_ROUTES; suspended → ORG_SUSPENDED (every role)
//   - open sessions are blocked at once; grace / no_date / unlimited keep
//     full access; superAdmin is never affected
//   - offline sales made before access ended still sync (and replay)
//   - SUBSCRIPTION_ENFORCE unset → nothing is blocked
//   - renew / type change clear the cache and restore access
import { test, before, after, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import {
    startApp, stopApp, seedOrg, staffUser, createItem, stockIn, cashSale,
} from "./helpers.js";
import {
    endOfKarachiDay, karachiDay, subscriptionStatus, subscriptionStatusExpr,
} from "../src/utils/subscription.js";
import { addDays, localMidnight, todayLocal } from "../src/utils/period.js";
import { EXPIRED_OWNER_ROUTES } from "../src/middleware/authentication.js";

const M = (name) => mongoose.model(name);
const SUSPENDED = "Your organization has been suspended. Please contact support.";
const ENDED = "Your Smart Counter POS plan has ended. Please renew to continue.";

let app;
let superToken;
const previousEnforce = process.env.SUBSCRIPTION_ENFORCE;

before(async () => {
    app = await startApp();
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
after(async () => {
    if (previousEnforce === undefined) delete process.env.SUBSCRIPTION_ENFORCE;
    else process.env.SUBSCRIPTION_ENFORCE = previousEnforce;
    await stopApp();
});
beforeEach(() => { process.env.SUBSCRIPTION_ENFORCE = "true"; });

const call = (method, path, token, body, headers = {}) => {
    let req = request(app)[method](`/api/v1${path}`).set(headers);
    if (token) req = req.set("Authorization", `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
};
const login = (email) => call("post", "/login", null, { email, password: "password123" });

const today = () => todayLocal();
/** Set the org's type and paid-until day ("YYYY-MM-DD" or null). The write clears the cache. */
const setPlan = (ctx, { type = "paid", paidDay = null, graceDays = 3, isActive = true } = {}) =>
    M("Organization").updateOne({ _id: ctx.org._id }, {
        $set: {
            subscriptionType: type,
            paidUntil: paidDay ? endOfKarachiDay(paidDay) : null,
            graceDays,
            isActive,
        },
    });
const expire = (ctx, type = "paid") => setPlan(ctx, { type, paidDay: addDays(today(), -10) });

/** An org with an owner, a manager and a cashier. */
async function orgWithStaff() {
    const ctx = await seedOrg();
    const manager = await staffUser(ctx, "manager", ctx.branch._id);
    const cashier = await staffUser(ctx, "cashier", ctx.branch._id);
    // Login validates emails strictly (the helpers use @test.local)
    for (const u of [ctx.admin, manager.user, cashier.user]) {
        u.email = `user${u._id}@example.com`;
        await M("User").updateOne({ _id: u._id }, { $set: { email: u.email } });
    }
    return { ...ctx, manager, cashier };
}

const assertExpired = (res, type = "paid") => {
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, "SUBSCRIPTION_EXPIRED");
    assert.equal(res.body.message, ENDED);
    assert.equal(res.body.type, type);
    assert.match(res.body.paidUntil, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(res.body.graceEndsOn, /^\d{4}-\d{2}-\d{2}$/);
};

describe("login", () => {
    test("expired staff get 403 SUBSCRIPTION_EXPIRED with type and dates, and no token", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        for (const u of [ctx.manager.user, ctx.cashier.user]) {
            const res = await login(u.email);
            assertExpired(res);
            assert.equal(res.body.paidUntil, addDays(today(), -10));
            assert.equal(res.body.graceEndsOn, addDays(today(), -7));
            assert.equal(res.body.token, undefined);
        }
    });

    test("an expired trial says type 'trial'", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx, "trial");
        assertExpired(await login(ctx.cashier.user.email), "trial");
        const owner = await login(ctx.admin.email);
        assert.equal(owner.status, 200);
        assert.equal(owner.body.user.subscription.type, "trial");
    });

    test("an expired owner signs in (blocked: true) and can only use the whitelist", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        const res = await login(ctx.admin.email);
        assert.equal(res.status, 200, res.body.message);
        const sub = res.body.user.subscription;
        assert.equal(sub.status, "expired");
        assert.equal(sub.blocked, true);
        assert.equal(sub.type, "paid");
        assert.equal(sub.paidUntil, addDays(today(), -10));
        assert.equal(sub.accessEndsAt, localMidnight(addDays(today(), -6)).toISOString());
        const token = res.body.token;

        const mine = await call("get", "/account/subscription", token);
        assert.equal(mine.status, 200, mine.body.message);
        assert.equal(mine.body.data.status, "expired");
        assert.equal(mine.body.data.blocked, true);
        assert.equal((await call("get", "/account/profile", token)).status, 200);
        assert.equal((await call("get", "/account/profile?x=1", token)).status, 200, "query is ignored");
        assert.equal((await call("get", "/account/profile/", token)).status, 200, "trailing slash");

        assertExpired(await call("get", "/branches/directory", token));
        assertExpired(await call("put", "/account/profile", token, { firstName: "X" }));
        assertExpired(await call("get", "/account/setup-status", token));

        const changed = await call("put", "/account/change-password", token, {
            currentPassword: "password123", newPassword: "newSecret99", confirmPassword: "newSecret99",
        });
        assert.equal(changed.status, 200, changed.body.message);
    });

    test("the whitelist is exactly the three owner routes", () => {
        assert.deepEqual([...EXPIRED_OWNER_ROUTES].sort(), [
            "GET /account/profile", "GET /account/subscription", "PUT /account/change-password",
        ]);
    });

    test("staff in grace sign in normally; the summary says grace and not blocked", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { paidDay: addDays(today(), -1) });
        const res = await login(ctx.cashier.user.email);
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.user.subscription.status, "grace");
        assert.equal(res.body.user.subscription.graceDaysLeft, 3);
        assert.equal(res.body.user.subscription.blocked, false);
    });

    test("a suspended org can't sign in, whatever the role (old message kept)", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { type: "unlimited", isActive: false });
        for (const u of [ctx.admin, ctx.manager.user, ctx.cashier.user]) {
            const res = await login(u.email);
            assert.equal(res.status, 403);
            assert.deepEqual(res.body, { success: false, code: "ORG_SUSPENDED", message: SUSPENDED });
        }
    });

    test("wrong password is still a plain 400 for an expired or suspended org", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { paidDay: addDays(today(), -10), isActive: false });
        const res = await call("post", "/login", null, { email: ctx.cashier.user.email, password: "nope-nope" });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { success: false, message: "Invalid Email or Password" });
    });

    test("the super admin signs in with subscription null", async () => {
        // The test super admin's @test.local email fails login validation
        const email = `super${Date.now()}@example.com`;
        const sa = await M("User").findOneAndUpdate({ role: "superAdmin" }, { $set: { email } }, { returnDocument: "after" });
        try {
            const res = await call("post", "/login", null, { email, password: process.env.SUPER_PASS });
            assert.equal(res.status, 200, res.body.message);
            assert.equal(res.body.user.subscription, null);
        } finally {
            await M("User").updateOne({ _id: sa._id }, { $set: { email: process.env.SUPER_EMAIL } });
        }
    });
});

describe("open sessions", () => {
    test("are blocked at once when the plan expires, for every role", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { paidDay: addDays(today(), 10) });
        for (const api of [ctx.api, ctx.manager.api, ctx.cashier.api]) {
            assert.equal((await api.get("/branches/directory")).status, 200);
        }
        await expire(ctx);
        for (const api of [ctx.api, ctx.manager.api, ctx.cashier.api]) {
            assertExpired(await api.get("/branches/directory"));
        }
        // Staff can't use the owner whitelist
        assertExpired(await ctx.cashier.api.get("/account/subscription"));
        assertExpired(await ctx.manager.api.get("/account/profile"));
    });

    test("grace, due_soon, no_date and unlimited (even with an old date) keep full access", async () => {
        const ctx = await orgWithStaff();
        const cases = [
            [{ paidDay: addDays(today(), -3) }, "grace"], // last grace day
            [{ paidDay: today() }, "due_soon"],
            [{ type: "trial", paidDay: null }, "no_date"],
            [{ type: "paid", paidDay: null }, "no_date"],
            [{ type: "unlimited", paidDay: addDays(today(), -400) }, "unlimited"],
        ];
        for (const [plan, status] of cases) {
            await setPlan(ctx, plan);
            const res = await ctx.cashier.api.get("/branches/directory");
            assert.equal(res.status, 200, `${status}: ${res.body.message}`);
            const mine = await ctx.cashier.api.get("/account/subscription");
            assert.equal(mine.body.data.status, status);
            assert.equal(mine.body.data.blocked, false);
        }
        const unl = await ctx.api.get("/account/subscription");
        assert.equal(unl.body.data.accessEndsAt, null);
    });

    test("one day after the last grace day is blocked", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { paidDay: addDays(today(), -4) });
        assertExpired(await ctx.cashier.api.get("/branches/directory"));
        await setPlan(ctx, { paidDay: addDays(today(), -4), graceDays: 4 });
        assert.equal((await ctx.cashier.api.get("/branches/directory")).status, 200);
    });

    test("legacy orgs (no stored type) follow the fallback: date → paid, none → unlimited", async () => {
        const ctx = await orgWithStaff();
        await M("Organization").updateOne({ _id: ctx.org._id }, {
            $unset: { subscriptionType: 1 }, $set: { paidUntil: new Date(Date.now() - 30 * 86400000) },
        });
        assertExpired(await ctx.cashier.api.get("/branches/directory"), "paid");
        await M("Organization").updateOne({ _id: ctx.org._id }, { $set: { paidUntil: null } });
        assert.equal((await ctx.cashier.api.get("/branches/directory")).status, 200);
    });

    test("the super admin is never affected", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        assert.equal((await call("get", "/admin/stats", superToken)).status, 200);
        assert.equal((await call("get", `/admin/organizations/${ctx.org._id}`, superToken)).status, 200);
        const mine = await call("get", "/account/subscription", superToken);
        assert.equal(mine.status, 200);
        assert.equal(mine.body.data.type, null);
        assert.equal(mine.body.data.blocked, false);
    });

    test("suspended comes before expired and keeps the old text", async () => {
        const ctx = await orgWithStaff();
        await setPlan(ctx, { paidDay: addDays(today(), -10), isActive: false });
        for (const api of [ctx.api, ctx.cashier.api]) {
            const res = await api.get("/branches/directory");
            assert.equal(res.status, 403);
            assert.deepEqual(res.body, { success: false, code: "ORG_SUSPENDED", message: SUSPENDED });
        }
        // The owner's whitelist does not bypass a suspension
        assert.equal((await ctx.api.get("/account/subscription")).body.code, "ORG_SUSPENDED");
    });

    test("SUBSCRIPTION_ENFORCE off: statuses are reported, nothing is blocked", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        for (const value of [undefined, "false", "1", "TRUE"]) {
            if (value === undefined) delete process.env.SUBSCRIPTION_ENFORCE;
            else process.env.SUBSCRIPTION_ENFORCE = value;
            const res = await ctx.cashier.api.get("/branches/directory");
            assert.equal(res.status, 200, String(value));
            const signIn = await login(ctx.cashier.user.email);
            assert.equal(signIn.status, 200, String(value));
            assert.equal(signIn.body.user.subscription.status, "expired");
            assert.equal(signIn.body.user.subscription.blocked, false);
        }
        // Read on every request: turning it on blocks the very next one
        process.env.SUBSCRIPTION_ENFORCE = "true";
        assertExpired(await ctx.cashier.api.get("/branches/directory"));
    });

    test("renewing restores access straight away (cache cleared)", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        assertExpired(await ctx.cashier.api.get("/branches/directory"));
        const renew = await call("post", `/admin/organizations/${ctx.org._id}/renew`, superToken, {
            months: 1, expectedPaidUntil: addDays(today(), -10),
        });
        assert.equal(renew.status, 200, renew.body.message);
        assert.equal(renew.body.data.subscription.status, "active");
        assert.equal((await ctx.cashier.api.get("/branches/directory")).status, 200);
        assert.equal((await login(ctx.cashier.user.email)).status, 200);
    });

    test("switching an expired client to unlimited restores access straight away", async () => {
        const ctx = await orgWithStaff();
        await expire(ctx);
        assertExpired(await ctx.cashier.api.get("/branches/directory"));
        const res = await call("patch", `/admin/organizations/${ctx.org._id}/plan`, superToken, {
            subscriptionType: "unlimited",
        });
        assert.equal(res.status, 200, res.body.message);
        assert.equal((await ctx.cashier.api.get("/branches/directory")).status, 200);
    });
});

describe("offline sales made before access ended", () => {
    let keyN = 0;
    const key = () => ({ "Idempotency-Key": `sub-offline-${Date.now()}-${++keyN}` });

    /** Expired org whose access ended at today's Karachi midnight. */
    async function expiredWithStock() {
        const ctx = await orgWithStaff();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 50, 100);
        // paid until today-4, 3 grace days → last grace day yesterday
        await setPlan(ctx, { paidDay: addDays(today(), -4) });
        const accessEndsAt = localMidnight(today());
        return { ctx, item, accessEndsAt };
    }

    test("a sale sold before accessEndsAt syncs (201) and its replay returns it (200)", async () => {
        const { ctx, item, accessEndsAt } = await expiredWithStock();
        const soldAt = new Date(accessEndsAt.getTime() - 60 * 60 * 1000).toISOString();
        const body = { ...cashSale(ctx, item._id, 1), offline: true, soldAt };
        const headers = key();
        const first = await ctx.cashier.api.post("/sales", body, headers);
        assert.equal(first.status, 201, first.body.message);
        const again = await ctx.cashier.api.post("/sales", body, headers);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(String(again.body.data._id), String(first.body.data._id));
        // The owner's offline sales too
        const owner = await ctx.api.post("/sales", body, key());
        assert.equal(owner.status, 201, owner.body.message);
    });

    test("after accessEndsAt, without soldAt, or online → 403", async () => {
        const { ctx, item, accessEndsAt } = await expiredWithStock();
        const base = cashSale(ctx, item._id, 1);
        const cases = [
            { ...base, offline: true, soldAt: accessEndsAt.toISOString() },      // exactly at the end
            { ...base, offline: true, soldAt: new Date().toISOString() },
            { ...base, offline: true },
            { ...base, offline: true, soldAt: "not-a-date" },
            { ...base, offline: "true", soldAt: new Date(accessEndsAt.getTime() - 1000).toISOString() },
            base,
        ];
        for (const body of cases) {
            assertExpired(await ctx.cashier.api.post("/sales", body, key()));
        }
        // Other routes are not exempt, even with an offline body
        assertExpired(await ctx.cashier.api.post("/customers",
            { name: "X", offline: true, soldAt: new Date(accessEndsAt.getTime() - 1000).toISOString() }));
    });
});

describe("$expr matches the JS helper on stored orgs", () => {
    test("every type and status", async () => {
        const ctx = await seedOrg();
        const now = new Date();
        const plans = [
            { type: "unlimited", paidDay: addDays(today(), -100) },
            { type: "trial", paidDay: null },
            { type: "trial", paidDay: addDays(today(), 3) },
            { type: "paid", paidDay: addDays(today(), 30) },
            { type: "paid", paidDay: addDays(today(), -2) },
            { type: "paid", paidDay: addDays(today(), -9) },
        ];
        for (const plan of plans) {
            await setPlan(ctx, plan);
            const [row] = await M("Organization").aggregate([
                { $match: { _id: ctx.org._id } },
                { $project: { status: subscriptionStatusExpr(now) } },
            ]);
            const doc = await M("Organization").findById(ctx.org._id).lean();
            assert.equal(row.status, subscriptionStatus(doc, now).status, JSON.stringify(plan));
            assert.equal(karachiDay(doc.paidUntil), plan.paidDay ?? null);
        }
    });
});
