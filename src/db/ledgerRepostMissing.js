/**
 * npm run ledger:repost-missing -- --org <organizationId> [--from YYYY-MM-DD] [--dry-run] [--allow-remote]
 *
 * Posts the business events from go-live on that have no journal entry (the
 * kill switch LEDGER_POSTING=off was on, or a rule bug skipped them). Same
 * rules.js as the live hooks, from the saved documents; batches of 200 with
 * insertMany(ordered:false), duplicate keys ignored; day closes through the
 * same sweep the live code uses. --dry-run lists what would be posted and
 * writes nothing. "Drift" (an event that has entries that differ from its
 * document now) is only reported, never changed.
 *
 * Order on production: backup -> --dry-run -> real run -> --dry-run again
 * (it must say 0 missing) -> npm run ledger:check.
 * A non-local database needs --allow-remote.
 */
import { pathToFileURL } from "node:url";
import { readArg, startScript } from "./ledgerScriptSupport.js";

const LIST_LIMIT = 50;

export function printReport(out, log = console.log) {
    log(`Ledger started: ${new Date(out.startedAt).toISOString()}. Looking at records made since ${new Date(out.since).toISOString()}.`);
    log(`Scanned: ${Object.entries(out.scanned).map(([k, v]) => `${k} ${v}`).join(", ") || "nothing"}`);
    log(`${out.dryRun ? "Would post" : "Posted"} missing entries: ${out.dryRun ? out.missing.length : out.posted} of ${out.missing.length} missing`);
    for (const [type, n] of Object.entries(out.missingByType)) log(`    ${type}: ${n}`);
    for (const m of out.missing.slice(0, LIST_LIMIT)) log(`    ${m.postingKey}  ${new Date(m.date).toISOString()}  ${m.memo ?? ""}`);
    if (out.missing.length > LIST_LIMIT) log(`    ... and ${out.missing.length - LIST_LIMIT} more`);
    log(`Day closes ${out.dryRun ? "that would post" : "posted"}: ${out.dayCloses.missing.length}`);
    for (const id of out.dayCloses.missing) log(`    dclose:${id}`);
    log(`Drift (the entries differ from the document now; report only, nothing was changed): ${out.drift.length}`);
    for (const d of out.drift.slice(0, LIST_LIMIT)) {
        log(`    ${d.postingKey}`);
        log(`        books:    ${d.books.join(" | ")}`);
        log(`        document: ${d.document.join(" | ")}`);
    }
    log(`Could not build (rule errors; fix the bug and run again): ${out.ruleErrors.length}`);
    for (const e of out.ruleErrors.slice(0, LIST_LIMIT)) log(`    ${e.type} ${e.sourceId}: ${e.message}`);
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const from = readArg(process.argv, "--from");
    if (process.argv.includes("--from") && !/^\d{4}-\d{2}-\d{2}$/.test(from ?? "")) {
        console.error("--from needs a date as YYYY-MM-DD. Nothing was changed.");
        process.exit(1);
    }
    const { organizationId, disconnect } = await startScript({ label: dryRun ? "  (dry run, nothing is written)" : "" });
    try {
        const { repostMissing } = await import("../services/ledger/repost.js");
        const out = await repostMissing({ organizationId, from: from ?? null, dryRun });
        printReport(out);
    } finally {
        await disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("ledger:repost-missing failed:", err.message);
        process.exit(1);
    });
}
