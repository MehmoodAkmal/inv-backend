// Client accounts without public signup: the super admin creates each client,
// hands out a temporary password, controls the branch limit and billing date,
// and can reset the owner's password (which ends their old sessions).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { endOfKarachiDay, karachiDay } from "../src/utils/subscription.js";
import { addDays, addMonthsClamped, localMidnight, todayLocal } from "../src/utils/period.js";

const M = (name) => mongoose.model(name);
const DAY = 24 * 60 * 60 * 1000;

let app;
let superToken;
let counter = 0;

before(async () => {
    app = await startApp();

    // dbConnection creates the super admin in the background; don't depend on
    // its timing — use it if it is there, otherwise create one here.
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

const call = (method, path, token, body) => {
    let req = request(app)[method](`/api/v1${path}`);
    if (token) req = req.set("Authorization", `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
};

const login = (email, password) => call("post", "/login", null, { email, password });

const clientBody = (overrides = {}) => {
    counter += 1;
    return {
        businessName: `Client Store ${counter}`,
        ownerFirstName: "Ahmed",
        ownerLastName: "Raza",
        ownerEmail: `  Client${counter}@Example.Com `,
        maxBranches: 2,
        subscriptionType: "trial",
        ...overrides,
    };
};

const createClient = async (overrides) => {
    const res = await call("post", "/admin/organizations", superToken, clientBody(overrides));
    assert.equal(res.status, 201, res.body.message);
    return res.body.data;
};

describe("public signup", () => {
    const signupBody = () => {
        counter += 1;
        return {
            firstName: "Self", lastName: "Signup",
            email: `self${counter}@example.com`,
            password: "password123",
            organizationName: `Self Store ${counter}`,
        };
    };

    test("is closed by default", async () => {
        const before = await M("Organization").countDocuments();
        const res = await call("post", "/signup", null, signupBody());
        assert.equal(res.status, 403);
        assert.equal(res.body.success, false);
        assert.equal(res.body.message, "New accounts are created by the Smart Counter POS team. Please contact us.");
        assert.equal(await M("Organization").countDocuments(), before);
    });

    test("works when ALLOW_PUBLIC_SIGNUP is true", async () => {
        const previous = process.env.ALLOW_PUBLIC_SIGNUP;
        process.env.ALLOW_PUBLIC_SIGNUP = "true";
        try {
            const res = await call("post", "/signup", null, signupBody());
            assert.equal(res.status, 201, res.body.message);
            assert.equal(res.body.user.role, "admin");
            assert.equal(jwt.decode(res.body.token).tv, 0);
            const me = await call("get", "/account/profile", res.body.token);
            assert.equal(me.status, 200, me.body.message);

            // A 14-day free trial from today (Karachi days)
            const today = todayLocal();
            const sub = res.body.user.subscription;
            assert.equal(sub.type, "trial");
            assert.equal(sub.status, "active");
            assert.equal(sub.subscriptionStart, today);
            assert.equal(sub.paidUntil, addDays(today, 14));
            assert.equal(sub.graceDays, 3);
            assert.equal(sub.blocked, false);
            const org = await M("Organization").findById(res.body.user.organizationId).lean();
            assert.equal(org.subscriptionType, "trial");
            assert.equal(org.subscriptionStart.getTime(), localMidnight(today).getTime());
            assert.equal(org.paidUntil.getTime(), endOfKarachiDay(addDays(today, 14)).getTime());
            const mine = await call("get", "/account/subscription", res.body.token);
            assert.equal(mine.status, 200, mine.body.message);
            assert.equal(mine.body.data.paidUntil, addDays(today, 14));
        } finally {
            if (previous === undefined) delete process.env.ALLOW_PUBLIC_SIGNUP;
            else process.env.ALLOW_PUBLIC_SIGNUP = previous;
        }
    });
});

describe("POST /admin/organizations", () => {
    test("creates the organization and an owner who must change the temporary password", async () => {
        const paidUntil = new Date(Date.now() + 30 * DAY);
        const res = await call("post", "/admin/organizations", superToken, clientBody({
            maxBranches: 3,
            subscriptionPlan: "pro",
            subscriptionType: "paid",
            paidUntil: paidUntil.toISOString(),
            ownerPhone: "0300-1234567",
        }));
        assert.equal(res.status, 201, res.body.message);
        assert.equal(res.headers["cache-control"], "no-store");
        const { organization, owner, temporaryPassword } = res.body.data;

        assert.match(temporaryPassword, /^[A-Za-z2-9]{12}$/);
        assert.doesNotMatch(temporaryPassword, /[0O1lI]/);
        assert.equal(organization.maxBranches, 3);
        assert.equal(organization.subscriptionPlan, "pro");
        assert.equal("subscriptionStatus" in organization, false); // legacy, not returned
        assert.equal(organization.subscriptionType, "paid");
        assert.deepEqual(organization.currency, { code: "PKR", symbol: "Rs." });
        // Stored as the end of the Karachi day
        const paidEnd = endOfKarachiDay(karachiDay(paidUntil));
        assert.equal(new Date(organization.paidUntil).getTime(), paidEnd.getTime());
        assert.equal(organization.subscription.status, "active");
        assert.equal(owner.name, "Ahmed Raza");
        assert.match(owner.email, /^client\d+@example\.com$/);

        const org = await M("Organization").findById(organization._id).lean();
        assert.equal(org.maxBranches, 3);
        assert.equal(org.subscriptionPlan, "pro");
        assert.equal(org.paidUntil.getTime(), paidEnd.getTime());

        const user = await M("User").findById(owner.id).select("+password").lean();
        assert.equal(user.role, "admin");
        assert.equal(String(user.organizationId), String(organization._id));
        assert.equal(user.mustChangePassword, true);
        assert.equal(user.phone, "03001234567");
        assert.notEqual(user.password, temporaryPassword); // stored hashed

        // The owner signs in with the temporary password and is asked to change it
        const signIn = await login(owner.email, temporaryPassword);
        assert.equal(signIn.status, 200, signIn.body.message);
        assert.equal(signIn.body.user.mustChangePassword, true);
        const token = signIn.body.token;

        const profile = await call("get", "/account/profile", token);
        assert.equal(profile.body.data.user.mustChangePassword, true);

        // Keeping the temporary password is not allowed
        const same = await call("put", "/account/change-password", token, {
            currentPassword: temporaryPassword, newPassword: temporaryPassword, confirmPassword: temporaryPassword,
        });
        assert.equal(same.status, 400);

        // The current password is still required
        const wrong = await call("put", "/account/change-password", token, {
            currentPassword: "not-the-password", newPassword: "newSecret99", confirmPassword: "newSecret99",
        });
        assert.equal(wrong.status, 400);

        const changed = await call("put", "/account/change-password", token, {
            currentPassword: temporaryPassword, newPassword: "newSecret99", confirmPassword: "newSecret99",
        });
        assert.equal(changed.status, 200, changed.body.message);

        const again = await login(owner.email, "newSecret99");
        assert.equal(again.status, 200);
        assert.equal(again.body.user.mustChangePassword, false);
        const profileAfter = await call("get", "/account/profile", changed.body.data.token);
        assert.equal(profileAfter.body.data.user.mustChangePassword, false);
    });

    test("uses the defaults for plan, trial dates, grace and currency", async () => {
        const { organization } = await createClient();
        const today = todayLocal();
        assert.equal(organization.subscriptionPlan, "basic");
        assert.equal(organization.subscriptionType, "trial");
        assert.equal(organization.graceDays, 3);
        assert.equal(new Date(organization.subscriptionStart).getTime(), localMidnight(today).getTime());
        assert.equal(new Date(organization.paidUntil).getTime(), endOfKarachiDay(addDays(today, 14)).getTime());
        assert.equal(organization.subscription.paidUntil, addDays(today, 14));
        assert.equal(organization.subscription.status, "active");
        assert.deepEqual(organization.currency, { code: "PKR", symbol: "Rs." });
    });

    test("validates the body", async () => {
        for (const body of [
            clientBody({ businessName: undefined }),
            clientBody({ ownerEmail: "not-an-email" }),
            clientBody({ maxBranches: 0 }),
            clientBody({ maxBranches: undefined }),
            clientBody({ subscriptionPlan: "gold" }),
            clientBody({ subscriptionType: undefined }),
            clientBody({ subscriptionType: "free" }),
            clientBody({ subscriptionType: "paid" }), // paid needs a date
            clientBody({ subscriptionType: "paid", paidUntil: null }),
            clientBody({ graceDays: 1 }),
            clientBody({ graceDays: 6 }),
            clientBody({ graceDays: 2.5 }),
        ]) {
            const res = await call("post", "/admin/organizations", superToken, body);
            assert.equal(res.status, 400, JSON.stringify(body));
        }
    });

    test("a duplicate owner email is 409 and leaves no organization behind", async () => {
        const first = await createClient();
        const businessName = `Duplicate Store ${Date.now()}`;
        const orgsBefore = await M("Organization").countDocuments();

        const res = await call("post", "/admin/organizations", superToken, clientBody({
            businessName,
            ownerEmail: first.owner.email.toUpperCase(),
        }));
        assert.equal(res.status, 409, res.body.message);
        assert.equal(await M("Organization").countDocuments(), orgsBefore);
        assert.equal(await M("Organization").countDocuments({ name: businessName }), 0);
    });

    test("only the super admin can create clients or reset passwords", async () => {
        const ctx = await seedOrg();
        const create = await ctx.api.post("/admin/organizations", clientBody());
        assert.equal(create.status, 403);
        const reset = await ctx.api.post(`/admin/organizations/${ctx.org._id}/reset-owner-password`, {});
        assert.equal(reset.status, 403);
        const noToken = await call("post", "/admin/organizations", null, clientBody());
        assert.equal(noToken.status, 401);
    });
});

describe("branch limit", () => {
    test("the owner can't have more active branches than maxBranches", async () => {
        const { owner, temporaryPassword } = await createClient({ maxBranches: 2 });
        const { token } = (await login(owner.email, temporaryPassword)).body;

        const first = await call("post", "/branches", token, { name: "Saddar" });
        assert.equal(first.status, 201, first.body.message);
        const second = await call("post", "/branches", token, { name: "Gulberg" });
        assert.equal(second.status, 201, second.body.message);
        const third = await call("post", "/branches", token, { name: "DHA" });
        assert.equal(third.status, 400);
        assert.match(third.body.message, /allows 2 active branches/);
    });

    test("detail shows activeBranchCount; the plan update keeps or changes paidUntil", async () => {
        const { organization } = await createClient({ maxBranches: 3 });
        await M("Branch").create([
            { organizationId: organization._id, name: "A" },
            { organizationId: organization._id, name: "B" },
            { organizationId: organization._id, name: "Closed", isActive: false },
        ]);

        const detail = await call("get", `/admin/organizations/${organization._id}`, superToken);
        assert.equal(detail.status, 200, detail.body.message);
        assert.equal(detail.body.data.branchCount, 3);
        assert.equal(detail.body.data.activeBranchCount, 2);
        assert.equal(detail.body.data.subscriptionType, "trial");
        assert.equal(detail.body.data.graceDays, 3);
        assert.deepEqual(detail.body.data.renewals, []);
        assert.equal(detail.body.data.subscription.paidUntil, addDays(todayLocal(), 14));

        const day = addDays(todayLocal(), 60);
        const set = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            subscriptionPlan: "pro", maxBranches: 1, paidUntil: day,
        });
        assert.equal(set.status, 200, set.body.message);
        assert.equal(set.body.data.maxBranches, 1);
        assert.equal(set.body.data.paidUntil, endOfKarachiDay(day).toISOString());
        assert.equal(set.body.data.subscription.paidUntil, day);

        // Leaving paidUntil out keeps it
        const keep = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            subscriptionPlan: "pro", maxBranches: 2,
        });
        assert.equal(keep.status, 200, keep.body.message);
        assert.equal(keep.body.data.subscription.paidUntil, day);

        // A trial/paid client can't lose its date (switch to unlimited instead)
        const cleared = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            paidUntil: null,
        });
        assert.equal(cleared.status, 400);
        assert.equal(cleared.body.code, "BUSINESS_RULE");
        assert.ok(cleared.body.errors.paidUntil);
    });
});

describe("POST /admin/organizations/:id/reset-owner-password", () => {
    test("ends old sessions, retires the old password and asks for a new one", async () => {
        const { organization, owner, temporaryPassword } = await createClient();
        const first = await login(owner.email, temporaryPassword);
        const changed = await call("put", "/account/change-password", first.body.token, {
            currentPassword: temporaryPassword, newPassword: "ownerChosen1", confirmPassword: "ownerChosen1",
        });
        const oldToken = changed.body.data.token; // the change ended the first session
        // Warm the per-instance cache so the reset must clear it
        assert.equal((await call("get", "/branches", oldToken)).status, 200);

        const reset = await call("post", `/admin/organizations/${organization._id}/reset-owner-password`, superToken, {});
        assert.equal(reset.status, 200, reset.body.message);
        assert.equal(reset.headers["cache-control"], "no-store");
        assert.equal(reset.body.data.owner.id, owner.id);
        assert.equal(reset.body.data.owner.email, owner.email);
        const newPassword = reset.body.data.temporaryPassword;
        assert.match(newPassword, /^[A-Za-z2-9]{12}$/);

        const stale = await call("get", "/branches", oldToken);
        assert.equal(stale.status, 401);
        assert.equal(stale.body.message, "Your session has ended. Please sign in again.");

        assert.equal((await login(owner.email, "ownerChosen1")).status, 400);
        const fresh = await login(owner.email, newPassword);
        assert.equal(fresh.status, 200, fresh.body.message);
        assert.equal(fresh.body.user.mustChangePassword, true);
        assert.equal(jwt.decode(fresh.body.token).tv, 2); // the password change, then the reset
        assert.equal((await call("get", "/branches", fresh.body.token)).status, 200);
    });

    test("picks the earliest admin as the owner", async () => {
        const { organization, owner } = await createClient();
        await M("User").create({
            firstName: "Second", lastName: "Admin",
            email: `second-admin${Date.now()}@example.com`,
            password: "password123",
            role: "admin",
            organizationId: organization._id,
        });
        const reset = await call("post", `/admin/organizations/${organization._id}/reset-owner-password`, superToken, {});
        assert.equal(reset.status, 200);
        assert.equal(reset.body.data.owner.id, owner.id);
    });

    test("400 for an invalid id, 404 for an unknown organization", async () => {
        const bad = await call("post", "/admin/organizations/not-an-id/reset-owner-password", superToken, {});
        assert.equal(bad.status, 400);
        const missing = await call(
            "post", `/admin/organizations/${new mongoose.Types.ObjectId()}/reset-owner-password`, superToken, {}
        );
        assert.equal(missing.status, 404);
    });

    test("a token for a user that no longer exists is rejected", async () => {
        const ctx = await seedOrg();
        assert.equal((await ctx.api.get("/branches")).status, 200);
        await M("User").deleteOne({ _id: ctx.admin._id });
        const res = await ctx.api.get("/branches");
        assert.equal(res.status, 401);
    });

    test("a deactivated user's token stops working", async () => {
        const ctx = await seedOrg();
        assert.equal((await ctx.api.get("/branches")).status, 200);
        await M("User").findByIdAndUpdate(ctx.admin._id, { $set: { isActive: false } });
        assert.equal((await ctx.api.get("/branches")).status, 401);
    });

    test("the owner can sign in with their email typed in capitals", async () => {
        const { owner, temporaryPassword } = await createClient();
        const res = await login(`  ${owner.email.toUpperCase()} `, temporaryPassword);
        assert.equal(res.status, 200, res.body.message);
    });
});

describe("POST /admin/organizations: type rules", () => {
    const today = () => todayLocal();
    const post = (overrides) => call("post", "/admin/organizations", superToken, clientBody(overrides));

    test("paid: the date is required, must not be past and must be after the start", async () => {
        const past = await post({
            subscriptionType: "paid", subscriptionStart: addDays(today(), -30), paidUntil: addDays(today(), -1),
        });
        assert.equal(past.status, 400);
        assert.equal(past.body.code, "BUSINESS_RULE");
        assert.equal(past.body.errors.paidUntil, "Paid until date can't be in the past.");

        const beforeStart = await post({
            subscriptionType: "paid",
            subscriptionStart: addDays(today(), 10),
            paidUntil: addDays(today(), 5),
        });
        assert.equal(beforeStart.status, 400);
        assert.equal(beforeStart.body.errors.paidUntil, "Paid until date must be after the start date.");

        const sameDay = await post({ subscriptionType: "paid", paidUntil: today() });
        assert.equal(sameDay.status, 400, "end must be after the start (today)");

        const ok = await post({
            subscriptionType: "paid", paidUntil: addDays(today(), 30), graceDays: 5,
        });
        assert.equal(ok.status, 201, ok.body.message);
        const org = ok.body.data.organization;
        assert.equal(org.subscriptionType, "paid");
        assert.equal(org.graceDays, 5);
        assert.equal(org.subscription.paidUntil, addDays(today(), 30));
        assert.equal(org.subscription.subscriptionStart, today());
    });

    test("a UI-style end-of-day ISO date and a plain day store the same Karachi day", async () => {
        const day = addDays(today(), 20);
        const a = await post({ subscriptionType: "paid", paidUntil: `${day}T23:59:59.999+05:00` });
        const b = await post({ subscriptionType: "paid", paidUntil: day });
        assert.equal(a.status, 201, a.body.message);
        assert.equal(b.status, 201, b.body.message);
        assert.equal(a.body.data.organization.paidUntil, endOfKarachiDay(day).toISOString());
        assert.equal(b.body.data.organization.paidUntil, endOfKarachiDay(day).toISOString());
    });

    test("trial: start + 14 days by default, from the given start; a set date is kept", async () => {
        const start = addDays(today(), 3);
        const fromStart = await post({ subscriptionType: "trial", subscriptionStart: start });
        assert.equal(fromStart.status, 201, fromStart.body.message);
        assert.equal(fromStart.body.data.organization.subscription.paidUntil, addDays(start, 14));
        assert.equal(fromStart.body.data.organization.subscription.subscriptionStart, start);

        const custom = await post({ subscriptionType: "trial", paidUntil: addDays(today(), 7) });
        assert.equal(custom.status, 201, custom.body.message);
        assert.equal(custom.body.data.organization.subscription.paidUntil, addDays(today(), 7));
        assert.equal(custom.body.data.organization.subscription.status, "active");

        const past = await post({ subscriptionType: "trial", paidUntil: addDays(today(), -2) });
        assert.equal(past.status, 400);
        assert.ok(past.body.errors.paidUntil);
    });

    test("unlimited: any date sent is ignored and stored as null", async () => {
        const res = await post({ subscriptionType: "unlimited", paidUntil: addDays(today(), -30) });
        assert.equal(res.status, 201, res.body.message);
        const org = res.body.data.organization;
        assert.equal(org.subscriptionType, "unlimited");
        assert.equal(org.paidUntil, null);
        assert.equal(org.subscription.status, "unlimited");
        assert.equal(org.subscription.accessEndsAt, null);
        const raw = await M("Organization").collection.findOne({ _id: new mongoose.Types.ObjectId(org._id) });
        assert.equal(raw.paidUntil, null);
        assert.equal(raw.subscriptionType, "unlimited");
        assert.equal("renewals" in raw, false);
    });

    test("the legacy subscriptionStatus is accepted from old clients but not stored from the body", async () => {
        const res = await post({ subscriptionStatus: "expired" });
        assert.equal(res.status, 201, res.body.message);
        const raw = await M("Organization").findById(res.body.data.organization._id).lean();
        assert.notEqual(raw.subscriptionStatus, "expired");
    });
});

describe("PATCH /admin/organizations/:id/plan: type and date rules", () => {
    const patch = (id, body) => call("patch", `/admin/organizations/${id}/plan`, superToken, body);

    test("a past day needs confirmPastDate (needsConfirm), and an unchanged past day doesn't", async () => {
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: addDays(todayLocal(), 10) });
        const past = addDays(todayLocal(), -10);
        const start = addDays(todayLocal(), -40);

        // A past day before the start is refused outright (start rule first)
        const beforeStart = await patch(organization._id, { paidUntil: past });
        assert.equal(beforeStart.status, 400);
        assert.equal(beforeStart.body.errors.paidUntil, "Paid until date must be after the start date.");

        const ask = await patch(organization._id, { subscriptionStart: start, paidUntil: past });
        assert.equal(ask.status, 400);
        assert.equal(ask.body.code, "BUSINESS_RULE");
        assert.equal(ask.body.needsConfirm, true);
        assert.ok(ask.body.errors.paidUntil);
        const unchanged = await M("Organization").findById(organization._id).lean();
        assert.equal(karachiDay(unchanged.paidUntil), addDays(todayLocal(), 10));

        const ok = await patch(organization._id, { subscriptionStart: start, paidUntil: past, confirmPastDate: true });
        assert.equal(ok.status, 200, ok.body.message);
        assert.equal(ok.body.data.subscription.paidUntil, past);
        assert.equal(ok.body.data.subscription.status, "expired");

        // Editing the plan only (or graceDays) of an expired client needs no confirm
        const planOnly = await patch(organization._id, { maxBranches: 4, graceDays: 5 });
        assert.equal(planOnly.status, 200, planOnly.body.message);
        assert.equal(planOnly.body.data.maxBranches, 4);
        assert.equal(planOnly.body.data.graceDays, 5);
        const startOnly = await patch(organization._id, { subscriptionStart: addDays(todayLocal(), -45) });
        assert.equal(startOnly.status, 200, startOnly.body.message);
    });

    test("graceDays outside 2..5 and confirmPastDate non-boolean are 400", async () => {
        const { organization } = await createClient();
        for (const body of [{ graceDays: 1 }, { graceDays: 6 }, { confirmPastDate: "maybe" }, { subscriptionType: "free" }]) {
            const res = await patch(organization._id, body);
            assert.equal(res.status, 400, JSON.stringify(body));
        }
    });

    test("switching to unlimited clears the date; back from unlimited needs a date", async () => {
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: addDays(todayLocal(), 30) });
        const toUnlimited = await patch(organization._id, { subscriptionType: "unlimited" });
        assert.equal(toUnlimited.status, 200, toUnlimited.body.message);
        assert.equal(toUnlimited.body.data.subscriptionType, "unlimited");
        assert.equal(toUnlimited.body.data.paidUntil, null);
        assert.equal(toUnlimited.body.data.subscription.status, "unlimited");

        const noDate = await patch(organization._id, { subscriptionType: "paid" });
        assert.equal(noDate.status, 400);
        assert.equal(noDate.body.errors.paidUntil, "Paid until date is required.");

        const day = addDays(todayLocal(), 45);
        const back = await patch(organization._id, { subscriptionType: "paid", paidUntil: day });
        assert.equal(back.status, 200, back.body.message);
        assert.equal(back.body.data.subscriptionType, "paid");
        assert.equal(back.body.data.subscription.paidUntil, day);
    });

    test("paid → trial is allowed and keeps the date; manual edits are not renewals", async () => {
        const day = addDays(todayLocal(), 30);
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: day });
        const res = await patch(organization._id, { subscriptionType: "trial" });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.subscriptionType, "trial");
        assert.equal(res.body.data.subscription.paidUntil, day);
        const raw = await M("Organization").collection.findOne({ _id: new mongoose.Types.ObjectId(organization._id) });
        assert.equal("renewals" in raw, false);
    });

    test("a legacy org (no stored type) with a date counts as paid and gets the type pinned", async () => {
        const _id = new mongoose.Types.ObjectId();
        await M("Organization").collection.insertOne({
            _id, name: "Legacy Paid", isActive: true, paidUntil: new Date(Date.now() + 40 * DAY),
            createdAt: new Date(), updatedAt: new Date(),
        });
        const day = addDays(todayLocal(), 50);
        const res = await patch(_id, { paidUntil: day });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.subscriptionType, "paid");
        const raw = await M("Organization").collection.findOne({ _id });
        assert.equal(raw.subscriptionType, "paid");
    });
});

describe("POST /admin/organizations/:id/renew", () => {
    const renew = (id, body) => call("post", `/admin/organizations/${id}/renew`, superToken, body);

    test("adds months from the paid-until day, clamped to the month end, and records it", async () => {
        const day = addDays(todayLocal(), 5);
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: day });
        const res = await renew(organization._id, { months: 1, expectedPaidUntil: day });
        assert.equal(res.status, 200, res.body.message);
        const expected = addMonthsClamped(day, 1);
        assert.equal(res.body.data.subscription.paidUntil, expected);
        assert.equal(res.body.data.paidUntil, endOfKarachiDay(expected).toISOString());
        assert.equal(res.body.data.subscriptionType, "paid");
        assert.equal(res.body.data.renewal.months, 1);
        assert.equal(res.body.data.renewal.from, endOfKarachiDay(day).toISOString());

        const detail = await call("get", `/admin/organizations/${organization._id}`, superToken);
        assert.equal(detail.body.data.renewals.length, 1);
        const [r] = detail.body.data.renewals;
        assert.equal(r.months, 1);
        assert.equal(r.to, endOfKarachiDay(expected).toISOString());
        assert.equal(r.by.name, "Super Admin");
        assert.ok(r.by.id);
    });

    test("addMonthsClamped rules: 31 Jan + 1 → 28/29 Feb, Dec rolls over", () => {
        assert.equal(addMonthsClamped("2027-01-31", 1), "2027-02-28");
        assert.equal(addMonthsClamped("2028-01-31", 1), "2028-02-29");
        assert.equal(addMonthsClamped("2028-02-29", 12), "2029-02-28");
        assert.equal(addMonthsClamped("2026-12-16", 1), "2027-01-16");
    });

    test("an expired client renews from today, not from the old date", async () => {
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: addDays(todayLocal(), 10) });
        const old = addDays(todayLocal(), -20);
        await M("Organization").updateOne({ _id: organization._id }, { $set: { paidUntil: endOfKarachiDay(old) } });
        const res = await renew(organization._id, { months: 3, expectedPaidUntil: old });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.subscription.paidUntil, addMonthsClamped(todayLocal(), 3));
        assert.equal(res.body.data.subscription.status, "active");
    });

    test("a trial becomes paid, counted from the trial end", async () => {
        const { organization } = await createClient({ subscriptionType: "trial" });
        const trialEnd = addDays(todayLocal(), 14);
        const res = await renew(organization._id, { months: 6, expectedPaidUntil: trialEnd });
        assert.equal(res.status, 200, res.body.message);
        assert.equal(res.body.data.subscriptionType, "paid");
        assert.equal(res.body.data.subscription.paidUntil, addMonthsClamped(trialEnd, 6));
    });

    test("a stale expectedPaidUntil is 409 and writes nothing", async () => {
        const day = addDays(todayLocal(), 5);
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: day });
        const first = await renew(organization._id, { months: 1, expectedPaidUntil: day });
        assert.equal(first.status, 200, first.body.message);
        // A second tab still showing the old date
        const second = await renew(organization._id, { months: 1, expectedPaidUntil: day });
        assert.equal(second.status, 409);
        assert.equal(second.body.code, "BUSINESS_RULE");
        assert.equal(second.body.message, "This client's date changed. Reload and try again.");
        const raw = await M("Organization").findById(organization._id).lean();
        assert.equal(raw.renewals.length, 1);
        assert.equal(karachiDay(raw.paidUntil), addMonthsClamped(day, 1));
    });

    test("unlimited is 400; bad months / missing expectedPaidUntil are 400; unknown org 404", async () => {
        const { organization } = await createClient({ subscriptionType: "unlimited" });
        const unl = await renew(organization._id, { months: 1, expectedPaidUntil: null });
        assert.equal(unl.status, 400);
        assert.equal(unl.body.code, "BUSINESS_RULE");
        assert.equal(unl.body.message, "Unlimited clients don't need renewing");

        const trial = await createClient();
        const trialEnd = addDays(todayLocal(), 14);
        for (const body of [
            { months: 2, expectedPaidUntil: trialEnd },
            { months: 0, expectedPaidUntil: trialEnd },
            { months: 1 },
            { months: 1, expectedPaidUntil: "16-12-2026" },
        ]) {
            const res = await renew(trial.organization._id, body);
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.equal(res.body.code, "VALIDATION_ERROR");
        }
        const missing = await renew(new mongoose.Types.ObjectId(), { months: 1, expectedPaidUntil: null });
        assert.equal(missing.status, 404);
        const bad = await renew("not-an-id", { months: 1, expectedPaidUntil: null });
        assert.equal(bad.status, 400);
    });

    test("only the super admin can renew", async () => {
        const ctx = await seedOrg();
        const res = await ctx.api.post(`/admin/organizations/${ctx.org._id}/renew`, { months: 1, expectedPaidUntil: null });
        assert.equal(res.status, 403);
    });

    test("renewals keep only the last 24, newest first in the detail", async () => {
        const { organization } = await createClient({ subscriptionType: "paid", paidUntil: addDays(todayLocal(), 5) });
        let expected = addDays(todayLocal(), 5);
        for (let i = 0; i < 25; i += 1) {
            const res = await renew(organization._id, { months: 1, expectedPaidUntil: expected });
            assert.equal(res.status, 200, res.body.message);
            expected = res.body.data.subscription.paidUntil;
        }
        const raw = await M("Organization").findById(organization._id).lean();
        assert.equal(raw.renewals.length, 24);
        const detail = await call("get", `/admin/organizations/${organization._id}`, superToken);
        const list = detail.body.data.renewals;
        assert.equal(list.length, 24);
        assert.equal(list[0].to, endOfKarachiDay(expected).toISOString());
        assert.ok(new Date(list[0].to) > new Date(list[23].to));
    });
});

describe("GET /admin/organizations?type=&subscription=", () => {
    test("filters by type and by status, and each row carries the summary", async () => {
        const today = todayLocal();
        const trial = await createClient({ subscriptionType: "trial" });
        const dueSoon = await createClient({ subscriptionType: "paid", paidUntil: addDays(today, 3) });
        const later = await createClient({ subscriptionType: "paid", paidUntil: addDays(today, 40) });
        const unl = await createClient({ subscriptionType: "unlimited" });
        const grace = await createClient({ subscriptionType: "paid", paidUntil: addDays(today, 10) });
        await M("Organization").updateOne({ _id: grace.organization._id },
            { $set: { paidUntil: endOfKarachiDay(addDays(today, -1)) } });
        const expired = await createClient({ subscriptionType: "paid", paidUntil: addDays(today, 10) });
        await M("Organization").updateOne({ _id: expired.organization._id },
            { $set: { paidUntil: endOfKarachiDay(addDays(today, -10)) } });

        const ids = (res) => res.body.data.map((o) => String(o._id));
        const id = (c) => String(c.organization._id);
        const list = (q) => call("get", `/admin/organizations?limit=200&${q}`, superToken);

        const cases = [
            ["subscription=due_soon", [dueSoon], [trial, later, unl, grace, expired]],
            ["subscription=active", [trial, later], [dueSoon, unl, grace, expired]],
            ["subscription=grace", [grace], [trial, dueSoon, later, unl, expired]],
            ["subscription=expired", [expired], [trial, dueSoon, later, unl, grace]],
            ["subscription=unlimited", [unl], [trial, dueSoon, later, grace, expired]],
            ["type=trial", [trial], [dueSoon, later, unl, grace, expired]],
            ["type=paid", [dueSoon, later, grace, expired], [trial, unl]],
            ["type=unlimited", [unl], [trial, dueSoon, later]],
            ["type=paid&subscription=active", [later], [trial, dueSoon, unl]],
        ];
        for (const [q, yes, no] of cases) {
            const res = await list(q);
            assert.equal(res.status, 200, res.body.message);
            for (const c of yes) assert.ok(ids(res).includes(id(c)), `${q} should include`);
            for (const c of no) assert.ok(!ids(res).includes(id(c)), `${q} should exclude`);
        }

        // Unknown values (and the old ?billing=) are ignored: everything is listed
        const all = await list("subscription=bogus&billing=overdue");
        for (const c of [trial, dueSoon, later, unl, grace, expired]) assert.ok(ids(all).includes(id(c)));

        const row = all.body.data.find((o) => String(o._id) === id(grace));
        assert.equal(row.subscriptionType, "paid");
        assert.equal(row.graceDays, 3);
        assert.ok(row.subscriptionStart);
        assert.equal(row.subscription.status, "grace");
        assert.equal(row.subscription.blocked, false);
        assert.equal("subscriptionStatus" in row, false);
        assert.equal("renewals" in row, false);
    });
});
