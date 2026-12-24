/**
 * Slows down password guessing (plans/phase-4-contract.md).
 *
 * Every try is counted BEFORE the password is checked, in one atomic update,
 * so many tries at once cannot slip through. A correct password takes its own
 * count back.
 *
 * An address the email signed in from during the last 30 days is "known": only
 * the first limit applies there. So nobody elsewhere (or on the same shared
 * internet connection with other emails) can keep the owner out of their shop.
 *
 * If the counters cannot be read or written, sign-in goes on without them: a
 * shop that cannot sell is worse than a few unlimited minutes, a visitor
 * cannot cause that failure, and accounts live in the same database anyway.
 */
import crypto from "node:crypto";
import net from "node:net";
import LoginAttempt from "../Schemas/loginAttempt.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * `free` wrong tries, then a wait after each further one (the last wait repeats).
 * sliding: the count is forgotten `period` after the last try. Otherwise it
 * runs for `period` from the first try, and starts again after a wait.
 */
export const LOGIN_LIMITS = Object.freeze({
    pair:  { free: 5, waits: [30 * SECOND, MINUTE, 5 * MINUTE, 15 * MINUTE], period: HOUR, sliding: true },
    email: { free: 30, waits: [15 * MINUTE], period: HOUR, sliding: false },
    addr:  { free: 100, waits: [15 * MINUTE], period: HOUR, sliding: false },
});
export const KNOWN_ADDRESS_MS = 30 * DAY;

// A slow counter must not hold up sign-in
const DB_LIMIT_MS = 3000;

const digest = (kind, value) => crypto
    .createHmac("sha256", process.env.ACCESS_SECRET)
    .update(`login-attempt:${kind}:${value}`)
    .digest("hex")
    .slice(0, 32);

const emailHash = (email) => digest("email", String(email).trim().toLowerCase());

/**
 * One key per internet connection: "::ffff:1.2.3.4" is 1.2.3.4, and an IPv6
 * address counts as its /64 network, because one device can use all of it.
 */
