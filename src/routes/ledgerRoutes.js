import express from "express";
import { getStatus, getOpeningProposal, startLedger, getTrialBalance, getBalanceSheet, getProfitLoss, getChecks, getAccounts, getAccountLines, getEntry, createMove, reverseMove, listMoves, getMove, getJournalAccounts, createJournal, reverseJournal, listJournals, getJournal } from "../controller/ledgerController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";

const ledgerRouter = express.Router();

const owner = [authentication, authorization("admin"), branchScope];

// General ledger (Phase 2c). Owner only.
//
// GET  /ledger/status            data { started, startedAt, startDate, openingPending }
// GET  /ledger/opening-proposal  the opening balances the app derives (see services/ledger/openingService.js):
//   data { started, openingPending, asOf, lines: [{ account, accountName, branchId, branchName, side, amount, source }],
//          typedAccounts: [{ accountId, name, moneyKind, systemKey, isDrawer, isCashWithOwner, branchId, branchName, last4,
//                            amount (prefilled), prefilled, source }],
//          ownerCapital { amount, note, derivedAssets, supplierDues }, proposalHash,
//          preflight { canStart, blocks: [{ code: "LEDGER_PENDING_CLOSES", ... }], warnings: [{ code, message, ... }] } }
// POST /ledger/start             { confirm: true, amounts: [{ accountId, amount >= 0 }], proposalHash }  + Idempotency-Key (required)
//   201 data { started, replayed: false, startedAt, startDate, openingEntryId, capital, openingLots { created, value }, consistency };
//   200 with the same key again (replayed: true); 409 LEDGER_STARTED, LEDGER_PENDING_CLOSES, PROPOSAL_CHANGED (with data.proposal).
ledgerRouter.get("/ledger/status", ...owner, getStatus);
ledgerRouter.get("/ledger/opening-proposal", ...owner, getOpeningProposal);
ledgerRouter.post("/ledger/start", ...owner, startLedger);

// Reports (2e), read only, owner only. Errors: 400 VALIDATION_ERROR (bad date/branch/limit/cursor), 404, 503 REPORT_TOO_SLOW.
// GET /ledger/trial-balance?asOf&branch  -> see services/ledger/reports.js (trialBalance)
// GET /ledger/accounts                   -> the chart list
// GET /ledger/accounts/:id/lines         -> opening, rows with runningBalance, closing, nextCursor
// GET /ledger/entries/:id                -> one entry with its lines
ledgerRouter.get("/ledger/trial-balance", ...owner, getTrialBalance);
// GET /ledger/balance-sheet?asOf&branch  -> see services/ledger/balanceSheet.js (Assets, Liabilities, Equity, difference)
ledgerRouter.get("/ledger/balance-sheet", ...owner, getBalanceSheet);
// GET /ledger/profit-loss?period&date&startDate&endDate&branch&compare -> see services/ledger/profitLoss.js
ledgerRouter.get("/ledger/profit-loss", ...owner, getProfitLoss);
// GET /ledger/checks?section=books|drawer|period|sources -> see services/ledger/checks.js (never run on page load)
//   section=books also answers journal: { entries, slowThreshold: 80000, level: 'ok'|'watch'|'unknown' } (entries null when the count timed out)
ledgerRouter.get("/ledger/checks", ...owner, getChecks);
ledgerRouter.get("/ledger/accounts", ...owner, getAccounts);
ledgerRouter.get("/ledger/accounts/:id/lines", ...owner, getAccountLines);
ledgerRouter.get("/ledger/entries/:id", ...owner, getEntry);

