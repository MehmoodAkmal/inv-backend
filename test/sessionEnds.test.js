// Phase 5 (plans/phase-5-contract.md): a session ends when the person's branch,
// password or on/off switch changes, and only then. In-memory database only.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser, addBranch, createItem, stockIn } from "./helpers.js";
import { userTokenCache } from "../src/utils/ttlCache.js";
import { giveTemporaryPassword } from "../src/services/passwordResetService.js";

const M = (name) => mongoose.model(name);
const PASSWORD = "password123";
const ENDED = "Your session has ended. Please sign in again.";
const HOUR = 3600;

let app;
before(async () => {
    process.env.TRUST_PROXY = "1"; // as on Vercel: one proxy in front
    app = await startApp();
});
after(async () => { delete process.env.TRUST_PROXY; await stopApp(); });

const call = (method, path, token, body, headers = {}) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).set(headers).send(body);
const profile = (token) => call("get", "/account/profile", token);
const login = (email, password = PASSWORD) => request(app).post("/api/v1/login").send({ email, password });
const change = (token, newPassword, currentPassword = PASSWORD) =>
    call("put", "/account/change-password", token, { currentPassword, newPassword, confirmPassword: newPassword });
const claims = (token) => jwt.verify(token, process.env.ACCESS_SECRET);
const lifetime = (token) => { const c = claims(token); return c.exp - c.iat; };
const versionOf = async (id) => (await M("User").findById(id).lean()).tokenVersion;

const works = async (token) => { const r = await profile(token); assert.equal(r.status, 200, r.body.message); };
const ended = async (token) => {
    const res = await profile(token);
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { success: false, message: ENDED });
};
const signIn = async (user, password) => {
    const res = await login(user.email, password);
    assert.equal(res.status, 200, res.body.message);
    return res.body.token;
};
/** Another server instance still remembers `version` for this person. */
const rememberElsewhere = (id, version) =>
    userTokenCache.set(String(id), { version, active: true, checkedFor: version });

/** joi refuses the .local emails of the helpers at sign-in. */
const withRealEmail = async (user) => {
    user.email = user.email.replace("test.local", "test.com");
    await user.save();
    return user;
};

async function shop(role = "cashier") {
    const ctx = await seedOrg();
    await withRealEmail(ctx.admin);
    const b2 = await addBranch(ctx);
    const { user } = await staffUser(ctx, role, ctx.branch._id);
    await withRealEmail(user);
    const put = (body) => ctx.api.put(`/staff/${user._id}`, body);
    return { ctx, b1: ctx.branch, b2, user, put, token: await signIn(user) };
}
const ok = (res) => { assert.equal(res.status, 200, res.body.message); return res.body; };

