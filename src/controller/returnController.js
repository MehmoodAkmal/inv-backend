import joi from "joi";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import * as returnService from "../services/returnService.js";
import { customerBalanceFor } from "../services/customerBalanceService.js";
import { getIdempotencyKey, sendError, AppError } from "../utils/transaction.js";
import { objectId, assertId, resolveBranch, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { qty } from "../utils/quantity.js";
import { canSeeCost, plain, stripReturnCost, stripWhen } from "../utils/costVisibility.js";
import { maySee, viewerOf } from "../utils/requestKey.js";

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

const createSchema = joi.object({
    items: joi.array().items(joi.object({
        itemId:   objectId().required(),
        quantity: qty().required(),
        // One line of the sale (its _id). Without it the lines of the product are filled in order.
        saleLineId: objectId().optional().allow(null, ""),
    })).min(1).unique((a, b) => same(a.itemId, b.itemId) && same(a.saleLineId, b.saleLineId)).required()
        .messages({ "array.unique": "Each item can appear only once in a return" }),
    reason: joi.string().trim().max(200).optional().allow("", null),
    note:   joi.string().trim().max(500).optional().allow("", null),
    // Money account the cash refund was paid from (null/absent = the
    // branch's drawer). Used only when part of the refund is paid out.
    // Put the goods back on the shelf? Absent = yes, except for a damaged / expired reason.
    restock:    joi.boolean().optional(),
    reasonCode: joi.string().valid("damaged", "wrongItem", "notNeeded", "expired", "other").optional(),
    refundAccountId: objectId().optional().allow(null, ""),
});

const ownBranch = (req) => (req.user.role === "admin" ? null : resolveBranch(req, null));

// POST /sales/:id/returns
export const createSaleReturn = async (req, res) => {
    try {
        assertId(req.params.id, "Sale");
        const { error, value } = validateInput(createSchema, req.body);
        if (error) return failValidation(res, error);

        const viewer = viewerOf(req, "sales", "view");
        const { saleReturn, replayed } = await returnService.createReturn({
            organizationId: req.user.organizationId,
            userId: req.user.id,
            saleId: req.params.id,
            items: value.items,
            reason: value.reason,
            note: value.note,
            restock: value.restock,
            reasonCode: value.reasonCode,
            refundAccountId: value.refundAccountId || null,
            disabledFeatures: req.disabledFeatures,
            idempotencyKey: getIdempotencyKey(req),
            viewer,
            allowedBranchId: ownBranch(req),
        });

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Return already recorded" : "Return recorded",
            data: replayed && !maySee(viewer, saleReturn)
                ? { _id: saleReturn._id }
                : {
                    ...plain(stripWhen(!(await canSeeCost(req)), stripReturnCost, saleReturn)),
                    ...(await customerBalanceFor(req, saleReturn.customerId)),
                },
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "createSaleReturn");
    }
};

// GET /sales/:id/returns
export const getSaleReturns = async (req, res) => {
    try {
        assertId(req.params.id, "Sale");
        const saleFilter = { _id: req.params.id, organizationId: req.user.organizationId };
        const own = ownBranch(req);
        if (own) saleFilter.branchId = own;

        const sale = await Sale.findOne(saleFilter).select("_id").lean();
        if (!sale) throw new AppError(404, "Sale not found");

        const returns = await SaleReturn.find({ organizationId: req.user.organizationId, saleId: sale._id })
            .populate("createdBy", "firstName lastName")
            .sort({ createdAt: 1 })
            .lean();

        return res.status(200).json({ success: true, message: "Returns fetched successfully", data: stripWhen(!(await canSeeCost(req)), stripReturnCost, returns) });
    } catch (err) {
        return sendError(res, err, "getSaleReturns");
    }
};
