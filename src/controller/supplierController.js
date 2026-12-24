import joi from "joi";
import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import { AppError, getIdempotencyKey, sendError, round2 } from "../utils/transaction.js";
import { objectId, assertId, resolveBranch, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { phone, phoneOnUpdate } from "../utils/phone.js";
import { maySee, viewerOf } from "../utils/requestKey.js";
import * as supplierService from "../services/supplierService.js";

const createSchema = joi.object({
    name:           joi.string().trim().min(1).max(120).required(),
    phone:          phone({ max: 30 }),
    address:        joi.string().trim().max(300).optional().allow("", null),
    openingBalance: joi.number().min(0).default(0),
    // Retry after a "same name" warning (a different supplier with the same name).
    confirmDuplicate: joi.boolean().optional(),
});

// Balances are never edited directly (only purchases and payments move them).
const updateSchema = joi.object({
    name:    joi.string().trim().min(1).max(120),
    phone:   phoneOnUpdate({ max: 30 }),
    address: joi.string().trim().max(300).allow("", null),
    confirmDuplicate: joi.boolean(),
}).min(1);

const reactivateSchema = joi.object({
    confirmDuplicate: joi.boolean().optional(),
});

const paymentSchema = joi.object({
    amount:       joi.number().min(0.01).required(),
    branchId:     objectId().optional(),
    note:         joi.string().max(500).optional().allow("", null),
    allowAdvance: joi.boolean().default(false),
    // Money account the supplier was paid from (null/absent = the branch's drawer).
    moneyAccountId: objectId().optional().allow(null, ""),
});

const listSchema = joi.object({
    search:          joi.string().trim().max(100).optional().allow(""),
    includeInactive: joi.string().valid("true", "false").optional(),
    page:            joi.any().optional(),
    limit:           joi.any().optional(),
    paginate:        joi.any().optional(),
    all:             joi.any().optional(),
});

const shape = (s) => ({
    ...s,
    currentBalance: round2(s.currentBalance),
});

async function findSupplier(organizationId, id) {
    assertId(id, "Supplier");
    const supplier = await Supplier.findOne({ _id: id, organizationId }).lean();
    if (!supplier) throw new AppError(404, "Supplier not found");
    return supplier;
}

// POST /suppliers
export const createSupplier = async (req, res) => {
    try {
        const { error, value } = validateInput(createSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const supplier = await supplierService.createSupplier({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            ...value,
        });
        return res.status(201).json({ success: true, message: "Supplier created", data: supplier });
    } catch (err) {
        return sendError(res, err, "createSupplier");
    }
};

// GET /suppliers
export const getSuppliers = async (req, res) => {
    try {
        const { error, value } = listSchema.validate(req.query);
        if (error) throw new AppError(400, error.message);
        const filter = { organizationId: req.user.organizationId };
        if (value.includeInactive !== "true") filter.isActive = true;
        if (value.search) {
            const escaped = value.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            filter.$or = [{ name: new RegExp(escaped, "i") }, { phone: new RegExp(escaped, "i") }];
        }

        const { isPaginated, page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20 });
        const query = Supplier.find(filter).sort({ name: 1 });
        if (isPaginated) {
            const [rows, total] = await Promise.all([
                query.skip(skip).limit(limit).lean(),
                Supplier.countDocuments(filter),
            ]);
            return res.status(200).json({
                success: true, message: "Suppliers fetched",
                data: rows.map(shape), pagination: formatPagination(total, page, limit),
            });
        }
        const rows = await query.lean();
        return res.status(200).json({ success: true, message: "Suppliers fetched", data: rows.map(shape) });
    } catch (err) {
        return sendError(res, err, "getSuppliers");
    }
};

// GET /suppliers/:id
export const getSupplier = async (req, res) => {
    try {
        const supplier = await findSupplier(req.user.organizationId, req.params.id);
        return res.status(200).json({ success: true, message: "Supplier fetched", data: shape(supplier) });
    } catch (err) {
        return sendError(res, err, "getSupplier");
    }
};

// PUT /suppliers/:id
export const updateSupplier = async (req, res) => {
    try {
        const { error, value } = validateInput(updateSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        assertId(req.params.id, "Supplier");
        const updated = await supplierService.updateSupplier({
            organizationId: req.user.organizationId, id: req.params.id, changes: value,
        });
        return res.status(200).json({ success: true, message: "Supplier updated", data: shape(updated) });
    } catch (err) {
        return sendError(res, err, "updateSupplier");
    }
};

// DELETE /suppliers/:id — deactivate (soft). The balance and ledger stay.
export const deactivateSupplier = async (req, res) => {
    try {
        const supplier = await findSupplier(req.user.organizationId, req.params.id);
        if (!supplier.isActive) throw new AppError(400, "Supplier is already inactive");
        await Supplier.updateOne({ _id: supplier._id }, { $set: { isActive: false } });
        return res.status(200).json({ success: true, message: "Supplier deactivated", data: null });
    } catch (err) {
        return sendError(res, err, "deactivateSupplier");
    }
};

// POST /suppliers/:id/reactivate { confirmDuplicate? } — turn a supplier back on
export const reactivateSupplier = async (req, res) => {
    try {
        const { error, value } = validateInput(reactivateSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        assertId(req.params.id, "Supplier");
        const supplier = await supplierService.reactivateSupplier({
            organizationId: req.user.organizationId, id: req.params.id, confirmDuplicate: value.confirmDuplicate === true,
        });
        return res.status(200).json({ success: true, message: "Supplier reactivated", data: shape(supplier) });
    } catch (err) {
        return sendError(res, err, "reactivateSupplier");
    }
};

// GET /suppliers/:id/ledger — newest first, paginated (default 20 per page); ?group=bill: one row per purchase bill
export const getSupplierLedger = async (req, res) => {
    try {
        const supplier = await findSupplier(req.user.organizationId, req.params.id);
        const { page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 20, maxLimit: 200, paginateByDefault: true });
        const filter = { organizationId: req.user.organizationId, supplierId: supplier._id };
        let entries;
        let total;
        if (req.query.group === "bill") {
            ({ entries, total } = await supplierService.supplierLedgerByBill({ ...filter, skip, limit }));
        } else {
            [entries, total] = await Promise.all([
                supplierService.ledgerEntries(filter).skip(skip).limit(limit),
                SupplierLedger.countDocuments(filter),
            ]);
        }
        return res.status(200).json({
            success: true,
            message: "Supplier ledger fetched",
            data: { supplier: shape(supplier), entries },
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getSupplierLedger");
    }
};

// POST /suppliers/:id/payments { amount, branchId, note, allowAdvance }
export const paySupplier = async (req, res) => {
    try {
        const { error, value } = validateInput(paymentSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        assertId(req.params.id, "Supplier");
        const branchId = resolveBranch(req, value.branchId, "pay suppliers from");

        const viewer = viewerOf(req, "suppliers", "view", { anyBranch: true });
        const { entry, currentBalance, replayed } = await supplierService.paySupplier({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            supplierId: req.params.id,
            branchId,
            amount: value.amount,
            note: value.note,
            allowAdvance: value.allowAdvance,
            moneyAccountId: value.moneyAccountId || null,
            disabledFeatures: req.disabledFeatures,
            idempotencyKey: getIdempotencyKey(req),
            viewer,
        });
        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Payment already recorded" : "Supplier payment recorded",
            data: replayed && !maySee(viewer, entry) ? { entry: { _id: entry._id } } : { entry, currentBalance },
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "paySupplier");
    }
};
