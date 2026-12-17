import joi from "joi";
import { MONEY_KINDS } from "../Schemas/account.js";
import * as moneyAccounts from "../services/moneyAccountService.js";
import { sendError } from "../utils/transaction.js";
import { objectId, resolveBranch, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";

const LAST4_MESSAGE = "Last 4 digits must be exactly 4 digits";
const last4 = () => joi.string().trim().pattern(/^\d{4}$/).allow("", null)
    .messages({ "string.pattern.base": LAST4_MESSAGE });
const name = () => joi.string().trim().min(2).max(80);

const pickerQuerySchema = joi.object({
    branchId: objectId().optional(),
    // counter: leaves out "Cash with owner"; handover: where closing cash can go. Absent: all.
    purpose:  joi.string().valid("counter", "handover").optional(),
});

const createSchema = joi.object({
    name:      name().required(),
    moneyKind: joi.string().valid(...MONEY_KINDS).required(),
    // null / absent = Head office (usable by every branch).
    branchId:  objectId().allow(null).optional(),
    // Only bank, wallet or other accounts; never the full account number.
    last4:     last4().optional().when("moneyKind", {
        is: "cash",
        then: joi.valid("", null).messages({ "any.only": "Last 4 digits are only for bank, wallet or other accounts" }),
    }),
});

const updateSchema = joi.object({
    name:     name(),
    last4:    last4(),
    isActive: joi.boolean(),
    branchId: objectId().allow(null),
}).min(1);

// GET /money-accounts?branchId= — payment picker (staff with sales.create).
// Owner: branchId required. Manager / cashier: their own branch (another → 403).
export const getPickerAccounts = async (req, res) => {
    try {
        const { error, value } = validateInput(pickerQuerySchema, req.query ?? {});
        if (error) return failValidation(res, error);
        const branchId = resolveBranch(req, value.branchId, "see the money accounts of");
        const data = await moneyAccounts.listForBranch({
            organizationId: req.user.organizationId, branchId, purpose: value.purpose ?? null,
        });
        return res.status(200).json({ success: true, message: "Money accounts fetched", data });
    } catch (err) {
        return sendError(res, err, "getPickerAccounts");
    }
};

// GET /money-accounts/all — owner: every money account, branch and Head office.
export const getAllAccounts = async (req, res) => {
    try {
        const data = await moneyAccounts.listAll({ organizationId: req.user.organizationId });
        return res.status(200).json({ success: true, message: "Money accounts fetched", data });
    } catch (err) {
        return sendError(res, err, "getAllAccounts");
    }
};

// POST /money-accounts — owner
export const createAccount = async (req, res) => {
    try {
        const { error, value } = validateInput(createSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const data = await moneyAccounts.createAccount({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            ...value,
        });
        return res.status(201).json({ success: true, message: "Money account added", data });
    } catch (err) {
        return sendError(res, err, "createMoneyAccount");
    }
};

// PUT /money-accounts/:id — owner: { name?, last4?, isActive?, branchId? }
export const updateAccount = async (req, res) => {
    try {
        const { error, value } = validateInput(updateSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const data = await moneyAccounts.updateAccount({
            organizationId: req.user.organizationId, id: req.params.id, changes: value,
        });
        return res.status(200).json({ success: true, message: "Money account updated", data });
    } catch (err) {
        return sendError(res, err, "updateMoneyAccount");
    }
};

// DELETE /money-accounts/:id — owner: turn off (soft)
export const deactivateAccount = async (req, res) => {
    try {
        const data = await moneyAccounts.deactivateAccount({
            organizationId: req.user.organizationId, id: req.params.id,
        });
        return res.status(200).json({ success: true, message: "Money account turned off", data });
    } catch (err) {
        return sendError(res, err, "deactivateMoneyAccount");
    }
};
