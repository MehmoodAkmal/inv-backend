// Password guessing is slowed down (plans/phase-4-contract.md). Every limit is
// tested at its real number: there is no switch to loosen them. Time passes by
// moving the stored dates back.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import bcrypt from "bcrypt";
import request from "supertest";
import { startApp, stopApp, seedOrg, staffUser } from "./helpers.js";

// As on Vercel: one proxy in front, which adds the client's address
process.env.TRUST_PROXY = "1";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const RIGHT = "password123";
const WRONG = "wrong-password";

let app;
let LoginAttempt;
let nextIp = 0;
const newIp = () => { nextIp += 1; return `198.51.${Math.floor(nextIp / 250)}.${(nextIp % 250) + 1}`; };
let nextEmail = 0;
const newEmail = () => { nextEmail += 1; return `nobody${nextEmail}@test.com`; };

const login = (email, password, ip) => request(app).post("/api/v1/login")
    .set("X-Forwarded-For", ip).send({ email, password });
const wrongTries = async (email, ip, times) => {
    for (let i = 0; i < times; i += 1) {
        assert.equal((await login(email, WRONG, ip)).status, 400, `wrong try ${i + 1}`);
    }
};
const statuses = (responses) => responses.reduce((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {});
const timePasses = (ms) => LoginAttempt.updateMany({}, [{
    $set: Object.fromEntries(["startedAt", "blockedUntil", "expiresAt"].map((f) =>
        [f, { $cond: [{ $eq: [{ $type: `$${f}` }, "date"] }, { $subtract: [`$${f}`, ms] }, `$${f}`] }])),
}], { updatePipeline: true });

function assertMustWait(res, seconds) {
    assert.equal(res.status, 429);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, "TOO_MANY_ATTEMPTS");
    const left = res.body.retryAfterSeconds;
    assert.ok(left <= seconds && left > seconds - 20, `waits ${left}, expected about ${seconds}`);
    assert.equal(res.get("Retry-After"), String(left));
    assert.match(res.body.message, /wait \d+ (second|minute)s? and try again/);
}

