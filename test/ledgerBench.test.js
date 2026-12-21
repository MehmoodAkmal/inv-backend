// Phase 4 step 4.0: ledger:bench script, journal size on the Checks books section, early slow warning.
process.env.LEDGER_STRICT = "1";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { startApp, stopApp, seedOrg } from "./helpers.js";
import { busyBusiness } from "./ledgerScenario.js";
import JournalEntry from "../src/Schemas/journalEntry.js";
import { runChecksSection, journalSize, JOURNAL_SLOW_ENTRIES } from "../src/services/ledger/checks.js";
import { SLOW_REPORT_MS } from "../src/services/ledger/reports.js";
import { runBench, verdict } from "../src/db/ledgerBench.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

test("the books section answers the journal size, additively", async () => {
    const { ctx } = await busyBusiness();
    const out = await runChecksSection({ organizationId: ctx.org._id, section: "books" });
    const n = await JournalEntry.countDocuments({ organizationId: ctx.org._id });
    assert.ok(n > 0);
    assert.deepEqual(out.journal, { entries: n, slowThreshold: 80000, level: "ok" });
    assert.equal(out.section, "books");
    assert.equal(out.checks.length, 9);
    const drawer = await runChecksSection({ organizationId: ctx.org._id, section: "drawer" });
    assert.equal("journal" in drawer, false);
});

test("not started: no journal field; level watch from 64000, unknown when the count fails", async () => {
    const ctx = await seedOrg();
    const out = await runChecksSection({ organizationId: ctx.org._id, section: "books" });
    assert.equal(out.started, false);
    assert.equal("journal" in out, false);
    assert.equal(JOURNAL_SLOW_ENTRIES, 80000);
    const orig = JournalEntry.countDocuments;
    try {
        JournalEntry.countDocuments = () => ({ maxTimeMS: async () => 64000 });
        assert.equal((await journalSize(ctx.org._id)).level, "watch");
        JournalEntry.countDocuments = () => ({ maxTimeMS: async () => { throw new Error("boom"); } });
        assert.deepEqual(await journalSize(ctx.org._id), { entries: null, slowThreshold: 80000, level: "unknown" });
    } finally { JournalEntry.countDocuments = orig; }
});

test("the slow warning is 2.5 s", () => assert.equal(SLOW_REPORT_MS, 2500));

test("runBench times the four reports, writes nothing, and gives a verdict", async () => {
    const { ctx } = await busyBusiness();
    const before = await JournalEntry.countDocuments({});
    const lines = [];
    const res = await runBench({ organizationId: ctx.org._id, log: (l) => lines.push(l) });
    assert.equal(await JournalEntry.countDocuments({}), before);
    assert.deepEqual(res.timings.map((t) => t.name), ["balance sheet", "profit and loss (year)", "trial balance", "checks: books"]);
    for (const t of res.timings) assert.equal(t.error, undefined, t.name);
    assert.equal(res.start4a, false);
    assert.ok(lines.some((l) => l.startsWith("Journal entries: ")));
    assert.ok(lines.some((l) => l.startsWith("Verdict: OK")));
});

test("verdict triggers: 3 s report, over 80000 entries, failed report", () => {
    const ok = [{ name: "a", ms: 3000 }];
    assert.equal(verdict({ entries: 80000, timings: ok }).start4a, false);
    assert.equal(verdict({ entries: 80001, timings: ok }).start4a, true);
    assert.equal(verdict({ entries: 1, timings: [{ name: "a", ms: 3001 }] }).start4a, true);
    assert.equal(verdict({ entries: 1, timings: [{ name: "a", ms: 5, error: "REPORT_TOO_SLOW" }] }).start4a, true);
});

test("script: remote refused without --allow-remote, no credentials printed, read only source, npm script", () => {
    const r = spawnSync(process.execPath, ["src/db/ledgerBench.js", "--org", "a".repeat(24)], {
        cwd: new URL("..", import.meta.url).pathname,
        env: { PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", MONGODB_URI: "mongodb+srv://someuser:secretpass@cluster0.example.mongodb.net/proddb" },
        encoding: "utf8",
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Not run: the target is not on this computer/);
    assert.ok(!(r.stdout + r.stderr).includes("secretpass"));
    const src = readFileSync(new URL("../src/db/ledgerBench.js", import.meta.url), "utf8");
    assert.ok(!/\.(insert\w*|update\w*|delete\w*|save|create|bulkWrite|findOneAndUpdate|replaceOne|drop\w*)\(/.test(src), "no write calls");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.scripts["ledger:bench"], "node src/db/ledgerBench.js");
});
