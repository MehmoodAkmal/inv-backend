import express from "express";
import { getStatus, getOpeningProposal, startLedger } from "../controller/ledgerController.js";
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

export default ledgerRouter;
