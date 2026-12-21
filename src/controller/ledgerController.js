import { AppError, getIdempotencyKey, sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { startLedgerSchema } from "../validation/ledger.js";
import { createMoveSchema, listMovesSchema, reverseMoveSchema } from "../validation/moneyMove.js";
import { createJournalSchema, listJournalsSchema, reverseJournalSchema } from "../validation/manualJournal.js";
import * as journals from "../services/ledger/manualJournalService.js";
import * as moves from "../services/ledger/moneyMoveService.js";
import * as opening from "../services/ledger/openingService.js";
import { balanceSheet } from "../services/ledger/balanceSheet.js";
import { profitLoss } from "../services/ledger/profitLoss.js";
import { runChecksSection } from "../services/ledger/checks.js";
import * as reports from "../services/ledger/reports.js";

// GET /ledger/status — owner: { started, startedAt, startDate, openingPending }
export const getStatus = async (req, res) => {
    try {
        const data = await opening.getStatus(req.user.organizationId);
        return res.status(200).json({ success: true, message: "Ledger status fetched", data });
    } catch (err) {
        return sendError(res, err, "getLedgerStatus");
    }
};

// GET /ledger/opening-proposal — owner
export const getOpeningProposal = async (req, res) => {
    try {
        const data = await opening.buildProposal(req.user.organizationId);
        return res.status(200).json({ success: true, message: "Opening proposal calculated", data });
    } catch (err) {
        return sendError(res, err, "getOpeningProposal");
    }
};

// POST /ledger/start { confirm: true, amounts: [{ accountId, amount }], proposalHash } + Idempotency-Key — owner
export const startLedger = async (req, res) => {
    try {
        const { error, value } = validateInput(startLedgerSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const idempotencyKey = getIdempotencyKey(req);
        if (!idempotencyKey) {
            throw new AppError(400, "An Idempotency-Key header is required to start the ledger",
                { code: "VALIDATION_ERROR", field: "idempotencyKey" });
        }
        const { replayed, ...data } = await opening.startForOwner({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            amounts: value.amounts,
            proposalHash: value.proposalHash,
            idempotencyKey,
        });
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "The ledger was already started with this request" : "The ledger has started",
            data: { ...data, started: true, replayed },
        });
    } catch (err) {
        return sendError(res, err, "startLedger");
    }
};

// ── Reports (2e): read only, owner only ────────────────────────────────────
const report = (label, run) => async (req, res) => {
    try {
        const data = await run(req);
        return res.status(200).json({ success: true, message: `${label} fetched`, data });
    } catch (err) {
        return sendError(res, err, label);
    }
};

// GET /ledger/trial-balance?asOf=YYYY-MM-DD&branch=all|head|<branchId>
export const getTrialBalance = report("Trial balance", (req) => reports.trialBalance({
    organizationId: req.user.organizationId, asOf: req.query.asOf, branch: req.query.branch,
}));

// GET /ledger/balance-sheet?asOf=YYYY-MM-DD&branch=all|head|<branchId>
export const getBalanceSheet = report("Balance sheet", (req) => balanceSheet({
    organizationId: req.user.organizationId, asOf: req.query.asOf, branch: req.query.branch,
}));

// GET /ledger/profit-loss?period=&date=&startDate=&endDate=&branch=all|head|<branchId>&compare=previous|lastYear|none
export const getProfitLoss = report("Profit and loss", (req) => profitLoss({
    organizationId: req.user.organizationId, query: req.query,
}));

// GET /ledger/checks?section=books|drawer|period|sources[&period=&date=&startDate=&endDate=]
export const getChecks = report("Ledger checks", (req) => runChecksSection({
    organizationId: req.user.organizationId, section: req.query.section, query: req.query,
}));

// GET /ledger/accounts
export const getAccounts = report("Ledger accounts", (req) => reports.listAccounts({ organizationId: req.user.organizationId }));

// GET /ledger/accounts/:id/lines?from&to&branch&limit&after
export const getAccountLines = report("Account ledger", (req) => reports.accountLines({
    organizationId: req.user.organizationId, accountId: req.params.id,
    from: req.query.from, to: req.query.to, branch: req.query.branch, limit: req.query.limit, after: req.query.after,
}));

// GET /ledger/entries/:id
export const getEntry = report("Journal entry", (req) => reports.entryDetail({
    organizationId: req.user.organizationId, entryId: req.params.id,
}));

// ── Owner money moves (Phase 5a) ───────────────────────────────────────────

