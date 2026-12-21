import { todayLocal } from "../../utils/period.js";
import { balanceSheet } from "./balanceSheet.js";
import {
    CHECK_DEFS, CHECK_RUNNERS, buildCheck, isTimeout, makeContext, runChecks,
} from "./consistency.js";
import {
    PERIOD_DEFS, PERIOD_KEYS, PERIOD_RUNNERS, SALES_LIMIT, nominalWindow, scopeOf, windowOut,
} from "./periodChecks.js";
import JournalEntry from "../../Schemas/journalEntry.js";
import { badRequest, ledgerOf, notReady } from "./reports.js";
import { SOURCE_DEFS, SOURCE_KEYS, SOURCE_RUNNERS } from "./sourceChecks.js";

/**
 * The Checks page (plans/general-ledger-phase3.md section 5), steps 3c and 3d.
 * GET /ledger/checks?section=books|drawer|period|sources. Owner only, read only.
 *
 *   books    balanced, hoAccount, partitions, sheet, branchSum, ar, ap, inventory, transit
 *   drawer   drawer (a warning: late items make it differ)
 *   period   salesDocs, plRecon, plOld (the bridge to the Reports page)
 *   sources  missingEntries, drift, orphanEntries, ruleErrors
 *
 * `period` and `sources` take the P&L's period query (period, date, startDate,
 * endDate; default month), clamped to start the day AFTER go-live, with a
 * size guard (see periodChecks.js). They answer `window` and, when the window
 * is empty, every check is `skipped` with `reason: "too_early"`.
 *
 * The page calls the sections one after another, so each is its own function
 * call under the host's time limit: a section has a deadline (about 24 s) and
 * every query a maxTimeMS (10 s). A check that runs out of time comes back as
 * `status:"too_slow"` (never an HTTP 503) and the other checks still run.
 * Nothing here writes, and the slow checks are NOT part of checkLedger() (the
 * Start response calls that).
 */

export const SECTIONS = Object.freeze(["books", "drawer", "period", "sources"]);
export const SECTION_DEADLINE_MS = 24000;
export const QUERY_MAX_TIME_MS = 10000;

const SECTION_CHECKS = Object.freeze({
    books: ["balanced", "hoAccount", "partitions", "sheet", "branchSum", "ar", "ap", "inventory", "transit"],
    drawer: ["drawer"],
    period: PERIOD_KEYS,
    sources: SOURCE_KEYS,
});

const SHEET_DEFS = {
    sheet: { key: "sheet", label: "The balance sheet balances (All, Head office and every branch)", severity: "error", hint: "support" },
    branchSum: { key: "branchSum", label: "The branches add up to the whole (net assets, equity, profit)", severity: "error", hint: "support" },
};
const DEFS = { ...CHECK_DEFS, ...SHEET_DEFS, ...PERIOD_DEFS, ...SOURCE_DEFS };

/** Phase 4 trigger: above this many journal entries the snapshot work (4a) starts. */
export const JOURNAL_SLOW_ENTRIES = 80000;
/** "watch" from 80% of the trigger, so the owner sees it coming. */
export const JOURNAL_WATCH_ENTRIES = 64000;

/**
 * Journal size for the Checks footer: { entries, slowThreshold, level }.
 * countDocuments({organizationId}) is answered from the {organizationId, ...}
 * index (a COUNT_SCAN of index keys, no document fetch) and counts only this
 * organization; estimatedDocumentCount() is collection metadata of ALL
 * organizations and cannot take a filter. maxTimeMS keeps it cheap on Atlas
 * M0; if it fails the size is unknown (entries: null, level: "unknown") and
 * the Checks section still answers.
 */
export async function journalSize(organizationId, maxTimeMS = QUERY_MAX_TIME_MS) {
    try {
        const entries = await JournalEntry.countDocuments({ organizationId }).maxTimeMS(maxTimeMS);
        return { entries, slowThreshold: JOURNAL_SLOW_ENTRIES, level: entries >= JOURNAL_WATCH_ENTRIES ? "watch" : "ok" };
    } catch {
        return { entries: null, slowThreshold: JOURNAL_SLOW_ENTRIES, level: "unknown" };
    }
}

const paisa = (v) => Math.round((Number(v) || 0) * 100);

/** The balance sheet for All, built once and shared by `sheet` and `branchSum`. */
const sheetOf = (ctx) => ctx.once("sheet", async () => {
    const maxTimeMS = await ctx.query("sheet");
    const out = await balanceSheet({ organizationId: ctx.organizationId, branch: "all", asOf: todayLocal(), maxTimeMS });
    return out;
});

async function sheet(ctx) {
    const s = await sheetOf(ctx);
    const branchNames = await ctx.branches();
    const problems = [];
    if (!s.started || s.beforeStart) return buildCheck(SHEET_DEFS.sheet, { problems, books: 0, documents: 0 });

    const all = paisa(s.difference);
    if (all !== 0) problems.push(`Balance sheet (All): assets Rs ${s.assets.total}, liabilities + equity Rs ${s.liabilities.total + s.equity.total}, difference Rs ${s.difference}`);
    const rows = [];
    for (const p of s.partitions ?? []) {
        const books = paisa(p.totalAssets);
        const documents = paisa(p.totalLiabilities) + paisa(p.equity);
        const isHead = p.branch === "head";
        rows.push({ branchId: isHead ? null : p.branch, branchName: isHead ? null : (p.name ?? branchNames.get(p.branch) ?? null), books, documents });
        if (books !== documents || paisa(p.difference) !== 0) {
            problems.push(`Balance sheet of ${isHead ? "Head office" : (p.name ?? p.branch)}: assets Rs ${p.totalAssets}, liabilities + equity Rs ${documents / 100}, difference Rs ${p.difference}`);
        }
    }
    return buildCheck(SHEET_DEFS.sheet, {
        problems, books: paisa(s.assets.total), documents: paisa(s.liabilities.total) + paisa(s.equity.total), rows,
    });
}

