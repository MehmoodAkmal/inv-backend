// Subscription expiry (Database): the pure helper utils/subscription.js and
// period.addMonthsClamped. No database here; the $expr parity test is in
// subscriptionStatusParity.test.js.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
    DUE_SOON_DAYS, DEFAULT_GRACE_DAYS, TRIAL_DAYS, SUBSCRIPTION_TYPES, SUBSCRIPTION_STATUSES,
    karachiDay, endOfKarachiDay, subscriptionType, subscriptionStatus, checkSubscriptionDates,
} from "../src/utils/subscription.js";
import { addMonthsClamped } from "../src/utils/period.js";

beforeEach(() => { delete process.env.BUSINESS_TIMEZONE; });

const at = (iso) => new Date(iso);
const iso = (d) => d.toISOString();
// "2026-12-20" stored the way the UI / new code does it: end of the Karachi day.
const endOf = (day) => endOfKarachiDay(day);
// The same day stored by a raw API call: UTC midnight.
const utcMidnight = (day) => new Date(`${day}T00:00:00.000Z`);

describe("constants", () => {
    test("values", () => {
        assert.equal(DUE_SOON_DAYS, 7);
        assert.equal(DEFAULT_GRACE_DAYS, 3);
        assert.equal(TRIAL_DAYS, 14);
        assert.deepEqual([...SUBSCRIPTION_TYPES], ["trial", "paid", "unlimited"]);
        assert.deepEqual([...SUBSCRIPTION_STATUSES], ["active", "due_soon", "grace", "expired", "no_date", "unlimited"]);
    });
});

describe("karachiDay / endOfKarachiDay", () => {
    test("karachiDay reads instants in Karachi time", () => {
        assert.equal(karachiDay(at("2026-12-20T18:59:59.999Z")), "2026-12-20");
        assert.equal(karachiDay(at("2026-12-20T19:00:00.000Z")), "2026-12-21");
        assert.equal(karachiDay(utcMidnight("2026-12-20")), "2026-12-20");
        assert.equal(karachiDay("2026-12-20T23:59:59.999+05:00"), "2026-12-20");
        assert.equal(karachiDay("2026-12-20"), "2026-12-20");
    });

    test("karachiDay gives null for empty or bad values", () => {
        for (const v of [null, undefined, "", "not a date", new Date("x"), {}, true]) {
            assert.equal(karachiDay(v), null, String(v));
        }
    });

    test("endOfKarachiDay is the last ms of the local day", () => {
        assert.equal(iso(endOfKarachiDay("2026-12-31")), "2026-12-31T18:59:59.999Z");
        assert.equal(karachiDay(endOfKarachiDay("2026-12-31")), "2026-12-31");
        assert.equal(iso(endOfKarachiDay("2028-02-29")), "2028-02-29T18:59:59.999Z");
    });
});

describe("subscriptionType", () => {
    test("stored type wins", () => {
        for (const t of SUBSCRIPTION_TYPES) {
            assert.equal(subscriptionType({ subscriptionType: t, paidUntil: null }), t);
            assert.equal(subscriptionType({ subscriptionType: t, paidUntil: endOf("2026-12-20") }), t);
        }
    });

    test("fallback for orgs made before types: date → paid, else unlimited", () => {
        assert.equal(subscriptionType({ paidUntil: endOf("2026-12-20") }), "paid");
        assert.equal(subscriptionType({ paidUntil: utcMidnight("2020-01-01") }), "paid");
        assert.equal(subscriptionType({ paidUntil: null }), "unlimited");
        assert.equal(subscriptionType({}), "unlimited");
        assert.equal(subscriptionType({ subscriptionType: "bogus", paidUntil: endOf("2026-12-20") }), "paid");
        assert.equal(subscriptionType({ subscriptionType: null }), "unlimited");
        assert.equal(subscriptionType(null), "unlimited");
    });
});