// POST /ledger/moves { kind, day, amount, fromAccountId?, toAccountId?, note? } + Idempotency-Key (required) — owner
export const createMove = async (req, res) => {
    try {
        const { error, value } = validateInput(createMoveSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const idempotencyKey = getIdempotencyKey(req);
        if (!idempotencyKey) {
            throw new AppError(400, "An Idempotency-Key header is required to record a money move",
                { code: "VALIDATION_ERROR", field: "idempotencyKey" });
        }
        const { move, replayed } = await moves.createMove({
            organizationId: req.user.organizationId, userId: req.user.id, input: value, idempotencyKey,
        });
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "This money move was already recorded" : "Money move recorded",
            data: { ...move, replayed },
        });
    } catch (err) {
        return sendError(res, err, "createMove");
    }
};

// POST /ledger/moves/:id/reverse { reason } — owner
export const reverseMove = async (req, res) => {
    try {
        const { error, value } = validateInput(reverseMoveSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const data = await moves.reverseMove({
            organizationId: req.user.organizationId, userId: req.user.id, id: req.params.id, reason: value.reason,
        });
        return res.status(200).json({ success: true, message: "Money move reversed", data });
    } catch (err) {
        return sendError(res, err, "reverseMove");
    }
};

// GET /ledger/moves?from&to&kind&accountId&status&page&limit — owner
export const listMoves = async (req, res) => {
    try {
        const { error, value } = validateInput(listMovesSchema, req.query ?? {});
        if (error) return failValidation(res, error);
        const data = await moves.listMoves({ organizationId: req.user.organizationId, ...value });
        return res.status(200).json({ success: true, message: "Money moves fetched", data });
    } catch (err) {
        return sendError(res, err, "listMoves");
    }
};

// GET /ledger/moves/:id — owner
export const getMove = async (req, res) => {
    try {
        const data = await moves.getMove({ organizationId: req.user.organizationId, id: req.params.id });
        return res.status(200).json({ success: true, message: "Money move fetched", data });
    } catch (err) {
        return sendError(res, err, "getMove");
    }
};

// ── Owner manual journal (Phase 6b) ────────────────────────────────────────

// GET /ledger/journal/accounts — owner: the accounts a line may use (creates the 7 manual-journal accounts on first use)
export const getJournalAccounts = report("Journal accounts", (req) => journals.listPostableAccounts({ organizationId: req.user.organizationId }));

// POST /ledger/journal { day, reason, reference?, lines: [{ accountId, branchId?, debit?, credit? }] } + Idempotency-Key (required) — owner
export const createJournal = async (req, res) => {
    try {
        const { error, value } = validateInput(createJournalSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const idempotencyKey = getIdempotencyKey(req);
        if (!idempotencyKey) {
            throw new AppError(400, "An Idempotency-Key header is required to record a manual entry",
                { code: "VALIDATION_ERROR", field: "idempotencyKey" });
        }
        const { journal, replayed } = await journals.createJournal({
            organizationId: req.user.organizationId, userId: req.user.id, input: value, idempotencyKey,
        });
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "This manual entry was already recorded" : "Manual entry recorded",
            data: { ...journal, replayed },
        });
    } catch (err) {
        return sendError(res, err, "createJournal");
    }
};

// POST /ledger/journal/:id/reverse { reason } — owner
export const reverseJournal = async (req, res) => {
    try {
        const { error, value } = validateInput(reverseJournalSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const data = await journals.reverseJournal({
            organizationId: req.user.organizationId, userId: req.user.id, id: req.params.id, reason: value.reason,
        });
        return res.status(200).json({ success: true, message: "Manual entry reversed", data });
    } catch (err) {
        return sendError(res, err, "reverseJournal");
    }
};

// GET /ledger/journal?from&to&status&accountId&page&limit — owner
export const listJournals = async (req, res) => {
    try {
        const { error, value } = validateInput(listJournalsSchema, req.query ?? {});
        if (error) return failValidation(res, error);
        const data = await journals.listJournals({ organizationId: req.user.organizationId, ...value });
        return res.status(200).json({ success: true, message: "Manual entries fetched", data });
    } catch (err) {
        return sendError(res, err, "listJournals");
    }
};

// GET /ledger/journal/:id — owner
export const getJournal = async (req, res) => {
    try {
        const data = await journals.getJournal({ organizationId: req.user.organizationId, id: req.params.id });
        return res.status(200).json({ success: true, message: "Manual entry fetched", data });
    } catch (err) {
        return sendError(res, err, "getJournal");
    }
};
