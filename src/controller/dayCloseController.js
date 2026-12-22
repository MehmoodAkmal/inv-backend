import joi from "joi";
import { AppError, sendError } from "../utils/transaction.js";
import { objectId, resolveBranch, failValidation, assertId } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { todayLocal } from "../utils/period.js";
import * as dayClose from "../services/dayCloseService.js";
import { redactMoneyOut } from "../utils/dayCloseRedaction.js";

const dateString = () => joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/)
    .messages({ "string.pattern.base": "{#label} must be a date in YYYY-MM-DD format" });

const expectedSchema = joi.object({
    branchId: objectId().optional(),
    date:     dateString().optional(),
});

const noteCount = () => joi.number().integer().min(0).max(99999);

const closeSchema = joi.object({
    branchId:    objectId().optional(),
    date:        dateString().optional(),
    countedCash: joi.number().min(0).required(),
    note:        joi.string().max(500).optional().allow("", null),
    // Optional at the server so an old cached app (no opening / left) still closes.
    openingCash:  joi.number().min(0).optional(),
    leftInDrawer: joi.number().min(0).optional(),
    // General ledger 2c: where the handed-over cash went. Owner only; null / absent = Cash with owner.
    handedToAccountId: objectId().optional().allow(null, ""),
    denominations: joi.object({
        counts: joi.object({
            5000: noteCount(), 1000: noteCount(), 500: noteCount(), 100: noteCount(),
            50: noteCount(), 20: noteCount(), 10: noteCount(),
        }).optional(),
        coins: joi.number().min(0).optional(),
    }).optional(),
});

const listSchema = joi.object({
    branchId: objectId().optional(),
    month:    joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/).optional()
        .messages({ "string.pattern.base": "month must be in YYYY-MM format" }),
});

const approveSchema = joi.object({
    note: joi.string().trim().max(500).optional().allow("", null),
});

const rejectSchema = joi.object({
    reason: joi.string().trim().max(500).required()
        .messages({ "string.empty": "Please write why the day is sent back", "any.required": "Please write why the day is sent back" }),
});

// GET /day-close/expected?branchId&date
export const getExpectedCash = async (req, res) => {
    try {
        const { error, value } = expectedSchema.validate(req.query);
        if (error) throw new AppError(400, error.message);
        const organizationId = req.user.organizationId;
        const branchId = resolveBranch(req, value.branchId, "see the cash of");
        await dayClose.requireBranch(organizationId, branchId);
        const date = dayClose.resolveDay(value.date);
        const data = await dayClose.expectedCash({ organizationId, branchId, date });
        return res.status(200).json({ success: true, message: "Expected cash calculated", data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "getExpectedCash");
    }
};

// POST /day-close { branchId, date, countedCash, note, openingCash?, leftInDrawer?, handedToAccountId?, denominations? }
export const postDayClose = async (req, res) => {
    try {
        const { error, value } = validateInput(closeSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const branchId = resolveBranch(req, value.branchId, "close the day of");
        const date = dayClose.resolveDay(value.date);
        const data = await dayClose.closeDay({
            organizationId: req.user.organizationId,
            branchId, date,
            countedCash: value.countedCash,
            note: value.note,
            openingCash: value.openingCash,
            leftInDrawer: value.leftInDrawer,
            handedToAccountId: value.handedToAccountId || null,
            denominations: value.denominations,
            userId: req.user.id,
            role: req.user.role,
        });
        return res.status(201).json({ success: true, message: `Day ${date} closed`, data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "postDayClose");
    }
};

// GET /day-close?branchId&month=YYYY-MM
export const getDayCloses = async (req, res) => {
    try {
        const { error, value } = listSchema.validate(req.query);
        if (error) throw new AppError(400, error.message);
        const organizationId = req.user.organizationId;
        let branchId = null;
        if (req.user.role === "admin") {
            if (value.branchId) {
                await dayClose.requireBranch(organizationId, value.branchId);
                branchId = value.branchId;
            }
        } else {
            branchId = resolveBranch(req, value.branchId, "see the day closes of");
        }
        const month = value.month || todayLocal().slice(0, 7);
        const data = await dayClose.listMonth({ organizationId, branchId, month });
        return res.status(200).json({ success: true, message: "Day closes fetched", data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "getDayCloses");
    }
};

// GET /day-close/pending — owner: closes waiting for approval, all branches
export const getPendingCloses = async (req, res) => {
    try {
        const data = await dayClose.listPending({ organizationId: req.user.organizationId });
        return res.status(200).json({ success: true, message: "Pending day closes fetched", data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "getPendingCloses");
    }
};

// POST /day-close/:id/approve { note? } — owner
export const approveDayClose = async (req, res) => {
    try {
        const { error, value } = validateInput(approveSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        assertId(req.params.id, "Day close");
        const data = await dayClose.approveClose({
            organizationId: req.user.organizationId, closeId: req.params.id, userId: req.user.id, note: value.note,
        });
        return res.status(200).json({ success: true, message: `Day ${data.date} approved`, data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "approveDayClose");
    }
};

// POST /day-close/:id/reject { reason } — owner
export const rejectDayClose = async (req, res) => {
    try {
        const { error, value } = validateInput(rejectSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        assertId(req.params.id, "Day close");
        const data = await dayClose.rejectClose({
            organizationId: req.user.organizationId, closeId: req.params.id, userId: req.user.id, reason: value.reason,
        });
        return res.status(200).json({ success: true, message: `Day ${data.date} sent back`, data: redactMoneyOut(data, req) });
    } catch (err) {
        return sendError(res, err, "rejectDayClose");
    }
};
