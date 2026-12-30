import joi from "joi";
import Sale from "../Schemas/sale.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Item from "../Schemas/item.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import * as saleService from "../services/saleService.js";
import { customerBalanceFor } from "../services/customerBalanceService.js";
import { allBranchIds } from "../services/branchService.js";
import { withCustomerFor } from "../services/customerSharingService.js";
import { SOLD_BEFORE_COUNT, stillToPutBack } from "../services/soldBeforeCount.js";
import { AppError, getIdempotencyKey, sendError } from "../utils/transaction.js";
import { getPaginationParams, formatPagination } from "../utils/paginate.js";
import { failValidation, dateFilter, queryDate } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { qty } from "../utils/quantity.js";
import { maySee, viewerOf } from "../utils/requestKey.js";
import { canSeeCost, plain, stripSaleCost, stripWhen } from "../utils/costVisibility.js";

const objectId = () => joi.string().hex().length(24);

const tooLong = (v) => Math.abs(v * 100 - Math.round(v * 100)) >= 1e-4;
/** Money typed at the counter: at most 2 decimals. */
const money = () => joi.number().custom((v, helpers) => (tooLong(v) ? helpers.error("money.decimals") : v))
    .messages({ "money.decimals": "Money can have at most 2 decimal places" });
/**
 * amount, packs and packPrice of a line. Offline anything is accepted: the
 * customer has paid, so services/saleLines.js reads what it can and flags the rest.
 */
const online = (schema) => joi.when("/offline", { is: true, then: joi.any(), otherwise: schema });

const createSaleSchema = joi.object({
    branchId:    objectId().optional(),
    paymentType: joi.string().valid("cash", "credit").required(),
    customerId:  objectId().optional().allow(null, ""),
    items: joi.array().items(
        joi.object({
            itemId:       objectId().required(),
            // Offline sales are never refused for a new quantity rule: any
            // positive number is accepted and rounded in the service.
            quantity:     joi.when("/offline", {
                is: true,
                then: joi.number().positive().required(),
                otherwise: qty().required(),
            }),
            sellingPrice: joi.number().min(0).required(),
            // Sold by amount ("Rs 50 of sugar"): the line total.
            amount: online(money().positive().when("packs", { is: joi.exist(), then: joi.forbidden() })
                .messages({ "any.unknown": "A line is sold by amount or in packs, not both" })),
            // Sold as whole packs: quantity = packs x the product's pack size.
            packs: online(joi.number().integer().min(1)),
            packPrice: online(money().min(0).when("packs", { is: joi.exist(), then: joi.required(), otherwise: joi.forbidden() })
                .messages({ "any.unknown": "This needs the number of packs too" })),
        })
    ).min(1).required(),
    amountPaid: joi.number().min(0).required(),
    discount:   joi.number().min(0).default(0),
    note:       joi.string().max(500).optional().allow("", null),
    // Offline Counter sales (see services/saleService.js): Idempotency-Key
    // header required; soldAt = when the sale really happened.
    offline:    joi.boolean().default(false),
    soldAt:     joi.date().iso().optional().allow(null),
    // Money account amountPaid went to (null/absent = the branch's cash
    // drawer). A plain string on purpose: a bad id must never refuse an
    // OFFLINE sale (it falls back to the drawer in the service); online it
    // is a 400 BUSINESS_RULE errors.moneyAccountId there.
    moneyAccountId: joi.string().max(64).optional().allow(null, ""),
});

const getSalesQuerySchema = joi.object({
    branchId:    objectId().optional(),
    startDate:   queryDate().optional(),
    endDate:     queryDate().optional(),
    paymentType: joi.string().valid("cash", "credit").optional(),
    customerId:  objectId().optional(),
    page:        joi.number().integer().min(1).default(1),
    limit:       joi.number().integer().min(1).max(200).default(20),
});

const fail  = (res, status, message) => res.status(status).json({ success: false, message });
const round2 = (n) => Math.round(n * 100) / 100;

