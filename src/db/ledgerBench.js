/**
 * npm run ledger:bench -- --org <organizationId> [--allow-remote]
 *
 * READ ONLY. Times, for one organization, the balance sheet, the profit and
 * loss (this financial year), the trial balance and the Checks "books"
 * section with the real service functions, and compares them with the
 * triggers of plans/general-ledger-phase4.md (a report over 3 s, a journal
 * over 80,000 entries). Writes nothing. Prints host and database name only.
 * A non-local database needs --allow-remote.
 */
import { pathToFileURL } from "node:url";
import { startScript } from "./ledgerScriptSupport.js";

export const REPORT_TRIGGER_MS = 3000;
export const ENTRY_TRIGGER = 80000;

export function verdict({ entries, timings }) {
    const reasons = [];
    if (entries > ENTRY_TRIGGER) reasons.push(`journal has ${entries} entries (over ${ENTRY_TRIGGER})`);
    for (const t of timings) {
        if (t.error) reasons.push(`${t.name} failed: ${t.error}`);
        else if (t.ms > REPORT_TRIGGER_MS) reasons.push(`${t.name} took ${t.ms} ms (over ${REPORT_TRIGGER_MS})`);
    }
    return { start4a: reasons.length > 0, reasons };
}

async function timed(name, fn) {
    const t0 = Date.now();
    try {
        await fn();
        return { name, ms: Date.now() - t0 };
    } catch (err) {
        return { name, ms: Date.now() - t0, error: err.code || err.message };
    }
}

export async function runBench({ organizationId, log = console.log }) {
    const [{ default: JournalEntry }, { todayLocal }, { balanceSheet }, { profitLoss }, { trialBalance }, { runChecksSection }] = await Promise.all([
        import("../Schemas/journalEntry.js"),
        import("../utils/period.js"),
        import("../services/ledger/balanceSheet.js"),
        import("../services/ledger/profitLoss.js"),
        import("../services/ledger/reports.js"),
        import("../services/ledger/checks.js"),
    ]);
    const entries = await JournalEntry.countDocuments({ organizationId }).maxTimeMS(15000);
    log(`Journal entries: ${entries}`);
    const asOf = todayLocal();
    const timings = [];
    timings.push(await timed("balance sheet", () => balanceSheet({ organizationId, asOf, branch: "all" })));
    timings.push(await timed("profit and loss (year)", () => profitLoss({ organizationId, query: { period: "year" } })));
    timings.push(await timed("trial balance", () => trialBalance({ organizationId, asOf, branch: "all" })));
    timings.push(await timed("checks: books", () => runChecksSection({ organizationId, section: "books" })));
    for (const t of timings) log(`  ${t.name.padEnd(24)} ${String(t.ms).padStart(7)} ms${t.error ? `  FAILED (${t.error})` : ""}`);
    const v = verdict({ entries, timings });
    log(v.start4a ? "Verdict: TRIGGER REACHED, start step 4a." : `Verdict: OK, no trigger (reports under ${REPORT_TRIGGER_MS} ms, journal under ${ENTRY_TRIGGER} entries). Wait.`);
    for (const r of v.reasons) log(`  - ${r}`);
    return { entries, timings, ...v };
}

async function main() {
    const { organizationId, disconnect } = await startScript({ label: " (read only)" });
    try {
        await runBench({ organizationId });
    } finally {
        await disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("ledger:bench failed:", err.message);
        process.exit(1);
    });
}