describe("subscriptionStatus", () => {
    const paid = (paidUntil, extra = {}) => ({ subscriptionType: "paid", paidUntil, ...extra });

    test("Karachi boundary table (paid until 20 Dec, grace 3 → access to end of 23 Dec)", () => {
        const rows = [
            ["2026-12-13T18:59:59.999Z", "active", 7, null],   // 13 Dec local
            ["2026-12-13T19:00:00.000Z", "due_soon", 6, null], // 14 Dec local
            ["2026-12-20T18:59:59.999Z", "due_soon", 0, null], // 20 Dec, last paid moment
            ["2026-12-20T19:00:00.000Z", "grace", -1, 3],      // 21 Dec
            ["2026-12-22T19:00:00.000Z", "grace", -3, 1],      // 23 Dec, last grace day
            ["2026-12-23T18:59:59.999Z", "grace", -3, 1],
            ["2026-12-23T19:00:00.000Z", "expired", -4, 0],    // 24 Dec local midnight
        ];
        for (const stored of [endOf("2026-12-20"), utcMidnight("2026-12-20")]) {
            for (const [now, status, daysLeft, graceDaysLeft] of rows) {
                const s = subscriptionStatus(paid(stored), at(now));
                assert.equal(s.status, status, `${iso(stored)} at ${now}`);
                assert.equal(s.daysLeft, daysLeft, `daysLeft at ${now}`);
                assert.equal(s.graceDaysLeft, graceDaysLeft, `graceDaysLeft at ${now}`);
                assert.equal(s.paidUntil, "2026-12-20");
                assert.equal(s.graceEndsOn, "2026-12-23");
                assert.equal(iso(s.accessEndsAt), "2026-12-23T19:00:00.000Z");
            }
        }
    });

    test("full summary shape", () => {
        const s = subscriptionStatus(paid(endOf("2027-03-31"), {
            graceDays: 5, subscriptionStart: at("2026-12-31T19:00:00.000Z"), createdAt: at("2026-01-01T00:00:00Z"),
        }), at("2026-12-16T06:00:00Z"));
        assert.deepEqual(Object.keys(s).sort(), [
            "accessEndsAt", "daysLeft", "graceDays", "graceDaysLeft", "graceEndsOn",
            "paidUntil", "status", "subscriptionStart", "type",
        ]);
        assert.equal(s.type, "paid");
        assert.equal(s.status, "active");
        assert.equal(s.subscriptionStart, "2027-01-01");
        assert.equal(s.graceDays, 5);
        assert.equal(s.graceEndsOn, "2027-04-05");
        assert.equal(JSON.parse(JSON.stringify(s)).accessEndsAt, "2027-04-05T19:00:00.000Z");
    });

    test("missing start falls back to createdAt's Karachi day", () => {
        const s = subscriptionStatus(paid(endOf("2027-01-31"), { createdAt: at("2026-03-01T20:00:00Z") }), at("2026-12-16T06:00:00Z"));
        assert.equal(s.subscriptionStart, "2026-03-02");
        assert.equal(subscriptionStatus({ subscriptionType: "paid" }).subscriptionStart, null);
    });

    test("missing or null graceDays means 3; other values are used", () => {
        const now = at("2026-12-23T12:00:00Z"); // 23 Dec local
        for (const g of [undefined, null]) {
            const s = subscriptionStatus(paid(endOf("2026-12-20"), { graceDays: g }), now);
            assert.equal(s.graceDays, 3);
            assert.equal(s.status, "grace");
        }
        assert.equal(subscriptionStatus(paid(endOf("2026-12-20"), { graceDays: 2 }), now).status, "expired");
        const five = subscriptionStatus(paid(endOf("2026-12-20"), { graceDays: 5 }), now);
        assert.equal(five.status, "grace");
        assert.equal(five.graceDaysLeft, 3);
    });

    test("trial follows the same Karachi boundaries", () => {
        const trial = { subscriptionType: "trial", paidUntil: endOf("2026-12-30") };
        assert.equal(subscriptionStatus(trial, at("2026-12-23T18:59:59Z")).status, "active");
        assert.equal(subscriptionStatus(trial, at("2026-12-23T19:00:00Z")).status, "due_soon");
        assert.equal(subscriptionStatus(trial, at("2026-12-30T19:00:00Z")).status, "grace");
        const ended = subscriptionStatus(trial, at("2027-01-02T19:00:00Z"));
        assert.equal(ended.status, "expired");
        assert.equal(ended.type, "trial");
        assert.equal(iso(ended.accessEndsAt), "2027-01-02T19:00:00.000Z");
    });

    test("unlimited is never blocked, even with an old date", () => {
        for (const paidUntil of [null, endOf("2020-01-01")]) {
            const s = subscriptionStatus({ subscriptionType: "unlimited", paidUntil }, at("2026-12-16T06:00:00Z"));
            assert.equal(s.status, "unlimited");
            assert.equal(s.type, "unlimited");
            assert.equal(s.accessEndsAt, null);
            assert.equal(s.graceEndsOn, null);
            assert.equal(s.daysLeft, null);
            assert.equal(s.graceDaysLeft, null);
        }
    });

    test("legacy org (no type): with a date → paid statuses, without → unlimited", () => {
        const now = at("2026-12-16T06:00:00Z");
        const old = subscriptionStatus({ paidUntil: endOf("2026-11-01") }, now);
        assert.equal(old.type, "paid");
        assert.equal(old.status, "expired");
        const none = subscriptionStatus({ paidUntil: null, subscriptionStatus: "trial" }, now);
        assert.equal(none.type, "unlimited");
        assert.equal(none.status, "unlimited");
    });

    test("trial or paid without a date is no_date (not blocked)", () => {
        for (const t of ["trial", "paid"]) {
            const s = subscriptionStatus({ subscriptionType: t, paidUntil: null }, at("2026-12-16T06:00:00Z"));
            assert.equal(s.status, "no_date");
            assert.equal(s.type, t);
            assert.equal(s.accessEndsAt, null);
            assert.equal(s.graceEndsOn, null);
        }
    });

    test("no org → no_date with type null", () => {
        const s = subscriptionStatus(null);
        assert.equal(s.status, "no_date");
        assert.equal(s.type, null);
        assert.equal(s.accessEndsAt, null);
    });

    test("due_soon edges: 6 days left is due_soon, 7 is active, today is due_soon", () => {
        const now = at("2026-12-16T06:00:00Z"); // 16 Dec local
        const st = (day) => subscriptionStatus(paid(endOf(day)), now);
        assert.equal(st("2026-12-23").status, "active");
        assert.equal(st("2026-12-23").daysLeft, 7);
        assert.equal(st("2026-12-22").status, "due_soon");
        assert.equal(st("2026-12-16").status, "due_soon");
        assert.equal(st("2026-12-16").daysLeft, 0);
        assert.equal(st("2026-12-15").status, "grace");
    });

    test("BUSINESS_TIMEZONE is honoured", () => {
        process.env.BUSINESS_TIMEZONE = "UTC";
        const s = subscriptionStatus(paid(utcMidnight("2026-12-20")), at("2026-12-23T23:59:59Z"));
        assert.equal(s.status, "grace");
        assert.equal(iso(s.accessEndsAt), "2026-12-24T00:00:00.000Z");
    });
});