describe("the owner changes a person", () => {
    for (const role of ["cashier", "manager"]) {
        test(`${role} moved to another branch: the old session ends, the next one has the new branch`, async () => {
            const { b2, user, put, token } = await shop(role);
            await works(token);
            const { data } = ok(await put({ branchId: String(b2._id) }));
            assert.equal(data.branchId, String(b2._id));
            assert.equal(data.tokenVersion, undefined);
            await ended(token);

            const fresh = await signIn(user);
            assert.equal(claims(fresh).branchId, String(b2._id));
            await works(fresh);
            rememberElsewhere(user._id, 0);
            await works(fresh);
            await ended(token);
        });
    }

    test("a name, or the whole form saved with the same branch and switch, keeps the session", async () => {
        const { b1, user, put, token } = await shop();
        const { data } = ok(await put({ firstName: "$branchId", lastName: "Khan" }));
        assert.equal(data.firstName, "$branchId", "a name is text, never a field of the record");
        assert.ok(data.updatedAt > user.updatedAt.toISOString());
        ok(await put({ firstName: "Bilal", lastName: "Khan", branchId: String(b1._id), isActive: true }));
        assert.equal(await versionOf(user._id), 0);
        await works(token);
        const saved = await M("User").findById(user._id).lean();
        assert.ok(saved.branchId instanceof mongoose.Types.ObjectId);
        assert.deepEqual([saved.firstName, String(saved.branchId), saved.isActive], ["Bilal", String(b1._id), true]);
    });

    test("a refused change does not end the session", async () => {
        const { user, put, token } = await shop();
        const other = await seedOrg();
        assert.equal((await put({ branchId: String(other.branch._id) })).status, 400);
        assert.equal((await other.api.put(`/staff/${user._id}`, { isActive: false })).status, 404);
        assert.equal((await other.api.delete(`/staff/${user._id}`)).status, 404);
        await works(token);
    });

    for (const how of ["DELETE", "PUT"]) {
        test(`switched off (${how}) and on again: the old session stays ended`, async () => {
            const { ctx, user, put, token } = await shop();
            const off = () => (how === "DELETE" ? ctx.api.delete(`/staff/${user._id}`) : put({ isActive: false }));
            ok(await off());
            await ended(token);
            if (how === "DELETE") assert.equal((await off()).status, 400, "already off");
            assert.equal(await versionOf(user._id), 1);
            ok(await put({ isActive: true }));
            await ended(token);
            await works(await signIn(user));
        });
    }

    test("someone switched off before this version was live: switching on still ends the old session", async () => {
        const { user, put, token } = await shop();
        await M("User").collection.updateOne({ _id: user._id }, { $set: { isActive: false }, $unset: { tokenVersion: 1 } });
        ok(await put({ isActive: true }));
        assert.equal(await versionOf(user._id), 1);
        await ended(token);
    });

    test("changes at the same time: none is missed, the same one counts once", async () => {
        const { ctx, b2, user, put, token } = await shop();
        const move = { branchId: String(b2._id) };
        (await Promise.all([put(move), put(move), put(move), put({ firstName: "Bilal" })])).forEach(ok);
        assert.equal(await versionOf(user._id), 1);
        await ended(token);
        const offs = await Promise.all([1, 2, 3].map(() => ctx.api.delete(`/staff/${user._id}`)));
        assert.deepEqual(offs.map((r) => r.status).sort(), [200, 400, 400]);
        assert.equal(await versionOf(user._id), 2);
    });

    test("rights and features change without a sign-out, and work at once", async () => {
        const { ctx, user, token } = await shop();
        const mine = async () => ok(await call("get", "/permissions/me", token)).data.permissions.returns.create;
        assert.equal(await mine(), false);
        ok(await ctx.api.put(`/permissions/users/${user._id}`, { permissions: { returns: { create: true } } }));
        assert.equal(await mine(), true);
        ok(await ctx.api.delete(`/permissions/users/${user._id}`));
        ok(await ctx.api.put("/permissions/roles/cashier", { permissions: { returns: { create: true } } }));
        assert.equal(await mine(), true);

        const { token: superToken } = await superAdmin();
        const features = ok(await call("put", `/admin/organizations/${ctx.org._id}/features`, superToken, { features: [] }));
        assert.deepEqual(features.data.enabledFeatures, []);
        assert.equal((await call("get", "/customers", token)).body.code, "FEATURE_NOT_AVAILABLE");
        await works(token);
        assert.equal(await versionOf(user._id), 0);
    });
});

