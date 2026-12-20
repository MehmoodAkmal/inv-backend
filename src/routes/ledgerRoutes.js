import express from "express";
import { getStatus, getOpeningProposal, startLedger, getTrialBalance, getBalanceSheet, getProfitLoss, getChecks, getAccounts, getAccountLines, getEntry } from "../controller/ledgerController.js";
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
ledgerRouter.get("/ledger/checks", ...owner, getChecks);
ledgerRouter.get("/ledger/accounts", ...owner, getAccounts);
ledgerRouter.get("/ledger/accounts/:id/lines", ...owner, getAccountLines);
ledgerRouter.get("/ledger/entries/:id", ...owner, getEntry);

export default ledgerRouter;