describe("checkSubscriptionDates", () => {
    const today = "2026-12-16";

    test("unlimited skips every date rule", () => {
        assert.equal(checkSubscriptionDates({ type: "unlimited", today, isCreate: true }), null);
        assert.equal(checkSubscriptionDates({ type: "unlimited", paidDay: "2020-01-01", today, isCreate: true }), null);
    });

    for (const type of ["trial", "paid"]) {
        test(`${type}: date required, after start, not past on create`, () => {
            const missing = checkSubscriptionDates({ type, today, isCreate: true });
            assert.equal(missing.field, "paidUntil");
            assert.ok(missing.message);

            const sameAsStart = checkSubscriptionDates({ type, startDay: "2026-12-20", paidDay: "2026-12-20", today, isCreate: true });
            assert.equal(sameAsStart.field, "paidUntil");
            assert.match(sameAsStart.message, /after the start/);
            assert.ok(checkSubscriptionDates({ type, startDay: "2026-12-20", paidDay: "2026-12-19", today }));

            const past = checkSubscriptionDates({ type, startDay: "2026-12-01", paidDay: "2026-12-15", today, isCreate: true });
            assert.match(past.message, /past/);
            assert.equal(past.needsConfirm, undefined);

            assert.equal(checkSubscriptionDates({ type, startDay: "2026-12-16", paidDay: "2026-12-30", today, isCreate: true }), null);
            assert.equal(checkSubscriptionDates({ type, paidDay: today, today, isCreate: true }), null, "today is not past");
        });

        test(`${type}: a past date on update needs confirmPastDate`, () => {
            const ask = checkSubscriptionDates({ type, paidDay: "2026-12-10", today });
            assert.equal(ask.field, "paidUntil");
            assert.equal(ask.needsConfirm, true);
            assert.equal(checkSubscriptionDates({ type, paidDay: "2026-12-10", today, confirmPastDate: true }), null);
            // confirm never overrides "after the start"
            assert.ok(checkSubscriptionDates({ type, startDay: "2026-12-10", paidDay: "2026-12-05", today, confirmPastDate: true }));
        });
    }
});

describe("addMonthsClamped", () => {
    test("table", () => {
        const rows = [
            ["2026-01-31", 1, "2026-02-28"],
            ["2028-01-31", 1, "2028-02-29"],
            ["2028-02-29", 12, "2029-02-28"],
            ["2026-12-16", 1, "2027-01-16"],
            ["2026-12-31", 1, "2027-01-31"],
            ["2026-11-30", 3, "2027-02-28"],
            ["2026-08-31", 6, "2027-02-28"],
            ["2026-03-31", 1, "2026-04-30"],
            ["2026-12-16", 12, "2027-12-16"],
            ["2026-03-31", -1, "2026-02-28"],
            ["2026-01-15", -1, "2025-12-15"],
        ];
        for (const [day, n, want] of rows) assert.equal(addMonthsClamped(day, n), want, `${day} + ${n}`);
    });
});