describe("sign-in limits", () => {
    let ctx;
    before(async () => {
        app = await startApp();
        LoginAttempt = mongoose.model("LoginAttempt");
        ctx = await seedOrg();
    });
    after(stopApp);

    /** The email of a new cashier (joi refuses the .local ones from the helpers). */
    const person = async () => {
        const { user } = await staffUser(ctx, "cashier", ctx.branch._id);
        user.email = user.email.replace("test.local", "test.com");
        await user.save();
        return user.email;
    };

    for (const who of ["an existing", "an unknown"]) {
        test(`${who} email: 5 free tries, then 30 s, 1, 5, 15 and 15 minutes`, async () => {
            const email = who === "an existing" ? await person() : newEmail();
            const ip = newIp();
            await wrongTries(email, ip, 5);
            for (const wait of [30 * SECOND, MINUTE, 5 * MINUTE, 15 * MINUTE, 15 * MINUTE]) {
                assertMustWait(await login(email, WRONG, ip), wait / SECOND);
                await timePasses(wait + SECOND);
                await wrongTries(email, ip, 1);
            }
        });
    }

    test("the right password also has to wait, and works after the wait", async () => {
        const [email, ip] = [await person(), newIp()];
        await wrongTries(email, ip, 5);
        assertMustWait(await login(email, RIGHT, ip), 30);
        await timePasses(31 * SECOND);
        assert.equal((await login(email, RIGHT, ip)).status, 200);
    });

    test("trying during a wait does not make it longer", async () => {
        const [email, ip] = [await person(), newIp()];
        await wrongTries(email, ip, 5);
        await Promise.all(Array.from({ length: 10 }, () => login(email, WRONG, ip)));
        await timePasses(31 * SECOND);
        assert.equal((await login(email, RIGHT, ip)).status, 200);
    });

    test("a success clears the counter; so does a quiet hour", async () => {
        const [email, ip] = [await person(), newIp()];
        await wrongTries(email, ip, 4);
        assert.equal((await login(email, RIGHT, ip)).status, 200);
        await wrongTries(email, ip, 4);
        await timePasses(61 * MINUTE);
        await wrongTries(email, ip, 5);
        assertMustWait(await login(email, WRONG, ip), 30);
    });

    test("many tries at once: exactly 5 passwords are checked", async () => {
        const [email, ip] = [await person(), newIp()];
        const all = await Promise.all(Array.from({ length: 40 }, () => login(email, WRONG, ip)));
        assert.deepEqual(statuses(all), { 400: 5, 429: 35 });
        await timePasses(31 * SECOND);
        const next = await Promise.all(Array.from({ length: 20 }, () => login(email, WRONG, ip)));
        assert.deepEqual(statuses(next), { 400: 1, 429: 19 });
    });

    test("capitals and spaces in the email share one counter", async () => {
        const [email, ip] = [await person(), newIp()];
        await wrongTries(email, ip, 3);
        await wrongTries(` ${email.toUpperCase()} `, ip, 2);
        assertMustWait(await login(email, WRONG, ip), 30);
    });

    test("one email from many new addresses: 30 an hour, then 15 minutes; a known address is not affected", async () => {
        const email = await person();
        const [shop, stranger] = [newIp(), newIp()];
        assert.equal((await login(email, RIGHT, shop)).status, 200);

        // 40 strangers at once: exactly 30 get their password checked
        const all = await Promise.all(Array.from({ length: 40 }, () => login(email, WRONG, newIp())));
        assert.deepEqual(statuses(all), { 400: 30, 429: 10 });
        assertMustWait(await login(email, WRONG, stranger), 15 * 60);
        assertMustWait(await login(email, RIGHT, newIp()), 15 * 60);

        // The shop, where this person signed in before, keeps working
        await wrongTries(email, shop, 2);
        assert.equal((await login(email, RIGHT, shop)).status, 200);

        await timePasses(15 * MINUTE + SECOND);
        assert.equal((await login(email, RIGHT, newIp())).status, 200);
    });

    test("the hour runs from the first wrong try", async () => {
        const email = await person();
        const tries = (n) => Promise.all(Array.from({ length: n }, () => login(email, WRONG, newIp())));
        assert.deepEqual(statuses(await tries(29)), { 400: 29 });
        await timePasses(61 * MINUTE);
        assert.deepEqual(statuses(await tries(29)), { 400: 29 });
    });

    test("an address is known for 30 days", async () => {
        const [email, shop] = [await person(), newIp()];
        const attack = () => Promise.all(Array.from({ length: 31 }, () => login(email, WRONG, newIp())));
        assert.equal((await login(email, RIGHT, shop)).status, 200);
        await timePasses(29 * DAY);
        await attack();
        assert.equal((await login(email, RIGHT, shop)).status, 200, "day 29, and remembered again from here");
        await timePasses(31 * DAY);
        await attack();
        assertMustWait(await login(email, RIGHT, shop), 15 * 60);
    });

    test("one address, any emails: 100 an hour, then 15 minutes, and people known there still get in", async () => {
        const ip = newIp();
        const [regular, newcomer] = [await person(), await person()];
        assert.equal((await login(regular, RIGHT, ip)).status, 200);

        const all = await Promise.all(Array.from({ length: 110 }, () => login(newEmail(), WRONG, ip)));
        assert.deepEqual(statuses(all), { 400: 100, 429: 10 });
        assertMustWait(await login(newcomer, RIGHT, ip), 15 * 60);
        assert.equal((await login(regular, RIGHT, ip)).status, 200);
        assert.equal((await login(newcomer, RIGHT, newIp())).status, 200, "another address is free");

        // A waiting address cannot fill the collection
        const before = await LoginAttempt.countDocuments();
        await Promise.all(Array.from({ length: 10 }, () => login(newEmail(), WRONG, ip)));
        assert.equal(await LoginAttempt.countDocuments(), before);

        await timePasses(15 * MINUTE + SECOND);
        assert.equal((await login(newcomer, RIGHT, ip)).status, 200);
    });

    test("a busy shop on one address with typing mistakes is never held up", async () => {
        const ip = newIp();
        const team = await Promise.all(Array.from({ length: 12 }, person));
        await Promise.all(team.map(async (email) => {
            for (let shift = 0; shift < 3; shift += 1) {
                await wrongTries(email, ip, 3);
                assert.equal((await login(email, RIGHT, ip)).status, 200);
            }
        }));
    });

    test("a correct sign-in takes back its own count only, not the address's wrong tries", async () => {
        await LoginAttempt.deleteMany({});
        const [ip, own] = [newIp(), await person()];
        const counts = async () => Object.fromEntries((await LoginAttempt.find({ count: { $gt: 0 } }).lean())
            .map((d) => [d._id.split(":")[0], d.count]));
        assert.equal((await login(own, RIGHT, ip)).status, 200);
        assert.deepEqual(await counts(), {});

        // A guesser with an account of their own cannot reset the address
        const victim = newEmail();
        await wrongTries(victim, ip, 3);
        assert.equal((await login(await person(), RIGHT, ip)).status, 200);
        assert.deepEqual(await counts(), { addr: 3, email: 3, pair: 3 });
    });

    test("a made-up x-forwarded-for does not give a new address", async () => {
        const [email, ip] = [await person(), newIp()];
        for (let i = 0; i < 5; i += 1) {
            assert.equal((await login(email, WRONG, `203.0.113.${i + 1}, ${ip}`)).status, 400);
        }
        assertMustWait(await login(email, WRONG, `203.0.113.77, ${ip}`), 30);
    });

    test("IPv6: one network counts as one address", async () => {
        const { normalizeAddress } = await import("../src/services/loginLimitService.js");
        assert.equal(normalizeAddress("::ffff:203.0.113.9"), "203.0.113.9");
        assert.equal(normalizeAddress("2001:DB8:1:2:a::1"), "2001:db8:1:2::/64");
        assert.equal(normalizeAddress("2001:0db8:0001:0002::ffff"), "2001:db8:1:2::/64");
        assert.equal(normalizeAddress("2001:db8:1:3::1"), "2001:db8:1:3::/64");
        assert.equal(normalizeAddress("::1"), "0:0:0:0::/64");
        assert.equal(normalizeAddress(undefined), "unknown");
    });

    test("a right password on a switched-off account is not a wrong try, and does not make the address known", async () => {
        const [email, ip] = [await person(), newIp()];
        await mongoose.model("User").updateOne({ email }, { $set: { isActive: false } });
        const known = await LoginAttempt.countDocuments({ _id: /^known:/ });
        for (let i = 0; i < 7; i += 1) assert.equal((await login(email, RIGHT, ip)).status, 403);
        assert.equal(await LoginAttempt.countDocuments({ _id: /^known:/ }), known);
    });

    test("an unknown email does the same password work as a known one", async () => {
        const { FAKE_PASSWORD_HASH } = await import("../src/Schemas/auth.js");
        const user = await mongoose.model("User").findOne({ email: await person() }).select("+password");
        assert.equal(bcrypt.getRounds(FAKE_PASSWORD_HASH), bcrypt.getRounds(user.password));
        const original = bcrypt.compare;
        const hashes = [];
        bcrypt.compare = (value, hash) => { hashes.push(hash); return original(value, hash); };
        try {
            const res = await login(newEmail(), WRONG, newIp());
            assert.deepEqual([res.status, res.body], [400, { success: false, message: "Invalid Email or Password" }]);
        } finally { bcrypt.compare = original; }
        assert.deepEqual(hashes, [FAKE_PASSWORD_HASH]);
    });

    test("only hashed keys are stored: no email, address or password", async () => {
        const [email, ip] = [await person(), newIp()];
        await login(email, WRONG, ip);
        await login(email, RIGHT, ip);
        const docs = await LoginAttempt.find().lean();
        const text = JSON.stringify(docs);
        for (const secret of ["@", "nobody", ip, WRONG, RIGHT]) assert.ok(!text.includes(secret), secret);
        assert.ok(docs.every((d) => d.expiresAt instanceof Date), "everything expires");
    });

    test("works without the migration; the migration only adds the expiring index", async () => {
        const { INDEX_MODELS, indexPlan } = await import("../src/db/indexModels.js");
        assert.ok(INDEX_MODELS.includes(LoginAttempt));
        await LoginAttempt.collection.drop();
        const [email, ip] = [await person(), newIp()];
        const all = await Promise.all(Array.from({ length: 20 }, () => login(email, WRONG, ip)));
        assert.deepEqual(statuses(all), { 400: 5, 429: 15 });

        const [plan] = await indexPlan([LoginAttempt]);
        assert.deepEqual(plan.toDrop, []);
        assert.equal(plan.toCreate.length, 1);
        await LoginAttempt.syncIndexes();
        const index = (await LoginAttempt.collection.indexes()).find((i) => i.key.expiresAt);
        assert.equal(index.expireAfterSeconds, 0);
    });

    test("broken counters never block sign-in", async (t) => {
        const [email, ip] = [await person(), newIp()];
        const log = t.mock.method(console, "error", () => {});
        const broken = () => { throw new Error("counters down"); };
        for (const method of ["find", "findOneAndUpdate", "updateOne", "deleteOne"]) {
            const mocked = t.mock.method(LoginAttempt, method, broken);
            assert.equal((await login(email, WRONG, ip)).status, 400, method);
            assert.equal((await login(email, RIGHT, ip)).status, 200, method);
            mocked.mock.restore();
        }
        assert.ok(log.mock.calls.some((c) => c.arguments[0] === "LOGIN_LIMIT_UNAVAILABLE:"));
        assert.ok(!JSON.stringify(log.mock.calls.map((c) => c.arguments)).includes(email));
    });

    test("an unexpected error: 500, general text, and not counted as a wrong try", async (t) => {
        const [email, ip] = [await person(), newIp()];
        t.mock.method(console, "error", () => {});
        const mocked = t.mock.method(mongoose.model("User"), "findOne", () => { throw new Error("secret-host.example refused"); });
        for (let i = 0; i < 7; i += 1) {
            const res = await login(email, WRONG, ip);
            assert.equal(res.status, 500);
            assert.deepEqual(res.body, { success: false, message: "An unexpected error occurred" });
        }
        mocked.mock.restore();
        assert.equal((await login(email, RIGHT, ip)).status, 200);
    });

    test("a missing body is a 400, not an error", async () => {
        assert.equal((await request(app).post("/api/v1/login")).status, 400);
    });

    test("the browser may read Retry-After", async () => {
        const res = await login(newEmail(), WRONG, newIp()).set("Origin", "http://localhost:5173");
        assert.match(res.get("Access-Control-Expose-Headers") ?? "", /Retry-After/);
    });

    test("an old 6-character password still signs in", async () => {
        const email = await person();
        await mongoose.model("User").collection.updateOne({ email }, { $set: { password: await bcrypt.hash("old123", 10) } });
        assert.equal((await login(email, "old123", newIp())).status, 200);
    });
});