export function normalizeAddress(ip) {
    const address = String(ip ?? "").trim().toLowerCase().split("%")[0];
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return mapped[1];
    if (!net.isIPv6(address)) return address || "unknown";
    const [head, tail] = address.split("::");
    const start = head ? head.split(":") : [];
    const end = tail ? tail.split(":") : [];
    const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
    const groups = [...start, ...Array(zeros).fill("0"), ...end];
    return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

const keysFor = (email, ip) => {
    const e = emailHash(email);
    const a = digest("addr", normalizeAddress(ip));
    return { pair: `pair:${e}:${a}`, email: `email:${e}`, addr: `addr:${a}`, known: `known:${e}:${a}` };
};

const logUnavailable = (err) => console.error("LOGIN_LIMIT_UNAVAILABLE:", err.message);

const secondsUntil = (date, now) => Math.max(1, Math.ceil((date - now) / SECOND));

/**
 * Count one try, atomically. Returns { allowed, retryAfterSeconds, undo }.
 * A key that is waiting is left unchanged, so knocking does not extend a wait.
 */
async function countTry(kind, key, now) {
    const { free, waits, period, sliding } = LOGIN_LIMITS[kind];
    const tryId = crypto.randomUUID();
    const waiting = { $gt: ["$blockedUntil", now] };
    const running = { $gt: ["$expiresAt", now] };
    const wait = {
        $switch: {
            branches: waits.slice(0, -1).map((ms, i) => ({
                case: { $eq: ["$count", free + i] }, then: new Date(now.getTime() + ms),
            })).concat({
                case: { $gte: ["$count", free + waits.length - 1] },
                then: new Date(now.getTime() + waits.at(-1)),
            }),
            default: null,
        },
    };
    const mine = { $eq: ["$lastTry", tryId] };
    const windowEnd = { $add: ["$startedAt", period] };
    const update = [
        {
            $set: {
                count: { $cond: [waiting, "$count", { $cond: [running, { $add: ["$count", 1] }, 1] }] },
                startedAt: { $cond: [{ $or: [waiting, running] }, "$startedAt", now] },
                lastTry: { $cond: [waiting, "$lastTry", tryId] },
            },
        },
        { $set: { blockedUntil: { $cond: [mine, wait, "$blockedUntil"] } } },
        {
            $set: {
                expiresAt: {
                    $cond: [mine,
                        sliding ? new Date(now.getTime() + period) : { $ifNull: ["$blockedUntil", windowEnd] },
                        "$expiresAt"],
                },
            },
        },
    ];
    const options = { upsert: true, returnDocument: "after", updatePipeline: true, maxTimeMS: DB_LIMIT_MS };
    const run = () => LoginAttempt.findOneAndUpdate({ _id: key }, update, options).lean();
    // Two first tries at the same moment can both insert: the loser tries again
    const doc = await run().catch((err) => {
        if (err?.code === 11000) return run();
        throw err;
    });
    if (doc.lastTry !== tryId) {
        return { allowed: false, retryAfterSeconds: secondsUntil(doc.blockedUntil, now) };
    }

    // Take this one try back, and the wait it (or a later try) caused
    const lift = { $or: [{ $lt: ["$count", free] }, { $eq: ["$blockedUntil", doc.blockedUntil ?? now] }] };
    const undo = () => LoginAttempt.updateOne({ _id: key, startedAt: doc.startedAt, count: { $gt: 0 } }, [
        { $set: { count: { $subtract: ["$count", 1] } } },
        {
            $set: {
                blockedUntil: { $cond: [lift, null, "$blockedUntil"] },
                expiresAt: sliding ? "$expiresAt" : { $cond: [lift, windowEnd, "$expiresAt"] },
            },
        },
    ], { updatePipeline: true, maxTimeMS: DB_LIMIT_MS });
    return { allowed: true, undo };
}

/** Counting that never throws: a broken counter lets the try through. */
const safeCountTry = (kind, key, now) => countTry(kind, key, now).catch((err) => {
    logUnavailable(err);
    return { allowed: true, undo: async () => {} };
});

/** Run every step, whatever happens to the others. Never throws. */
const settle = async (steps) => {
    for (const result of await Promise.allSettled(steps.map(async (step) => step()))) {
        if (result.status === "rejected") logUnavailable(result.reason);
    }
};

const OPEN = Object.freeze({ allowed: true, correctPassword: async () => {}, cancel: async () => {} });

/**
 * Call before checking a password. Returns either
 *   { allowed: false, retryAfterSeconds }  or
 *   { allowed: true, correctPassword({ remember }), cancel() }
 * where correctPassword clears the counter of this email and address (remember:
 * keep the address as known), and cancel takes the try back when the password
 * was never checked. A wrong password needs no call: it is already counted.
 */
export async function beginLoginTry({ email, ip }) {
    let keys;
    let known;
    const now = new Date();
    try {
        keys = keysFor(email, ip);
        // Cheap look first: a waiting visitor causes one read and no write
        const docs = await LoginAttempt.find({ _id: { $in: Object.values(keys) }, expiresAt: { $gt: now } })
            .maxTimeMS(DB_LIMIT_MS).lean();
        const byKey = new Map(docs.map((d) => [d._id, d]));
        known = byKey.has(keys.known);
        const waits = (known ? ["pair"] : ["pair", "email", "addr"])
            .map((kind) => byKey.get(keys[kind])?.blockedUntil)
            .filter((until) => until > now);
        if (waits.length) return { allowed: false, retryAfterSeconds: secondsUntil(Math.max(...waits), now) };
    } catch (err) {
        logUnavailable(err);
        return OPEN;
    }

    // The address first: once it has to wait, it cannot create more documents
    const counted = [];
    const steps = known ? [["pair"]] : [["addr"], ["email", "pair"]];
    for (const kinds of steps) {
        counted.push(...await Promise.all(kinds.map((kind) => safeCountTry(kind, keys[kind], now))));
        const refused = counted.filter((c) => !c.allowed);
        if (refused.length) {
            await settle(counted.filter((c) => c.allowed).map((c) => c.undo));
            return { allowed: false, retryAfterSeconds: Math.max(...refused.map((c) => c.retryAfterSeconds)) };
        }
    }

    const cancel = () => settle(counted.map((c) => c.undo));
    const correctPassword = ({ remember = false } = {}) => settle([
        () => LoginAttempt.deleteOne({ _id: keys.pair }).maxTimeMS(DB_LIMIT_MS),
        // Only this try's own count, never the whole counter: otherwise a
        // guesser could reset it by signing in to an account of their own
        ...counted.slice(0, -1).map((c) => c.undo),
        ...(remember ? [() => LoginAttempt.updateOne(
            { _id: keys.known },
            { $set: { expiresAt: new Date(now.getTime() + KNOWN_ADDRESS_MS) } },
            { upsert: true, maxTimeMS: DB_LIMIT_MS }
        )] : []),
    ]);
    return { allowed: true, correctPassword, cancel };
}

/**
 * Forget the wrong tries for an email, everywhere (after a password reset).
 * Never throws: the new password has to reach the screen either way.
 */
export async function clearLoginTries(email) {
    try {
        const e = emailHash(email);
        await LoginAttempt.deleteMany({
            $or: [{ _id: `email:${e}` }, { _id: { $regex: `^pair:${e}:` } }],
        }).maxTimeMS(DB_LIMIT_MS);
    } catch (err) {
        logUnavailable(err);
    }
}