describe("a person changes their own password", () => {
    test("every older session ends, and the returned token works at once, everywhere", async () => {
        const { user, token } = await shop();
        const otherDevice = await signIn(user);
        const res = await change(token, "newPassword1");
        assert.equal(res.get("Cache-Control"), "no-store");
        const { data, ...rest } = ok(res);
        assert.deepEqual(rest, {
            success: true,
            message: "Password changed successfully. You can now use your new password.",
            mustChangePassword: false,
        });
        assert.deepEqual(Object.keys(data), ["token"]);

        await works(data.token);
        await ended(token);
        await ended(otherDevice);
        rememberElsewhere(user._id, 0);
        await works(data.token);

        const same = ({ iat, exp, ...c }) => ({ ...c, lasts: exp - iat });
        assert.deepEqual(same(claims(data.token)), same(claims(await signIn(user, "newPassword1"))));
        assert.equal((await login(user.email)).status, 400);
    });

    test("a refused change keeps every session and returns no token", async () => {
        const { user, token } = await shop();
        const wrong = await change(token, "newPassword1", "not-my-password");
        assert.equal(wrong.status, 400);
        assert.deepEqual(Object.keys(wrong.body).sort(), ["code", "errors", "message", "success"]);
        assert.equal((await change(token, "short")).status, 400);
        await M("User").updateOne({ _id: user._id }, { $set: { mustChangePassword: true } });
        assert.equal((await change(token, PASSWORD)).status, 400);
        await works(token);
    });

    test("two changes at once: one wins with a working token, the other is told its password is wrong", async () => {
        for (let round = 0; round < 3; round += 1) {
            const { user, token } = await shop();
            const tries = ["firstChoice1", "secondChoice2"];
            const results = await Promise.all(tries.map((p) => change(token, p)));
            assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
            const won = results.findIndex((r) => r.status === 200);
            assert.ok(results[1 - won].body.errors.currentPassword);
            await works(results[won].body.data.token);
            assert.equal(await versionOf(user._id), 1);
            assert.equal((await login(user.email, tries[won])).status, 200);
            assert.equal((await login(user.email, tries[1 - won])).status, 400);
        }
    });

    test("a branch move at the same time: the returned token never carries the old branch and still works", async () => {
        const { b1, b2, put, token } = await shop();
        const [changed] = await Promise.all([change(token, "newPassword1"), put({ branchId: String(b2._id) })]);
        if (changed.status === 401) return; // moved first: that session had ended
        const res = await profile(ok(changed).data.token);
        const branch = claims(changed.body.data.token).branchId;
        assert.equal(res.status, branch === String(b2._id) ? 200 : 401);
        assert.ok([String(b1._id), String(b2._id)].includes(branch));
    });

    test("a reset with an out-of-date copy of the person still ends the newest session", async () => {
        const { user, token } = await shop();
        const copy = await M("User").findById(user._id); // read before the change
        const { data } = ok(await change(token, "newPassword1"));
        const temporary = await giveTemporaryPassword(copy);
        assert.equal(await versionOf(user._id), 2);
        await ended(data.token);
        await works(await signIn(user, temporary));

        await M("User").collection.updateOne({ _id: user._id }, { $unset: { tokenVersion: 1 } });
        await giveTemporaryPassword(await M("User").findById(user._id));
        assert.equal(await versionOf(user._id), 1, "a record from before the field existed");
    });
});

/** The Super Admin, with an email that can sign in and the known password. */
async function superAdmin() {
    const user = await M("User").findOne({ role: "superAdmin" });
    user.email = "super@test.com";
    user.password = PASSWORD;
    user.isActive = true;
    await user.save();
    return { user, token: await signIn(user) };
}

describe("how long a sign-in lasts", () => {
    test("16 hours for the shop, 10 for the Super Admin, also after a password change", async () => {
        const { ctx, token } = await shop();
        const { token: manager } = await shop("manager");
        for (const t of [await signIn(ctx.admin), manager, token, ok(await change(token, "newPassword1")).data.token]) {
            assert.equal(lifetime(t), 16 * HOUR);
        }
        const { token: superToken } = await superAdmin();
        assert.equal(lifetime(superToken), 10 * HOUR);
        assert.equal(lifetime(ok(await change(superToken, "newPassword1")).data.token), 10 * HOUR);
    });
});

