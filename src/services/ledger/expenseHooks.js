import JournalEntry from "../../Schemas/journalEntry.js";
import { localDateString } from "../../utils/period.js";
import { round2 } from "../../utils/transaction.js";
import { moneyBranchOf } from "../moneyAccountService.js";
import { post, reverseBySource } from "./postingService.js";
import { expenseDraft } from "./rules.js";

/**
 * Ledger hooks of expenses (#14), called by expenseController inside the
 * expense's transaction, after the expense document is written.
 *
 * The posting key is exp:<id>:<n>, n a version counter: create posts n=1,
 * every edit that changes amount / day / category / account reverses the
 * live entry and posts n+1, a delete reverses. A record created before
 * go-live (createdAt < startedAt) never had an entry and posts nothing on
 * edit or delete; post() skips it through sourceCreatedAt.
 */

const draftFor = (session, expense, version, userId) => async () => expenseDraft({
    expense, version, userId,
    money: {
        moneyAccountId: expense.moneyAccountId ?? null,
        branchId: await moneyBranchOf({
            organizationId: expense.organizationId, branchId: expense.branchId,
            accountId: expense.moneyAccountId, session,
        }),
    },
});

export async function postExpenseCreate(session, expense, userId) {
    return post(session, expense.organizationId, draftFor(session, expense, 1, userId));
}

/** The figures an expense entry depends on. */
const figures = (e) => [round2(e.amount), localDateString(e.date), e.category, String(e.moneyAccountId ?? "")].join("|");

export async function postExpenseEdit(session, { before, after, userId }) {
    if (figures(before) === figures(after)) return { posted: false, reason: "unchanged" };
    const organizationId = after.organizationId;

    // The version of the next entry: one more than the highest posted so far.
    const rows = await JournalEntry.find({ organizationId, sourceId: after._id, sourceType: "expense", reversalOf: { $exists: false } })
        .select("postingKey").session(session).lean();
    const last = Math.max(0, ...rows.map((r) => Number(String(r.postingKey).split(":")[2]) || 0));

    // A pre-go-live expense has no entry, so the reversal finds nothing.
    await reverseBySource(session, organizationId, {
        sourceType: "expense", sourceId: after._id, userId, memo: "Expense edited",
    });
    return post(session, organizationId, draftFor(session, after, last + 1, userId));
}

export async function postExpenseDelete(session, { expense, userId }) {
    return reverseBySource(session, expense.organizationId, {
        sourceType: "expense", sourceId: expense._id, userId, memo: "Expense deleted",
    });
}
