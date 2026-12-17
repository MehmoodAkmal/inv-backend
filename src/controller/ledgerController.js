import { AppError, getIdempotencyKey, sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { startLedgerSchema } from "../validation/ledger.js";
import * as opening from "../services/ledger/openingService.js";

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