// Owner money moves (Phase 5a): capital introduced, drawings, transfers between money accounts. Owner only.
// Amounts are RUPEES (whole paisa). `day` is the Karachi day YYYY-MM-DD. Date problems are keyed `day` in errors.
// POST /ledger/moves  { kind: capital|drawings|transfer, day, amount, fromAccountId?, toAccountId?, note? }  + Idempotency-Key (required)
//   capital: toAccountId only; drawings: fromAccountId only; transfer: both, different. Unknown keys are rejected.
//   201 data = move + replayed:false; 200 on a replay of the same key and body (replayed:true).
//   move = { _id, kind, day, date, amount, from, to, note, status, createdBy{id,name}, createdAt, reversedAt, reversedBy, reversalReason, entryId, reversalEntryId }
//   from/to = { accountId, name, moneyKind, isDrawer, branchId, branchName } | null
//   400 VALIDATION_ERROR (errors{field}), 400 BUSINESS_RULE (errors.fromAccountId|toAccountId),
//   409 LEDGER_NOT_STARTED | LEDGER_OPENING_PENDING | LEDGER_PAUSED | DAY_CLOSED (canOverride false) | IDEMPOTENCY_KEY_REUSED, 500 LEDGER_MOVE_FAILED
// POST /ledger/moves/:id/reverse  { reason }   200 data = the move (status reversed). 404, 409 MOVE_REVERSED | DAY_CLOSED | ledger gates | LEDGER_ENTRY_MISSING
// GET  /ledger/moves?from&to&kind&accountId&status&page&limit   data { items, page, limit, total, pages } (newest day first, limit max 100)
// GET  /ledger/moves/:id   data = the move (404 when not found)
ledgerRouter.post("/ledger/moves", ...owner, createMove);
ledgerRouter.get("/ledger/moves", ...owner, listMoves);
ledgerRouter.post("/ledger/moves/:id/reverse", ...owner, reverseMove);
ledgerRouter.get("/ledger/moves/:id", ...owner, getMove);

// Owner manual journal (Phase 6b): a balanced, multi-line entry with no source document. Owner only. Amounts are RUPEES.
// Allow-list (services/ledger/manualPolicy.js): non-drawer money accounts, owner capital / drawings / opening balance equity
// (Head office only), and 7 accounts created on first use (Fixed assets, Accrued expenses, Loans and other payables,
// Other income, Bank charges, Depreciation, Other adjustments). Everything else is a 400 BUSINESS_RULE on lines.<i>.accountId.
// GET  /ledger/journal/accounts   data [{ accountId, code, name, nameUr, systemKey|null, type, group, isMoney, moneyKind, branchId|null,
//                                         branchName|null, branchFixed, headOnly }]  (sorted by type, then code; [] when not started)
// POST /ledger/journal  { day, reason(3..200), reference?(<=60), lines:[{ accountId, branchId|null, debit?, credit? }] (2..20) } + Idempotency-Key (required)
//   201 new / 200 replay (replayed:true). data = { _id, day, date, reason, reference, totalAmount, status, lines:[{ accountId, code, name, nameUr,
//     systemKey, branchId, branchName, debit, credit }], createdBy{id,name}, createdAt, reversedAt, reversedBy, reversalReason, entryId,
//     reversalEntryId, warnings:[{ code: "PRIOR_FY" | "MONTH_CLOSED" }], replayed }
//   400 VALIDATION_ERROR (errors: day, reason, reference, lines, lines.<i>.accountId|debit|credit|branchId),
//   400 JOURNAL_UNBALANCED (errors.lines, details { debit, credit, difference }),
//   400 BUSINESS_RULE (errors["lines.<i>.accountId"|"lines.<i>.branchId"], details { reason: CONTROLLED|INACTIVE|NOT_FOUND|HEAD_ONLY, index }),
//   409 LEDGER_NOT_STARTED | LEDGER_OPENING_PENDING | LEDGER_PAUSED | IDEMPOTENCY_KEY_REUSED, 500 LEDGER_JOURNAL_FAILED. No DAY_CLOSED.
// POST /ledger/journal/:id/reverse  { reason(3..300) }  200 data = the journal (status reversed). 404, 409 JOURNAL_REVERSED | ledger gates | LEDGER_ENTRY_MISSING
// GET  /ledger/journal?from&to&status&accountId&page&limit   data { items, page, limit, total, pages } (newest day first, limit max 100)
// GET  /ledger/journal/:id   data = the journal (404 for unknown, malformed or another organization)
// /ledger/journal/accounts is registered BEFORE /ledger/journal/:id.
ledgerRouter.get("/ledger/journal/accounts", ...owner, getJournalAccounts);
ledgerRouter.post("/ledger/journal", ...owner, createJournal);
ledgerRouter.get("/ledger/journal", ...owner, listJournals);
ledgerRouter.post("/ledger/journal/:id/reverse", ...owner, reverseJournal);
ledgerRouter.get("/ledger/journal/:id", ...owner, getJournal);

export default ledgerRouter;
