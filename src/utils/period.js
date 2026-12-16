/**
 * Report periods cut in the business's own time zone.
 *
 * Servers run in UTC but the business runs in Pakistan time, so "today",
 * "this month" or "Q2" must start at local midnight, not UTC midnight.
 * Everything here is pure (no database) and works on local calendar dates
 * ("YYYY-MM-DD") until the very end, where the local midnights are turned
 * into UTC instants with Intl (so a zone with daylight saving also works).
 *
 * Settings (environment):
 *   BUSINESS_TIMEZONE  IANA zone, default "Asia/Karachi"
 *   FY_START_MONTH     first month of the financial year, 1–12, default 7 (July)
 *
 * A resolved period:
 *   { type, key, label, startDate, endDate, endExclusiveDate, start, end, days, timeZone }
 *   start/end are Dates; `end` is EXCLUSIVE (first instant after the period).
 *   startDate/endDate are local calendar dates, endDate inclusive.
 */

export const PERIOD_TYPES = ["day", "week", "month", "quarter", "year", "custom"];
export const MAX_CUSTOM_DAYS = 366;

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August",
    "September", "October", "November", "December"];

export class PeriodError extends Error {
    constructor(message) {
        super(message);
        this.name = "PeriodError";
        this.status = 400;
    }
}

// ── Settings ───────────────────────────────────────────────────────────────

const formatterCache = new Map();

function partsFormatter(timeZone) {
    let f = formatterCache.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone, hourCycle: "h23",
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", second: "2-digit",
        });
        formatterCache.set(timeZone, f);
    }
    return f;
}

function isValidZone(timeZone) {
    try {
        partsFormatter(timeZone);
        return true;
    } catch {
        return false;
    }
}

/** The business time zone (falls back to UTC when the setting is not a real zone). */
export function businessTimeZone() {
    const tz = process.env.BUSINESS_TIMEZONE || "Asia/Karachi";
    return isValidZone(tz) ? tz : "UTC";
}

/** First month (1–12) of the financial year. */
export function fyStartMonth() {
    const m = parseInt(process.env.FY_START_MONTH ?? "7", 10);
    return m >= 1 && m <= 12 ? m : 7;
}

// ── Civil (calendar) date arithmetic, no time zone involved ────────────────

const pad = (n) => String(n).padStart(2, "0");

export function toDateString({ y, m, d }) {
    return `${y}-${pad(m)}-${pad(d)}`;
}

/** Parse "YYYY-MM-DD" into { y, m, d }; throws PeriodError for anything else. */
export function parseDateString(s, label = "date") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ""));
    if (!match) throw new PeriodError(`${label} must be a date in YYYY-MM-DD format`);
    const y = +match[1], m = +match[2], d = +match[3];
    if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m) || y < 2000 || y > 2100) {
        throw new PeriodError(`${label} is not a valid date`);
    }
    return { y, m, d };
}

export function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Add days to a "YYYY-MM-DD" date. */
export function addDays(dateStr, n) {
    const { y, m, d } = parseLoose(dateStr);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return toDateString({ y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() });
}

/** First day of the month `n` months after the month of `dateStr`. */
export function addMonthsToFirst(dateStr, n) {
    const { y, m } = parseLoose(dateStr);
    const idx = y * 12 + (m - 1) + n;
    return toDateString({ y: Math.floor(idx / 12), m: (idx % 12) + 1, d: 1 });
}

/**
 * Same day `n` calendar months later (or earlier, n < 0), clamped to the end
 * of the target month: 31 Jan + 1 → 28/29 Feb, 29 Feb 2028 + 12 → 28 Feb 2029.
 * Used for subscription renewals.
 */
export function addMonthsClamped(dateStr, n) {
    const { y, m, d } = parseLoose(dateStr);
    const idx = y * 12 + (m - 1) + n;
    const ty = Math.floor(idx / 12);
    const tm = idx - ty * 12 + 1;
    return toDateString({ y: ty, m: tm, d: Math.min(d, daysInMonth(ty, tm)) });
}

