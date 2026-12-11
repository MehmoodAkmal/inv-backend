// Client accounts without public signup: the super admin creates each client,
// hands out a temporary password, controls the branch limit and billing date,
// and can reset the owner's password (which ends their old sessions).
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";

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
        assert.equal(res.body.message, "New accounts are created by the Dukaan Plus team. Please contact us.");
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
        assert.equal(organization.subscriptionStatus, "active");
        assert.deepEqual(organization.currency, { code: "PKR", symbol: "Rs." });
        assert.equal(new Date(organization.paidUntil).getTime(), paidUntil.getTime());
        assert.equal(owner.name, "Ahmed Raza");
        assert.match(owner.email, /^client\d+@example\.com$/);

        const org = await M("Organization").findById(organization._id).lean();
        assert.equal(org.maxBranches, 3);
        assert.equal(org.subscriptionPlan, "pro");
        assert.equal(org.paidUntil.getTime(), paidUntil.getTime());

        const user = await M("User").findById(owner.id).select("+password").lean();
        assert.equal(user.role, "admin");
        assert.equal(String(user.organizationId), String(organization._id));
        assert.equal(user.mustChangePassword, true);
        assert.equal(user.phone, "0300-1234567");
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
        const profileAfter = await call("get", "/account/profile", token);
        assert.equal(profileAfter.body.data.user.mustChangePassword, false);
    });

    test("uses the defaults for plan, status and currency", async () => {
        const { organization } = await createClient();
        assert.equal(organization.subscriptionPlan, "basic");
        assert.equal(organization.subscriptionStatus, "active");
        assert.equal(organization.paidUntil, null);
        assert.deepEqual(organization.currency, { code: "PKR", symbol: "Rs." });
    });

    test("validates the body", async () => {
        for (const body of [
            clientBody({ businessName: undefined }),
            clientBody({ ownerEmail: "not-an-email" }),
            clientBody({ maxBranches: 0 }),
            clientBody({ maxBranches: undefined }),
            clientBody({ subscriptionPlan: "gold" }),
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

    test("detail shows activeBranchCount and the plan update can set or clear paidUntil", async () => {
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
        assert.equal(detail.body.data.paidUntil, null);

        const paidUntil = new Date(Date.now() + 60 * DAY).toISOString();
        const set = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            subscriptionPlan: "pro", maxBranches: 1, paidUntil,
        });
        assert.equal(set.status, 200, set.body.message);
        assert.equal(set.body.data.maxBranches, 1);
        assert.equal(set.body.data.paidUntil, paidUntil);

        // Leaving paidUntil out keeps it
        const keep = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            subscriptionPlan: "pro", maxBranches: 2,
        });
        assert.equal(keep.body.data.paidUntil, paidUntil);

        const cleared = await call("patch", `/admin/organizations/${organization._id}/plan`, superToken, {
            subscriptionPlan: "pro", maxBranches: 2, paidUntil: null,
        });
        assert.equal(cleared.status, 200, cleared.body.message);
        assert.equal(cleared.body.data.paidUntil, null);
    });
});

describe("POST /admin/organizations/:id/reset-owner-password", () => {
    test("ends old sessions, retires the old password and asks for a new one", async () => {
        const { organization, owner, temporaryPassword } = await createClient();
        const first = await login(owner.email, temporaryPassword);
        const oldToken = first.body.token;
        await call("put", "/account/change-password", oldToken, {
            currentPassword: temporaryPassword, newPassword: "ownerChosen1", confirmPassword: "ownerChosen1",
        });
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
        assert.equal(jwt.decode(fresh.body.token).tv, 1);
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

describe("GET /admin/organizations?billing=", () => {
    test("overdue and dueSoon filter by paidUntil", async () => {
        const overdue = await createClient({ paidUntil: new Date(Date.now() - 2 * DAY).toISOString() });
        const dueSoon = await createClient({ paidUntil: new Date(Date.now() + 3 * DAY).toISOString() });
        const later = await createClient({ paidUntil: new Date(Date.now() + 40 * DAY).toISOString() });
        const unset = await createClient();

        const ids = (res) => res.body.data.map((o) => String(o._id));

        const o = await call("get", "/admin/organizations?billing=overdue&limit=200", superToken);
        assert.equal(o.status, 200, o.body.message);
        assert.ok(ids(o).includes(String(overdue.organization._id)));
        for (const other of [dueSoon, later, unset]) {
            assert.ok(!ids(o).includes(String(other.organization._id)));
        }
        assert.ok(o.body.data.every((org) => new Date(org.paidUntil) < new Date()));

        const d = await call("get", "/admin/organizations?billing=dueSoon&limit=200", superToken);
        assert.equal(d.status, 200, d.body.message);
        assert.ok(ids(d).includes(String(dueSoon.organization._id)));
        for (const other of [overdue, later, unset]) {
            assert.ok(!ids(d).includes(String(other.organization._id)));
        }

        // Without the filter every org is listed, with paidUntil included
        const all = await call("get", "/admin/organizations?limit=200", superToken);
        const row = all.body.data.find((org) => String(org._id) === String(unset.organization._id));
        assert.ok(row);
        assert.equal(row.paidUntil, null);
        const laterRow = all.body.data.find((org) => String(org._id) === String(later.organization._id));
        assert.ok(laterRow.paidUntil);
    });
});