// ── 1. createSale ──────────────────────────────────────────────────────────
// POST /sales — admin, manager, cashier
// All writes happen in one transaction inside services/saleService.js.
export const createSale = async (req, res) => {
    try {
        // abortEarly stays true: the offline Counter compares this message.
        // failValidation only adds code + an errors map for the one field.
        const { error, value } = createSaleSchema.validate(req.body, { abortEarly: true });
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;

        // Online, staff always sell in their own branch, whatever they send.
        // Offline, the sale stays with the branch the app sold it in: the
        // service checks that branch and flags it when it is not their own.
        const isStaff = role !== "admin";
        const ownBranchId = req.allowedBranchId ? req.allowedBranchId.toString() : null;
        let branchId = value.branchId;
        if (isStaff && !value.offline) {
            if (!ownBranchId) return fail(res, 400, "No branch assigned to your account");
            branchId = ownBranchId;
        } else if (!branchId) {
            branchId = ownBranchId;
        }
        if (!branchId && !isStaff) return fail(res, 400, "Branch is required to process sale");

        const viewer = viewerOf(req, "sales", "view");
        const { sale, replayed } = await saleService.createSale({
            organizationId,
            userId,
            branchId,
            ownBranchId,
            paymentType:    value.paymentType,
            customerId:     value.customerId || null,
            items:          value.items,
            amountPaid:     value.amountPaid,
            discount:       value.discount || 0,
            note:           value.note,
            idempotencyKey: getIdempotencyKey(req),
            viewer,
            offline:        value.offline,
            soldAt:         value.soldAt || null,
            moneyAccountId: value.moneyAccountId || null,
            disabledFeatures: req.disabledFeatures,
            role,
            // Only the owner and people with sales.editPrice may charge a
            // price other than the product's price (discounts are separate).
            canEditPrice:   role === "admin" || Boolean(req.permissions?.sales?.editPrice),
        });

        let data;
        if (replayed && !maySee(viewer, sale)) data = { _id: sale._id };
        else if (isStaff && String(sale.branchId) !== ownBranchId) data = otherBranchReceipt(sale);
        else {
            data = plain(await withoutCostFor(req, sale));
            // Only here: a sale kept in another branch never shows the balance,
            // and the offline queue has no receipt to put it on.
            if (!value.offline) Object.assign(data, await customerBalanceFor(req, sale.customerId));
        }

        return res.status(replayed ? 200 : 201).json({
            success: true,
            message: replayed ? "Sale already recorded" : "Sale recorded successfully",
            data,
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        return sendError(res, err, "createSale");
    }
};

// Reasons that say nothing about another branch's stock, stock counts, costs or day close.
const SHAREABLE_REASONS = ["price_changed", "price_low", "discount_high", "late_sync", "other_branch", "other_branch_customer"];

/**
 * What staff get back for a sale saved in a branch that is not theirs (an
 * offline sale from before they moved, or a repeat of it). Only what the
 * seller sent and the totals: what was short, the cost lots, the day-close
 * flag, a stock count and the review would tell them about the other branch. A repeat by
 * someone who may not see the sale at all only gets its id (maySee, in createSale).
 */
function otherBranchReceipt(sale) {
    const s = typeof sale.toObject === "function" ? sale.toObject() : sale;
    const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
    const reviewReasons = (s.reviewReasons ?? []).filter((r) => SHAREABLE_REASONS.includes(r));
    return {
        ...pick(s, ["_id", "organizationId", "branchId", "customerId", "paymentType", "subtotal", "discount", "totalAmount",
            "amountPaid", "balanceDue", "createdBy", "note", "offline", "soldAtOriginal", "syncedAt", "createdAt"]),
        items: s.items.map((l) => pick(l, ["_id", "itemId", "itemName", "quantity", "sellingPrice", "lineTotal",
            "amount", "packs", "packName", "packSize", "packPrice"])),
        ...(reviewReasons.length ? { needsReview: true, reviewReasons } : {}),
    };
}

// A6 (item 14): `balanceDue` on a sale is a point-in-time number (customer
// payments go to the customer ledger, not to the sale). Rows also carry
// `leftOnCreditAtSale` = total minus the part paid at the sale, so the screen
// can name it honestly; `balanceDue` stays for old clients.
const withCreditAtSale = (sale) => ({
    ...sale,
    leftOnCreditAtSale: sale.paymentType === "credit"
        ? Math.max(0, Math.round(((sale.totalAmount ?? 0) - (sale.amountPaid ?? 0)) * 100) / 100)
        : 0,
});

// Item 8: purchase cost (costPriceAtSale, FIFO lots) only for people with
// cost rights; a cashier's sale list, detail, review and create responses
// carry none. `sale` may be a lean object or a Mongoose document.
const withoutCostFor = async (req, sale) => {
    if (await canSeeCost(req)) return sale;
    return stripSaleCost(typeof sale?.toObject === "function" ? sale.toObject() : sale);
};

// ── 2. getSales ────────────────────────────────────────────────────────────
// GET /sales. With `page` or a filter (dates, type, customer),
// pagination.total is the exact number. Without them it is "the latest few"
// (Home, Branch page): nothing is counted, so when there are more sales than
// shown, total is only limit + 1 and pagination.hasMore is true.
export const getSales = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { error, value } = getSalesQuerySchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { startDate, endDate, paymentType, customerId, page, limit } = value;
        const skip = (page - 1) * limit;
        const filter = { organizationId };

        if (role === "admin") {
            if (value.branchId) filter.branchId = value.branchId;
        } else {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        if (paymentType) filter.paymentType = paymentType;
        if (customerId)  filter.customerId  = customerId;

        const dates = dateFilter(startDate, endDate);
        if (dates) filter.createdAt = dates;

        // Every branch: name them all, closed ones too, so the index on
        // branch + date gives the newest first without sorting every sale.
        // A customer's sales have their own index.
        if (!filter.branchId && !customerId) filter.branchId = { $in: await allBranchIds(organizationId) };

        const latestOnly = req.query.page === undefined
            && !startDate && !endDate && !paymentType && !customerId;

        const [found, counted] = await Promise.all([
            Sale.find(filter)
                .populate("customerId", "name phone branchId")
                .populate("createdBy",  "firstName lastName")
                .populate("moneyAccountId", "name moneyKind last4")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(latestOnly ? limit + 1 : limit)
                .lean(),
            latestOnly ? null : Sale.countDocuments(filter),
        ]);
        const sales = found.slice(0, limit);
        const total = counted ?? found.length;

        return res.status(200).json({
            success: true,
            message: "Sales fetched successfully",
            data:    stripWhen(!(await canSeeCost(req)), stripSaleCost, sales.map((x) => withCustomerFor(req, withCreditAtSale(x)))),
            pagination: {
                total, page, limit, totalPages: Math.ceil(total / limit),
                ...(latestOnly ? { hasMore: found.length > limit } : {}),
            },
        });
    } catch (err) {
        console.error("getSales error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getSaleById ─────────────────────────────────────────────────────────
export const getSaleById = async (req, res) => {
    try {
        const { organizationId, role } = req.user;
        const { id } = req.params;
        const filter = { _id: id, organizationId };

        if (role !== "admin") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        }

        const sale = await Sale.findOne(filter)
            .populate("branchId", "name address phone")
            .populate("customerId", "name phone address branchId")
            .populate("createdBy",  "firstName lastName")
            .populate("moneyAccountId", "name moneyKind last4")
            .lean();

        if (!sale) return fail(res, 404, "Sale not found");

        return res.status(200).json({
            success: true,
            message: "Sale fetched successfully",
            data: {
                ...stripWhen(!(await canSeeCost(req)), stripSaleCost, withCustomerFor(req, withCreditAtSale(sale))),
                ...(sale.paymentType === "credit" ? await customerBalanceFor(req, sale.customerId?._id) : {}),
            },
        });
    } catch (err) {
        console.error("getSaleById error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 4. Review queue (flagged offline sales, see Schemas/sale.js) ───────────
const reviewListSchema = joi.object({
    branchId: objectId().optional(),
    status:   joi.string().valid("pending", "reviewed", "all").default("pending"),
    page:     joi.any().optional(),
    limit:    joi.any().optional(),
});

const reviewSchema = joi.object({
    resolution: joi.string().valid(...saleService.REVIEW_RESOLUTIONS).required(),
    // "I know this sale's stock was taken off twice, leave it": needed for sold_before_count.
    leaveStock: joi.boolean().when("resolution", { is: "stock_put_back", then: joi.valid(false) }),
    note:       joi.string().max(500).optional().allow("", null),
});

// GET /sales/review — owner (any branch, optional branchId) or managers (own branch)
// The seller is createdBy: { _id, firstName, lastName }.
export const getSalesForReview = async (req, res) => {
    try {
        const { error, value } = reviewListSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);
        const { organizationId, role } = req.user;

        const filter = { organizationId, needsReview: true };
        if (role === "admin") {
            if (value.branchId) filter.branchId = value.branchId;
        } else {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = req.allowedBranchId;
        }
        if (value.status === "pending") filter.reviewStatus = "pending";
        else if (value.status === "reviewed") filter.reviewStatus = { $in: saleService.REVIEW_RESOLUTIONS };

        const { page, limit, skip } = getPaginationParams(req.query, { defaultLimit: 50, maxLimit: 200, paginateByDefault: true });
        const [sales, total] = await Promise.all([
            Sale.find(filter)
                .populate("branchId", "name")
                .populate("createdBy", "firstName lastName")
                .populate("reviewedBy", "firstName lastName")
                .populate("customerId", "name phone branchId")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Sale.countDocuments(filter),
        ]);

        const hideCost = !(await canSeeCost(req));
        const putBack = await stillToPutBack(sales.filter((s) => s.reviewStatus === "pending"));
        const data = sales.map((s) => ({
            ...withCustomerFor(req, hideCost ? stripSaleCost(s) : s),
            // sold_before_count: what can be put back; after the review, what the sale took (or was put back).
            ...(s.reviewReasons?.includes(SOLD_BEFORE_COUNT)
                ? { countedItems: putBack.get(String(s._id)) ?? s.countedItems ?? [] } : {}),
            shortLines: s.items
                .filter((l) => l.shortQuantity > 0)
                .map((l) => ({ itemId: l.itemId, itemName: l.itemName, quantity: l.quantity, shortQuantity: l.shortQuantity })),
        }));

        return res.status(200).json({
            success: true,
            message: "Sales needing review fetched",
            data,
            pagination: formatPagination(total, page, limit),
        });
    } catch (err) {
        return sendError(res, err, "getSalesForReview");
    }
};

// POST /sales/:id/review { resolution: "stock_corrected" | "accepted" | "stock_put_back", leaveStock?, note }
export const reviewSale = async (req, res) => {
    try {
        const { error, value } = validateInput(reviewSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        if (!/^[a-f0-9]{24}$/i.test(req.params.id)) throw new AppError(404, "Sale not found");

        const { organizationId, role, id: userId } = req.user;
        let allowedBranchId = null;
        if (role !== "admin") {
            if (!req.allowedBranchId) return fail(res, 400, "No branch assigned to your account");
            allowedBranchId = req.allowedBranchId;
        }

        const sale = await saleService.reviewSale({
            organizationId, saleId: req.params.id, allowedBranchId, userId, role,
            resolution: value.resolution, note: value.note, leaveStock: value.leaveStock,
        });
        return res.status(200).json({ success: true, message: "Sale review recorded", data: await withoutCostFor(req, sale) });
    } catch (err) {
        return sendError(res, err, "reviewSale");
    }
};
