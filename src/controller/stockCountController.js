import joi from "joi";
import StockCount from "../Schemas/stockCount.js";
import * as stockCountService from "../services/stockCountService.js";
import { isCounted } from "../services/countMovements.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { sendError, AppError } from "../utils/transaction.js";
import { validateInput } from "../utils/validation.js";
import { qtyOrZero } from "../utils/quantity.js";
import { objectId, fail, failValidation, assertId, resolveBranch, dateFilter, listQueryFields } from "../utils/controllerHelpers.js";

/** Counts saved before these line fields existed answer with the same keys. */
const lineDefaults = { countedAt: null, firstCountedAt: null, movedAfterCount: 0, countAgain: false };
const withLineDefaults = (count) => count && { ...count, lines: count.lines.map((l) => ({ ...lineDefaults, ...l })) };

/** Re-read a count with branch, category and people as names, like GET /stock-counts/:id. */
async function withNames(count) {
    if (!count?._id) return count;
    return withLineDefaults(await StockCount.findById(count._id)
        .populate("branchId", "name")
        .populate("categoryId", "name")
        .populate("createdBy", "firstName lastName")
        .populate("submittedBy", "firstName lastName")
        .populate("approvedBy", "firstName lastName")
        .populate("rejectedBy", "firstName lastName")
        .lean());
}


const createSchema = joi.object({
    branchId:   objectId().optional(),
    categoryId: objectId().optional().allow(null, ""),
    note:       joi.string().max(500).optional().allow("", null),
});

const linesArray = joi.array().items(joi.object({
    itemId:          objectId().required(),
    countedQuantity: qtyOrZero().allow(null).required(),
    // How long ago the number was first and last edited, always together.
    secondsSinceFirstEdit: joi.number().integer().min(0).optional(),
    secondsSinceLastEdit:  joi.number().integer().min(0)
        .when("secondsSinceFirstEdit", { is: joi.exist(), then: joi.number().max(joi.ref("secondsSinceFirstEdit")) })
        .messages({ "number.max": "secondsSinceLastEdit cannot be more than secondsSinceFirstEdit" }),
    recount: joi.boolean().optional(),
}).and("secondsSinceFirstEdit", "secondsSinceLastEdit").with("recount", "secondsSinceLastEdit")).min(1).unique("itemId").required();

const rejectSchema = joi.object({
    reason: joi.string().max(500).optional().allow("", null),
});

const listSchema = joi.object({
    ...listQueryFields,
    status: joi.string().valid("draft", "submitted", "approved", "rejected").optional(),
});

const ownBranch = (req) => (req.user.role === "admin" ? null : resolveBranch(req, null));

// POST /stock-counts
export const createStockCount = async (req, res) => {
    try {
        const { error, value } = validateInput(createSchema, req.body);
        if (error) return failValidation(res, error);

        const branchId = resolveBranch(req, value.branchId, "count stock of");
        const count = await stockCountService.createCount({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            branchId,
            categoryId: value.categoryId || null,
            note: value.note,
        });
        return res.status(201).json({ success: true, message: "Stock count started", data: await withNames(count) });
    } catch (err) {
        return sendError(res, err, "createStockCount");
    }
};

// PUT /stock-counts/:id/lines — body: { lines: [...] } or the array itself
export const saveStockCountLines = async (req, res) => {
    try {
        assertId(req.params.id, "Stock count");
        const raw = Array.isArray(req.body) ? req.body : req.body?.lines;
        const { error, value } = validateInput(linesArray, raw);
        // The array is validated on its own: keys come out as lines.N.countedQuantity.
        if (error) return failValidation(res, error, "lines");

        const count = await stockCountService.saveLines({
            organizationId: req.user.organizationId,
            countId: req.params.id,
            lines: value,
            allowedBranchId: ownBranch(req),
        });
        return res.status(200).json({ success: true, message: "Counts saved", data: await withNames(count) });
    } catch (err) {
        return sendError(res, err, "saveStockCountLines");
    }
};

// POST /stock-counts/:id/submit
export const submitStockCount = async (req, res) => {
    try {
        assertId(req.params.id, "Stock count");
        const count = await stockCountService.submitCount({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            countId: req.params.id,
            allowedBranchId: ownBranch(req),
        });
        return res.status(200).json({ success: true, message: "Stock count submitted for approval", data: await withNames(count) });
    } catch (err) {
        return sendError(res, err, "submitStockCount");
    }
};

// POST /stock-counts/:id/approve — owner only
export const approveStockCount = async (req, res) => {
    try {
        assertId(req.params.id, "Stock count");
        const { count, changedSinceSubmit } = await stockCountService.approveCount({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            countId: req.params.id,
        });
        return res.status(200).json({ success: true, message: "Stock count approved; stock corrected",
            data: { ...(await withNames(count)), changedSinceSubmit } });
    } catch (err) {
        return sendError(res, err, "approveStockCount");
    }
};

// POST /stock-counts/:id/reject — owner only
export const rejectStockCount = async (req, res) => {
    try {
        assertId(req.params.id, "Stock count");
        const { error, value } = validateInput(rejectSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const count = await stockCountService.rejectCount({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            countId: req.params.id,
            reason: value.reason,
        });
        return res.status(200).json({ success: true, message: "Stock count rejected", data: await withNames(count) });
    } catch (err) {
        return sendError(res, err, "rejectStockCount");
    }
};

// GET /stock-counts — filters: status, branchId, startDate, endDate, page, limit (lines omitted)
export const getStockCounts = async (req, res) => {
    try {
        const { error, value } = listSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const filter = { organizationId: req.user.organizationId };
        const branchId = req.user.role === "admin"
            ? value.branchId
            : resolveBranch(req, value.branchId, "view stock counts of");
        if (branchId) filter.branchId = branchId;
        if (value.status) filter.status = value.status;
        const created = dateFilter(value.startDate, value.endDate);
        if (created) filter.createdAt = created;

        const { page, limit, skip } = getPaginationParams(req.query, { paginateByDefault: true });
        const [docs, total] = await Promise.all([
            StockCount.find(filter)
                .populate("branchId", "name")
                .populate("categoryId", "name")
                .populate("createdBy", "firstName lastName")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            StockCount.countDocuments(filter),
        ]);

        const data = docs.map(({ lines = [], ...rest }) => ({
            ...rest,
            lineCount: lines.length,
            countedCount: lines.filter(isCounted).length,
            differenceCount: lines.filter((l) => l.difference !== null && l.difference !== undefined && l.difference !== 0).length,
        }));

        return res.status(200).json({
            success: true,
            message: "Stock counts fetched successfully",
            data,
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getStockCounts");
    }
};

// GET /stock-counts/:id
export const getStockCountById = async (req, res) => {
    try {
        assertId(req.params.id, "Stock count");
        const filter = { _id: req.params.id, organizationId: req.user.organizationId };
        if (req.user.role !== "admin") filter.branchId = resolveBranch(req, null);
        const count = await StockCount.findOne(filter)
            .populate("branchId", "name")
            .populate("categoryId", "name")
            .populate("createdBy", "firstName lastName")
            .populate("submittedBy", "firstName lastName")
            .populate("approvedBy", "firstName lastName")
            .populate("rejectedBy", "firstName lastName")
            .lean();
        if (!count) throw new AppError(404, "Stock count not found");
        return res.status(200).json({ success: true, message: "Stock count fetched successfully", data: withLineDefaults(count) });
    } catch (err) {
        return sendError(res, err, "getStockCountById");
    }
};