/** Same date one year earlier (29 Feb → 28 Feb). */
export function minusOneYear(dateStr) {
    const { y, m, d } = parseLoose(dateStr);
    return toDateString({ y: y - 1, m, d: Math.min(d, daysInMonth(y - 1, m)) });
}

/** Whole days from a to b (b − a). */
export function daysBetween(a, b) {
    const pa = parseLoose(a), pb = parseLoose(b);
    return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

function parseLoose(s) {
    const [y, m, d] = String(s).split("-").map(Number);
    return { y, m, d };
}

/** 0 = Monday … 6 = Sunday */
function weekdayMon0(dateStr) {
    const { y, m, d } = parseLoose(dateStr);
    return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

// ── Time zone conversion ───────────────────────────────────────────────────

/** Offset (ms) of `timeZone` from UTC at the instant `ms`. */
function zoneOffsetMs(ms, timeZone) {
    const p = Object.fromEntries(
        partsFormatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value])
    );
    const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    return asUTC - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of local midnight at the start of `dateStr` in `timeZone`. */
export function localMidnight(dateStr, timeZone = businessTimeZone()) {
    const { y, m, d } = parseLoose(dateStr);
    const guess = Date.UTC(y, m - 1, d);
    const off1 = zoneOffsetMs(guess, timeZone);
    let t = guess - off1;
    const off2 = zoneOffsetMs(t, timeZone);
    if (off2 !== off1) t = guess - off2; // crossed a DST change
    return new Date(t);
}

/** The local calendar date ("YYYY-MM-DD") of an instant in `timeZone`. */
export function localDateString(date = new Date(), timeZone = businessTimeZone()) {
    const p = Object.fromEntries(
        partsFormatter(timeZone).formatToParts(new Date(date)).map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}-${p.day}`;
}

/** Today in the business time zone. */
export function todayLocal(now = new Date()) {
    return localDateString(now, businessTimeZone());
}

// ── Financial year ─────────────────────────────────────────────────────────

/** The financial year containing a local date: { startYear, startDate, label, key }. */
export function financialYearOf(dateStr, startMonth = fyStartMonth()) {
    const { y, m } = parseLoose(dateStr);
    const startYear = m >= startMonth ? y : y - 1;
    const startDate = toDateString({ y: startYear, m: startMonth, d: 1 });
    const crosses = startMonth !== 1;
    const label = crosses ? `FY ${startYear}-${pad((startYear + 1) % 100)}` : `FY ${startYear}`;
    const key = crosses ? `FY${startYear}-${pad((startYear + 1) % 100)}` : `FY${startYear}`;
    return { startYear, startDate, label, key };
}

/** ISO-8601 week number and week-year of a Monday-based week. */
function isoWeek(mondayStr) {
    const thursday = addDays(mondayStr, 3);
    const { y } = parseLoose(thursday);
    const week = Math.floor(daysBetween(`${y}-01-01`, thursday) / 7) + 1;
    return { year: y, week };
}

/** "2026-12-05" → "5 Dec 2026". */
export function fmtDay(dateStr) {
    const { y, m, d } = parseLoose(dateStr);
    return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
}

// ── Resolve ────────────────────────────────────────────────────────────────

function build(type, startDate, endExclusiveDate, key, label, timeZone) {
    return {
        type, key, label,
        startDate,
        endDate: addDays(endExclusiveDate, -1),
        endExclusiveDate,
        start: localMidnight(startDate, timeZone),
        end: localMidnight(endExclusiveDate, timeZone),
        days: daysBetween(startDate, endExclusiveDate),
        timeZone,
    };
}

/**
 * Resolve report query params into a period.
 *   period    day | week | month | quarter | year | custom (default month)
 *   date      anchor date YYYY-MM-DD (default: today in the business zone)
 *   startDate, endDate  — custom only, both inclusive, at most 366 days
 */
export function resolvePeriod({ period = "month", date, startDate, endDate } = {}, now = new Date()) {
    const timeZone = businessTimeZone();
    if (!PERIOD_TYPES.includes(period)) {
        throw new PeriodError(`period must be one of: ${PERIOD_TYPES.join(", ")}`);
    }

    if (period === "custom") {
        if (!startDate || !endDate) throw new PeriodError("startDate and endDate are required for a custom period");
        const s = toDateString(parseDateString(startDate, "startDate"));
        const e = toDateString(parseDateString(endDate, "endDate"));
        if (e < s) throw new PeriodError("endDate must not be before startDate");
        const days = daysBetween(s, e) + 1;
        if (days > MAX_CUSTOM_DAYS) throw new PeriodError(`A custom period can be at most ${MAX_CUSTOM_DAYS} days`);
        const label = s === e ? fmtDay(s) : `${fmtDay(s)} – ${fmtDay(e)}`;
        return build("custom", s, addDays(e, 1), `${s}_${e}`, label, timeZone);
    }

    const anchor = date ? toDateString(parseDateString(date, "date")) : localDateString(now, timeZone);
    const { y, m } = parseLoose(anchor);

    switch (period) {
        case "day":
            return build("day", anchor, addDays(anchor, 1), anchor, fmtDay(anchor), timeZone);

        case "week": {
            const monday = addDays(anchor, -weekdayMon0(anchor));
            const sunday = addDays(monday, 6);
            const { year, week } = isoWeek(monday);
            return build("week", monday, addDays(monday, 7), `${year}-W${pad(week)}`,
                `Week ${week}: ${fmtDay(monday)} – ${fmtDay(sunday)}`, timeZone);
        }

        case "month": {
            const first = toDateString({ y, m, d: 1 });
            return build("month", first, addMonthsToFirst(first, 1), `${y}-${pad(m)}`,
                `${MONTHS_LONG[m - 1]} ${y}`, timeZone);
        }

        case "quarter": {
            const fy = financialYearOf(anchor);
            const monthsIn = (y * 12 + m - 1) - (fy.startYear * 12 + fyStartMonth() - 1);
            const q = Math.floor(monthsIn / 3); // 0..3
            const qStart = addMonthsToFirst(fy.startDate, q * 3);
            const qEnd = addMonthsToFirst(qStart, 3);
            const a = parseLoose(qStart), b = parseLoose(addMonthsToFirst(qStart, 2));
            const span = a.y === b.y
                ? `${MONTHS_SHORT[a.m - 1]}–${MONTHS_SHORT[b.m - 1]} ${a.y}`
                : `${MONTHS_SHORT[a.m - 1]} ${a.y}–${MONTHS_SHORT[b.m - 1]} ${b.y}`;
            return build("quarter", qStart, qEnd, `${fy.key}-Q${q + 1}`, `Q${q + 1} ${fy.label} (${span})`, timeZone);
        }

        case "year": {
            const fy = financialYearOf(anchor);
            return build("year", fy.startDate, addMonthsToFirst(fy.startDate, 12), fy.key, fy.label, timeZone);
        }
    }
    throw new PeriodError("Unknown period");
}

/** The period of the same length immediately before `p` (whole calendar units). */
export function previousPeriod(p) {
    switch (p.type) {
        case "day":     return resolvePeriod({ period: "day", date: addDays(p.startDate, -1) });
        case "week":    return resolvePeriod({ period: "week", date: addDays(p.startDate, -7) });
        case "month":   return resolvePeriod({ period: "month", date: addMonthsToFirst(p.startDate, -1) });
        case "quarter": return resolvePeriod({ period: "quarter", date: addMonthsToFirst(p.startDate, -3) });
        case "year":    return resolvePeriod({ period: "year", date: addMonthsToFirst(p.startDate, -12) });
        case "custom": {
            const n = p.days;
            return resolvePeriod({
                period: "custom",
                startDate: addDays(p.startDate, -n),
                endDate: addDays(p.startDate, -1),
            });
        }
    }
    throw new PeriodError("Unknown period");
}

/**
 * The same period one year earlier. A week compares with the week 52 weeks
 * earlier (same weekdays); 29 Feb falls back to 28 Feb.
 */
export function sameLastYear(p) {
    switch (p.type) {
        case "day":     return resolvePeriod({ period: "day", date: minusOneYear(p.startDate) });
        case "week":    return resolvePeriod({ period: "week", date: addDays(p.startDate, -364) });
        case "month":
        case "quarter":
        case "year":    return resolvePeriod({ period: p.type, date: addMonthsToFirst(p.startDate, -12) });
        case "custom":
            return resolvePeriod({
                period: "custom",
                startDate: minusOneYear(p.startDate),
                endDate: minusOneYear(p.endDate),
            });
    }
    throw new PeriodError("Unknown period");
}

// ── Helpers for reports ────────────────────────────────────────────────────

/**
 * Whole calendar months lying completely inside the period:
 * [{ year, month, key: "YYYY-MM", startDate, endExclusiveDate }]
 */
export function wholeMonthsIn(p) {
    const out = [];
    let first = p.startDate.endsWith("-01") ? p.startDate : addMonthsToFirst(p.startDate, 1);
    while (true) {
        const next = addMonthsToFirst(first, 1);
        if (next > p.endExclusiveDate) break;
        const { y, m } = parseLoose(first);
        out.push({ year: y, month: m, key: `${y}-${pad(m)}`, startDate: first, endExclusiveDate: next });
        first = next;
    }
    return out;
}

/**
 * Calendar months touched by a local date range [startDate, endExclusiveDate),
 * with the share of each month's days inside the range:
 * [{ key: "YYYY-MM", fraction }] — fraction is 1 for a whole month.
 */
export function monthFractions(startDate, endExclusiveDate) {
    const out = [];
    let first = addMonthsToFirst(startDate, 0);
    while (first < endExclusiveDate) {
        const next = addMonthsToFirst(first, 1);
        const from = startDate > first ? startDate : first;
        const to = endExclusiveDate < next ? endExclusiveDate : next;
        const { y, m } = parseLoose(first);
        const days = daysBetween(from, to);
        if (days > 0) out.push({ key: `${y}-${pad(m)}`, fraction: days / daysInMonth(y, m) });
        first = next;
    }
    return out;
}

/**
 * Chart buckets for a period: by day for day/week/month (and custom up to 62
 * days), by month for quarter/year (and longer custom ranges).
 * Returns { unit: "day"|"month", format (for $dateToString), keys: [...] }.
 */
export function seriesBuckets(p) {
    const byDay = ["day", "week", "month"].includes(p.type) || (p.type === "custom" && p.days <= 62);
    const keys = [];
    if (byDay) {
        for (let d = p.startDate; d < p.endExclusiveDate; d = addDays(d, 1)) keys.push(d);
        return { unit: "day", format: "%Y-%m-%d", keys };
    }
    for (let f = addMonthsToFirst(p.startDate, 0); f < p.endExclusiveDate; f = addMonthsToFirst(f, 1)) {
        keys.push(f.slice(0, 7));
    }
    return { unit: "month", format: "%Y-%m", keys };
}

/** A sub-range of a period, as a plain range object usable by the report queries. */
export function rangeOf(startDate, endExclusiveDate, timeZone = businessTimeZone()) {
    return {
        startDate,
        endExclusiveDate,
        start: localMidnight(startDate, timeZone),
        end: localMidnight(endExclusiveDate, timeZone),
        timeZone,
    };
}

/** JSON form of a period for API responses. */
export function periodJSON(p) {
    if (!p) return null;
    return {
        type: p.type, key: p.key, label: p.label,
        start: p.start, end: p.end,
        startDate: p.startDate, endDate: p.endDate,
        timeZone: p.timeZone,
    };
}
