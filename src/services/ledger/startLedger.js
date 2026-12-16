import Organization from "../../Schemas/organization.js";
import { localDateString } from "../../utils/period.js";
import { AppError, runInTransaction } from "../../utils/transaction.js";
import { ensureChart } from "./chart.js";
import { insertEntry } from "./postingService.js";

/**
 * INTERNAL helper, not an HTTP route: starts an organization's ledger so
 * tests can post. The real go-live (proposal, typed balances, checks)
 * comes in step 2c.
 *
 * One transaction: set Organization.ledger with a compare-and-set (a second
 * start throws 409 LEDGER_STARTED), ensureChart, insert a minimal opening
 * entry (default Dr inventory 1 / Cr opening_balance_equity 1, both Head
 * office; pass `openingLines` to change it).
 * `now` lets a test put startedAt in the past or future.
 */
export async function startLedger({ organizationId, userId = null, now = new Date(), openingLines = null }) {
    return runInTransaction(async (session) => {
        const ledger = { startedAt: now, startDate: localDateString(now), ...(userId ? { startedBy: userId } : {}) };
        const res = await Organization.updateOne(
            { _id: organizationId, "ledger.startedAt": { $exists: false } },
            { $set: { ledger } },
            { session },
        );
        if (res.matchedCount === 0) throw new AppError(409, "The ledger has already started", { code: "LEDGER_STARTED" });

        await ensureChart(organizationId, session);
        const entry = await insertEntry(session, organizationId, {
            date: now,
            sourceType: "opening",
            sourceId: organizationId,
            postingKey: "opening",
            memo: "Opening balances",
            createdBy: userId ?? undefined,
            lines: openingLines ?? [
                { account: "inventory", branchId: null, debit: 1, credit: 0 },
                { account: "opening_balance_equity", branchId: null, debit: 0, credit: 1 },
            ],
        }, { startedAt: now });
        await Organization.updateOne({ _id: organizationId }, { $set: { "ledger.openingEntryId": entry._id } }, { session });
        return { ...ledger, openingEntryId: entry._id };
    });
}
