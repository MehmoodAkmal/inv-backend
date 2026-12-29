import { getIdempotencyKey, sendError } from "../utils/transaction.js";
import { fail, failValidation, resolveBranch } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { assertFeature } from "../utils/features.js";
import { maySee, viewerOf } from "../utils/requestKey.js";
import { createPurchaseSchema, listPurchasesSchema } from "../validation/purchase.js";
import { undoReasonSchema } from "./reversalController.js";
import { SELLING_PRICE_RIGHT_MESSAGE } from "./stockController.js";
import * as purchaseService from "../services/purchaseService.js";

/** Purchase bills (plans/purchase-bills.md section 3). */

/** May this person see suppliers and what they were paid? */
const seesSuppliers = (req) => !req.disabledFeatures?.includes("suppliers")
    && (req.user.role === "admin" || Boolean(req.permissions?.suppliers?.view));

/** Staff: their own branch, whatever was asked for. Owner: the branch asked for, or null = every branch. */
const branchOf = (req, wanted = null) => (req.user.role === "admin" ? wanted || null : resolveBranch(req));

// POST /purchases
export const createPurchase = async (req, res) => {
    try {
        const { error, value } = validateInput(createPurchaseSchema, req.body ?? {});
        if (error) return failValidation(res, error);

        // Changing a selling price is an Items: Edit act, as on POST /stock/add.
        if (req.user.role !== "admin" && !req.permissions?.items?.edit) {
            const priced = value.lines.flatMap((l, i) => (l.sellingPrice !== undefined ? [[`lines.${i}.sellingPrice`, SELLING_PRICE_RIGHT_MESSAGE]] : []));
            if (priced.length) {
                return fail(res, 403, SELLING_PRICE_RIGHT_MESSAGE, { code: "BUSINESS_RULE", errors: Object.fromEntries(priced) });
            }
        }

        const { organizationId, id: userId } = req.user;
        const viewer = viewerOf(req, "stock", "addPurchase");
        const shown = seesSuppliers(req);
        const { purchase, supplier, replayed } = await purchaseService.createPurchase({
            ...value, branchId: resolveBranch(req, value.branchId, "add stock to"),
            supplierId: value.supplierId || null, paidFromAccountId: value.paidFromAccountId || null,
            organizationId, userId, role: req.user.role, viewer, seesSuppliers: shown,
            disabledFeatures: req.disabledFeatures, idempotencyKey: getIdempotencyKey(req),
        });
        const data = maySee(viewer, purchase)
            ? {
                purchase: await purchaseService.getPurchase({ organizationId, id: purchase._id, seesSuppliers: shown }),
                supplier: shown ? supplier : null,
            }
            : { purchase: { _id: purchase._id }, supplier: null };
        return res.status(replayed ? 200 : 201).json({
            success: true, message: replayed ? "This bill was already saved" : "Bill saved", replayed, data,
        });
    } catch (err) {
        return sendError(res, err, "createPurchase");
    }
};

// GET /purchases
export const getPurchases = async (req, res) => {
    try {
        const { error, value } = validateInput(listPurchasesSchema, req.query);
        if (error) return failValidation(res, error);
        const { page, limit, search } = value;
        const supplierId = value.supplierId || null;
        if (supplierId) {
            assertFeature(req.disabledFeatures, "suppliers", "supplierId");
            if (!seesSuppliers(req)) return fail(res, 403, "You do not have permission to view suppliers");
        }
        const { rows, hasMore } = await purchaseService.listPurchases({
            organizationId: req.user.organizationId, branchId: branchOf(req, value.branchId),
            supplierId, search, page, limit, seesSuppliers: seesSuppliers(req),
        });
        return res.status(200).json({ success: true, message: "Bills fetched", data: rows, pagination: { page, limit, hasMore } });
    } catch (err) {
        return sendError(res, err, "getPurchases");
    }
};

// GET /purchases/:id
export const getPurchase = async (req, res) => {
    try {
        const data = await purchaseService.getPurchase({
            organizationId: req.user.organizationId, id: req.params.id, branchId: branchOf(req), seesSuppliers: seesSuppliers(req),
        });
        return res.status(200).json({ success: true, message: "Bill fetched", data });
    } catch (err) {
        return sendError(res, err, "getPurchase");
    }
};

// GET /purchases/:id/reverse-check
export const getPurchaseReverseCheck = async (req, res) => {
    try {
        const { supplierBalance, paidAmount, ...data } = await purchaseService.reverseCheck({
            organizationId: req.user.organizationId, id: req.params.id,
        });
        return res.status(200).json({
            success: true, message: "Bill checked", data: { ...data, ...(seesSuppliers(req) ? { supplierBalance, paidAmount } : {}) },
        });
    } catch (err) {
        return sendError(res, err, "getPurchaseReverseCheck");
    }
};

// POST /purchases/:id/reverse { reason }
export const reversePurchase = async (req, res) => {
    try {
        const { error, value } = validateInput(undoReasonSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const { organizationId, id: userId } = req.user;
        const { id } = req.params;
        const { supplierBalance, replayed, ...data } = await purchaseService.reversePurchase({
            organizationId, userId, id, reason: value.reason, idempotencyKey: getIdempotencyKey(req),
        });
        const shown = seesSuppliers(req);
        return res.status(200).json({
            success: true, message: "Bill undone", ...(replayed ? { replayed } : {}),
            data: {
                purchase: await purchaseService.getPurchase({ organizationId, id, seesSuppliers: shown }),
                ...data, ...(shown ? { supplierBalance } : {}),
            },
        });
    } catch (err) {
        return sendError(res, err, "reversePurchase");
    }
};
