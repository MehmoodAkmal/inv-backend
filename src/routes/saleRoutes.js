import express from "express";
import { createSale, getSales, getSaleById, getSalesForReview, reviewSale } from "../controller/saleController.js";
import { createSaleReturn, getSaleReturns } from "../controller/returnController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const saleRouter = express.Router();

// POST /api/v1/sales — admin, manager, cashier
// Idempotency-Key: replay → 200. An online sale repeated online with other details → 409
// IDEMPOTENCY_KEY_REUSED; as soon as one of the two is offline it is always a replay.
// Offline Counter sales add { offline: true, soldAt? } and must send an
// Idempotency-Key header. soldAt: ≤ 5 min ahead, ≤ 30 days back (else 400
// OFFLINE_SALE_TOO_OLD; more than 7 days back is flagged late_sync);
// becomes createdAt (or server time + soldAtOriginal when its month is
// closed). Offline sales are never refused for stock: what the branch lacks
// is recorded as items[].shortQuantity and the sale gets needsReview: true,
// reviewStatus "pending". Online sales still get 400 when stock is short.
// branchId of an offline sale is kept, for staff too, when it belongs to the
// organization (reason other_branch when it is not the seller's own,
// branch_closed when that branch is closed); otherwise the seller's own branch
// is used and flagged other_branch. Online, staff always sell in their own.
// Made before a stock count that was approved before it arrived: flagged
// sold_before_count (services/soldBeforeCount.js).
// Credit to another branch's customer while the shop does not share customers:
// online 403 CUSTOMERS_NOT_SHARED; offline saved and flagged other_branch_customer.
// A line is { itemId, quantity, sellingPrice }, plus for one sold by amount { amount } (kg and litre: the line
// total) or for whole packs { packs, packPrice } (quantity = packs x the product's pack size; sellingPrice is
// not used). Online: 400 AMOUNT_MISMATCH on items.N.amount, 400 PACK_CHANGED on items.N.packs, 403 for staff who
// send another pack price. Offline nothing of it is refused: price_changed (services/saleLines.js).
// Open-price products (services/discountRules.js), online only: 400 PRICE_REQUIRED for a line at 0 (everyone);
// 403 PRICE_TOO_LOW for staff below the lowest price (with lowestPrice), below cost (without) or, on the
// field discount, when the discount takes the sale too low. The owner has no lowest price, but gets the same 403
// below the cost of the open products, with { belowCost: true } and lowestPrice (line) or maxDiscount (discount).
// Offline saved and flagged price_low and/or below_cost, for everyone.
// Online with a customer, data also has customerBalanceNow and customerBalanceAt (the balance now and
// when it was read), only for people who may see it (services/customerBalanceService.js).
saleRouter.post(
    "/sales",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "create"),
    branchScope,
    createSale
);

// GET /api/v1/sales — admin, manager, cashier
// Here, in /sales/review and in /sales/:id, staff get another branch's customer as
// customerId { _id, name, phoneLast3, otherBranch: true }: no phone, no address.
saleRouter.get(
    "/sales",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "view"),
    branchScope,
    getSales
);

// GET /api/v1/sales/review — flagged offline sales (reviewReasons). Query: status pending (default) | reviewed | all,
// branchId (owner only), page, limit. Owner, or staff with sales.review (own branch).
// Must be declared before /sales/:id.
saleRouter.get(
    "/sales/review",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "review"),
    branchScope,
    getSalesForReview
);

// POST /api/v1/sales/:id/review { resolution: "stock_corrected" | "accepted" | "stock_put_back", leaveStock?, note }
// Records who decided and when. 409 if already reviewed. Only stock_put_back
// changes stock (sold_before_count sales only, else 400); any other decision on
// such a sale needs leaveStock: true (else 409 APP_UPDATE_NEEDED).
// Not the owner: 403 REVIEW_OWNER_ONLY (discount_high, below_cost, price_low,
// other_branch, other_branch_customer, sold_before_count)
// or 403 REVIEW_OWN_SALE (a sale they made themselves).
saleRouter.post(
    "/sales/:id/review",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "review"),
    branchScope,
    reviewSale
);

// GET /api/v1/sales/:id — admin, manager, cashier
// branchId { _id, name, address, phone }; a credit sale also has customerBalanceNow and customerBalanceAt.
saleRouter.get(
    "/sales/:id",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "view"),
    branchScope,
    getSaleById
);

// POST /api/v1/sales/:id/returns — goods brought back by the customer
// items [{ itemId, quantity, saleLineId? }]: saleLineId (the _id of a sale line) picks the line, else the lines of
// the product are filled in order. An amount or pack line refunds a share of its total.
// With a customer, data also has customerBalanceNow and customerBalanceAt.
saleRouter.post(
    "/sales/:id/returns",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("returns", "create"),
    branchScope,
    createSaleReturn
);

// GET /api/v1/sales/:id/returns
saleRouter.get(
    "/sales/:id/returns",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "view"),
    branchScope,
    getSaleReturns
);

export default saleRouter;
