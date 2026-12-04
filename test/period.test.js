// Phase 4A: the period helper (pure, no database).
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
    resolvePeriod, previousPeriod, sameLastYear, localDateString, localMidnight,
    wholeMonthsIn, monthFractions, seriesBuckets, PeriodError,
} from "../src/utils/period.js";

beforeEach(() => {
    delete process.env.BUSINESS_TIMEZONE;
    delete process.env.FY_START_MONTH;
});

const span = (p) => [p.startDate, p.endDate];
const iso = (d) => d.toISOString();

describe("period helper", () => {
    test("Karachi day cut: 20:30 UTC on 31 Jan is 1 Feb local", () => {
        const late = new Date("2026-01-31T20:30:00Z");
        assert.equal(localDateString(late), "2026-02-01");
        const feb = resolvePeriod({ period: "month", date: "2026-02-10" });
        assert.ok(late >= feb.start && late < feb.end, "belongs to February");
        const jan = resolvePeriod({ period: "month", date: "2026-01-10" });
        assert.ok(!(late >= jan.start && late < jan.end), "not January");
        assert.equal(iso(feb.start), "2026-01-31T19:00:00.000Z");
        assert.equal(iso(feb.end), "2026-02-28T19:00:00.000Z"); // exclusive end
    });

    test("day and week (Monday start)", () => {
        const d = resolvePeriod({ period: "day", date: "2026-12-05" });
        assert.equal(iso(d.start), "2026-12-04T19:00:00.000Z");
        assert.equal(iso(d.end), "2026-12-05T19:00:00.000Z");
        assert.equal(d.key, "2026-12-05");

        const w = resolvePeriod({ period: "week", date: "2026-12-05" }); // a Saturday
        assert.deepEqual(span(w), ["2026-11-30", "2026-12-06"]);
        assert.equal(w.days, 7);
        const sunday = resolvePeriod({ period: "week", date: "2026-12-06" });
        assert.deepEqual(span(sunday), ["2026-11-30", "2026-12-06"], "Sunday is the last day");
        assert.deepEqual(span(previousPeriod(w)), ["2026-11-23", "2026-11-29"]);
        assert.deepEqual(span(sameLastYear(w)), ["2025-12-01", "2025-12-07"], "52 weeks earlier, same weekdays");
    });

    test("July financial year quarters and boundaries", () => {
        const q = (date) => resolvePeriod({ period: "quarter", date });
        assert.deepEqual(span(q("2026-07-01")), ["2026-07-01", "2026-09-30"]);
        assert.equal(q("2026-07-01").key, "FY2026-27-Q1");
        assert.deepEqual(span(q("2026-09-30")), ["2026-07-01", "2026-09-30"]);
        assert.deepEqual(span(q("2026-10-01")), ["2026-10-01", "2026-12-31"]);
        assert.equal(q("2026-12-31").key, "FY2026-27-Q2");
        assert.deepEqual(span(q("2027-01-15")), ["2027-01-01", "2027-03-31"]);
        assert.equal(q("2027-01-15").key, "FY2026-27-Q3");
        assert.deepEqual(span(q("2027-06-30")), ["2027-04-01", "2027-06-30"]);
        assert.equal(q("2027-06-30").key, "FY2026-27-Q4");
        assert.match(q("2027-06-30").label, /Q4 FY 2026-27/);

        // Exact instants: Q1 starts at local midnight 1 Jul.
        assert.equal(iso(q("2026-08-01").start), "2026-06-30T19:00:00.000Z");
        assert.equal(iso(q("2026-08-01").end), "2026-09-30T19:00:00.000Z");
    });

    test("financial year FY 2026-27 = 1 Jul 2026 – 30 Jun 2027", () => {
        for (const date of ["2026-07-01", "2026-12-05", "2027-06-30"]) {
            const y = resolvePeriod({ period: "year", date });
            assert.deepEqual(span(y), ["2026-07-01", "2027-06-30"]);
            assert.equal(y.label, "FY 2026-27");
        }
        assert.equal(resolvePeriod({ period: "year", date: "2026-06-30" }).label, "FY 2025-26");
    });

    test("FY_START_MONTH is configurable", () => {
        process.env.FY_START_MONTH = "1";
        assert.deepEqual(span(resolvePeriod({ period: "year", date: "2026-05-05" })), ["2026-01-01", "2026-12-31"]);
        assert.equal(resolvePeriod({ period: "year", date: "2026-05-05" }).label, "FY 2026");
        assert.deepEqual(span(resolvePeriod({ period: "quarter", date: "2026-05-05" })), ["2026-04-01", "2026-06-30"]);
    });

    test("previous period compares whole calendar units", () => {
        const feb = resolvePeriod({ period: "month", date: "2026-02-14" });
        assert.deepEqual(span(previousPeriod(feb)), ["2026-01-01", "2026-01-31"]);
        const mar = resolvePeriod({ period: "month", date: "2026-03-31" });
        assert.deepEqual(span(previousPeriod(mar)), ["2026-02-01", "2026-02-28"]);

        const q2 = resolvePeriod({ period: "quarter", date: "2026-11-01" });
        assert.equal(previousPeriod(q2).key, "FY2026-27-Q1");
        const q1 = resolvePeriod({ period: "quarter", date: "2026-08-01" });
        assert.equal(previousPeriod(q1).key, "FY2025-26-Q4");
        assert.deepEqual(span(previousPeriod(q1)), ["2026-04-01", "2026-06-30"]);

        const fy = resolvePeriod({ period: "year", date: "2026-08-01" });
        assert.equal(previousPeriod(fy).label, "FY 2025-26");

        const day = resolvePeriod({ period: "day", date: "2026-03-01" });
        assert.equal(previousPeriod(day).key, "2026-02-28");

        const custom = resolvePeriod({ period: "custom", startDate: "2026-03-10", endDate: "2026-03-19" });
        assert.deepEqual(span(previousPeriod(custom)), ["2026-02-28", "2026-03-09"], "same length, right before");
    });

    test("same period last year", () => {
        assert.deepEqual(span(sameLastYear(resolvePeriod({ period: "month", date: "2026-02-10" }))), ["2025-02-01", "2025-02-28"]);
        assert.equal(sameLastYear(resolvePeriod({ period: "quarter", date: "2026-11-01" })).key, "FY2025-26-Q2");
        assert.equal(sameLastYear(resolvePeriod({ period: "year", date: "2026-11-01" })).label, "FY 2025-26");
        assert.equal(sameLastYear(resolvePeriod({ period: "day", date: "2028-02-29" })).key, "2027-02-28");
        assert.deepEqual(
            span(sameLastYear(resolvePeriod({ period: "custom", startDate: "2026-01-05", endDate: "2026-01-20" }))),
            ["2025-01-05", "2025-01-20"]
        );
    });

    test("custom ranges: validation and the 366-day limit", () => {
        const ok = resolvePeriod({ period: "custom", startDate: "2026-01-01", endDate: "2027-01-01" });
        assert.equal(ok.days, 366);
        assert.throws(() => resolvePeriod({ period: "custom", startDate: "2026-01-01", endDate: "2027-01-02" }), PeriodError);
        assert.throws(() => resolvePeriod({ period: "custom", startDate: "2026-02-01", endDate: "2026-01-01" }), PeriodError);
        assert.throws(() => resolvePeriod({ period: "custom", startDate: "2026-01-01" }), PeriodError);
        assert.throws(() => resolvePeriod({ period: "month", date: "2026-02-30" }), PeriodError);
        assert.throws(() => resolvePeriod({ period: "month", date: "31/01/2026" }), PeriodError);
        assert.throws(() => resolvePeriod({ period: "fortnight" }), PeriodError);
    });

    test("default anchor is today in the business time zone", () => {
        const now = new Date("2026-03-31T19:30:00Z"); // 00:30 on 1 Apr in Karachi
        assert.equal(resolvePeriod({ period: "day" }, now).key, "2026-04-01");
        assert.equal(resolvePeriod({ period: "month" }, now).key, "2026-04");
    });

    test("works for a zone with daylight saving", () => {
        process.env.BUSINESS_TIMEZONE = "America/New_York";
        const d = resolvePeriod({ period: "day", date: "2026-03-08" }); // clocks go forward
        assert.equal(iso(d.start), "2026-03-08T05:00:00.000Z");
        assert.equal(iso(d.end), "2026-03-09T04:00:00.000Z");
        assert.equal(iso(localMidnight("2026-07-01")), "2026-07-01T04:00:00.000Z");
    });

    test("whole months, month fractions and chart buckets", () => {
        const c = resolvePeriod({ period: "custom", startDate: "2026-01-15", endDate: "2026-03-31" });
        assert.deepEqual(wholeMonthsIn(c).map((m) => m.key), ["2026-02", "2026-03"]);
        assert.deepEqual(wholeMonthsIn(resolvePeriod({ period: "quarter", date: "2026-08-01" })).map((m) => m.key),
            ["2026-07", "2026-08", "2026-09"]);
        assert.deepEqual(wholeMonthsIn(resolvePeriod({ period: "week", date: "2026-08-05" })), []);

        const f = monthFractions("2026-01-17", "2026-02-15");
        assert.deepEqual(f.map((x) => x.key), ["2026-01", "2026-02"]);
        assert.equal(f[0].fraction, 15 / 31);
        assert.equal(f[1].fraction, 14 / 28);

        assert.equal(seriesBuckets(resolvePeriod({ period: "month", date: "2026-02-01" })).keys.length, 28);
        const qb = seriesBuckets(resolvePeriod({ period: "quarter", date: "2026-08-01" }));
        assert.equal(qb.unit, "month");
        assert.deepEqual(qb.keys, ["2026-07", "2026-08", "2026-09"]);
    });
});
