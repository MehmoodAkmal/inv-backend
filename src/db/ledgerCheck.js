/**
 * npm run ledger:check -- --org <organizationId> [--allow-remote]
 *
 * Reads only. Compares the books with the business documents (every entry
 * balanced in total and per branch, Head office account 0, customer dues,
 * supplier dues, stock against the stock lots, stock in transit, the cash
 * drawer at the last close). Same library the Checks page will use
 * (services/ledger/consistency.js). Exit code 1 when a check of severity
 * "error" fails, so it can be used in a QA script.
 *
 * A non-local database needs --allow-remote.
 */
import { pathToFileURL } from "node:url";
import { startScript } from "./ledgerScriptSupport.js";

export function printCheck(out, log = console.log) {
    if (!out.started) { log("The ledger of this organization has not started. Nothing to check."); return; }
    log(`Ledger started: ${new Date(out.startedAt).toISOString()}`);
    for (const c of out.checks) {
        const tag = c.ok ? "OK  " : (c.severity === "error" ? "FAIL" : "WARN");
        log(`  ${tag} ${c.label}`);
        for (const p of c.problems) log(`        - ${p}`);
    }
    log(out.ok ? "Result: the books agree with the business." : "Result: PROBLEMS FOUND (see FAIL above).");
}

async function main() {
    const { organizationId, disconnect } = await startScript({});
    try {
        const { checkLedger } = await import("../services/ledger/consistency.js");
        const out = await checkLedger({ organizationId });
        printCheck(out);
        if (!out.ok) process.exitCode = 1;
    } finally {
        await disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("ledger:check failed:", err.message);
        process.exit(1);
    });
}