describe("the Super Admin", () => {
    const stats = (token, headers) => call("get", "/admin/stats", token, undefined, headers);

    test("sessions from before this version keep working until a password change", async () => {
        const { user } = await superAdmin();
        await M("User").collection.updateOne({ _id: user._id }, { $unset: { tokenVersion: 1 } });
        userTokenCache.clear();
        const old = (extra) => jwt.sign({ id: user._id, role: "superAdmin", organizationId: null, branchId: null, ...extra },
            process.env.ACCESS_SECRET, { expiresIn: "10h" });
        const [withVersion, without] = [old({ tv: 0 }), old({})];
        for (const t of [withVersion, without]) ok(await stats(t));

        const { data } = ok(await change(withVersion, "newPassword1"));
        for (const t of [withVersion, without]) {
            const res = await stats(t);
            assert.equal(res.status, 401);
            assert.equal(res.body.message, ENDED);
        }
        ok(await stats(data.token));
        rememberElsewhere(user._id, 0);
        ok(await stats(data.token));
    });

    test("switched off, removed or a malformed id: refused", async () => {
        const { user, token } = await superAdmin();
        ok(await stats(token));
        await M("User").updateOne({ _id: user._id }, { $set: { isActive: false } });
        assert.equal((await stats(token)).status, 401);
        await M("User").updateOne({ _id: user._id }, { $set: { isActive: true } });
        const forId = (id) => jwt.sign({ id, role: "superAdmin", tv: 0 }, process.env.ACCESS_SECRET, { expiresIn: "1h" });
        for (const id of [new mongoose.Types.ObjectId(), "not-an-id"]) assert.equal((await stats(forId(id))).status, 401);
    });

    test("the audit line has the address the proxy saw, not one the client made up", async () => {
        const { token } = await superAdmin();
        const lines = [];
        const info = console.info;
        console.info = (line) => lines.push(line);
        try { ok(await stats(token, { "x-forwarded-for": "1.2.3.4, 203.0.113.9" })); } finally { console.info = info; }
        const audit = lines.filter((l) => String(l).includes("[SUPERADMIN AUDIT]"));
        assert.equal(audit.length, 1);
        assert.match(audit[0], /IP: 203\.0\.113\.9 \|/);
        assert.ok(!audit[0].includes("1.2.3.4"));
    });
});

describe("offline sales of a cashier who was moved", () => {
    test("refused while signed out, then saved in the branch that sold them, once", async () => {
        const { ctx, b1, b2, user, put, token } = await shop();
        const item = await createItem(ctx);
        await stockIn(ctx, item._id, 10, 100, b1._id);
        await stockIn(ctx, item._id, 10, 100, b2._id);
        const qty = async (b) => (await M("Stock").findOne({ branchId: b._id, itemId: item._id }).lean()).quantity;
        const queued = (n) => [{
            branchId: String(b1._id), paymentType: "cash", offline: true,
            soldAt: new Date(Date.now() - HOUR * 1000).toISOString(),
            items: [{ itemId: item._id, quantity: n, sellingPrice: 150 }], amountPaid: n * 150,
        }, { "Idempotency-Key": `moved-${user._id}-${n}` }];
        const send = (t, [body, headers]) => call("post", "/sales", t, body, headers);

        // One was saved before the move, but its answer never reached the phone
        const [answerLost, waiting] = [queued(1), queued(2)];
        const first = await send(token, answerLost);
        assert.equal(first.status, 201, first.body.message);

        ok(await put({ branchId: String(b2._id) }));
        for (const sale of [answerLost, waiting]) {
            const res = await send(token, sale);
            assert.equal(res.status, 401);
            assert.equal(res.body.message, ENDED);
        }
        assert.equal(await M("Sale").countDocuments({ organizationId: ctx.org._id }), 1);

        const fresh = await signIn(user);
        assert.equal(claims(fresh).branchId, String(b2._id));
        const again = await send(fresh, answerLost);
        assert.equal(again.status, 200, again.body.message);
        assert.equal(again.body.data._id, first.body.data._id);
        const synced = await send(fresh, waiting);
        assert.equal(synced.status, 201, synced.body.message);
        assert.equal((await send(fresh, waiting)).status, 200);

        const sales = await M("Sale").find({ organizationId: ctx.org._id }).lean();
        assert.equal(sales.length, 2);
        for (const sale of sales) assert.equal(String(sale.branchId), String(b1._id));
        const saved = sales.find((s) => String(s._id) === synced.body.data._id);
        assert.deepEqual(saved.reviewReasons, ["other_branch"]);
        assert.equal(await qty(b1), 7);
        assert.equal(await qty(b2), 10);
    });
});