/**
 * Σ of the branch partitions = All, for net assets (assets - liabilities),
 * equity and profit. NOT gross assets: the Head office / branch account lines
 * cancel only after adding the partitions (plan section 2.5).
 */
async function branchSum(ctx) {
    const s = await sheetOf(ctx);
    const problems = [];
    if (!s.started || s.beforeStart || !s.partitions) return buildCheck(SHEET_DEFS.branchSum, { problems, books: 0, documents: 0 });

    const parts = s.partitions;
    const sum = (f) => parts.reduce((t, p) => t + f(p), 0);
    const profitAll = s.equity.lines.filter((l) => l.key === "profitEarlier" || l.key === "profitThisFy").reduce((t, l) => t + paisa(l.amount), 0);
    const figures = [
        ["net assets", paisa(s.assets.total) - paisa(s.liabilities.total), sum((p) => paisa(p.totalAssets) - paisa(p.totalLiabilities))],
        ["equity", paisa(s.equity.total), sum((p) => paisa(p.equity))],
        ["profit", profitAll, sum((p) => paisa(p.profit))],
    ];
    const rows = [];
    for (const [name, all, branches] of figures) {
        rows.push({ branchId: null, branchName: name, books: branches, documents: all });
        if (all !== branches) problems.push(`The branches' ${name} add up to Rs ${branches / 100}, the whole shows Rs ${all / 100}`);
    }
    // One figure for the card: the net assets of all branches against the whole.
    return buildCheck(SHEET_DEFS.branchSum, { problems, books: figures[0][2], documents: figures[0][1], rows });
}

const RUNNERS = { ...CHECK_RUNNERS, sheet, branchSum, ...PERIOD_RUNNERS, ...SOURCE_RUNNERS };

const WINDOWED = Object.freeze({ period: true, sources: true });

/** A check that was not run (the window is empty): ok, no figures, with the reason. */
const skippedCheck = (def, reason) => ({
    ...buildCheck(def, {}),
    status: "skipped",
    reason,
});

/**
 * Runs one section. `beforeQuery(name)` is a hook for tests (throw
 * `timeoutError()` to simulate a query that ran out of time).
 */
export async function runChecksSection({
    organizationId, section, query = {}, toleranceRs = 1, beforeQuery = null, salesLimit = SALES_LIMIT,
    deadlineMs = SECTION_DEADLINE_MS, queryMs = QUERY_MAX_TIME_MS, now = Date.now,
} = {}) {
    if (Array.isArray(section) || !SECTIONS.includes(section ?? "books")) {
        throw badRequest(`section must be one of ${SECTIONS.join(", ")}`, "section");
    }
    const name = section ?? "books";

    // A bad period, date, startDate or endDate is a 400 (like the P&L), also before the ledger has started.
    if (WINDOWED[name]) nominalWindow({ query: query ?? {}, ledger: { startDate: "0000-01-01" } });

    const ledger = await ledgerOf(organizationId);
    const waiting = notReady(ledger);
    if (waiting) return waiting;

    const started = now();
    const ranAt = new Date(started).toISOString();
    const envelope = { started: true, section: name, ranAt, window: null };

    const ctx = makeContext({
        organizationId, ledger, toleranceRs, maxTimeMS: queryMs, deadline: started + deadlineMs, beforeQuery,
    });

    if (WINDOWED[name]) {
        const nominal = nominalWindow({ query: query ?? {}, ledger });
        const extra = { startDate: ledger.startDate };
        if (nominal.empty) {
            // The go-live day itself, or a period wholly before it: the books start the day after.
            const checks = SECTION_CHECKS[name].map((key) => skippedCheck(DEFS[key], "too_early"));
            return {
                ...envelope, ...extra, durationMs: now() - started, status: "skipped", reason: "too_early", ok: true,
                window: windowOut(nominal), checks,
            };
        }
        ctx.window = nominal;
        ctx.salesLimit = salesLimit;
        let used = nominal;
        try {
            used = await scopeOf(ctx);
        } catch (err) {
            // The size guard ran out of time: every check of the section is too_slow below (the same error comes back).
            if (!isTimeout(err)) throw err;
        }
        const checks = await runChecks(ctx, SECTION_CHECKS[name], RUNNERS, DEFS);
        return { ...envelope, ...extra, ...summary(checks), durationMs: now() - started, window: windowOut(used), checks };
    }

    const checks = await runChecks(ctx, SECTION_CHECKS[name], RUNNERS, DEFS);
    const journal = name === "books" ? { journal: await journalSize(organizationId, queryMs) } : {};
    return { ...envelope, durationMs: now() - started, ...summary(checks), ...journal, checks };
}

/** The section's `status` and `ok` from its checks. */
function summary(checks) {
    const failed = (c) => c.status === "fail";
    const status = checks.some((c) => failed(c) && c.severity === "error") ? "error"
        : checks.some((c) => (failed(c) && c.severity === "warn") || c.status === "too_slow") ? "warn"
            : "ok";
    // `ok` follows checkLedger(): no failing "error" check. A check that ran out
    // of time is not a failure but it is not a pass either, so it is not ok.
    const ok = checks.every((c) => c.severity !== "error" || c.status === "ok");
    return { status, ok };
}
