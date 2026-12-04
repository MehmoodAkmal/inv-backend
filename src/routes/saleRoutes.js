import express from "express";
import { createSale, getSales, getSaleById, getSalesForReview, reviewSale } from "../controller/saleController.js";
import { createSaleReturn, getSaleReturns } from "../controller/returnController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const saleRouter = express.Router();

// POST /api/v1/sales — admin, manager, cashier
// Offline Counter sales add { offline: true, soldAt? } and must send an
// Idempotency-Key header. soldAt: ≤ 5 min ahead, ≤ 7 days back (else 400);
// becomes createdAt (or server time + soldAtOriginal when its month is
// closed). Offline sales are never refused for stock: what the branch lacks
// is recorded as items[].shortQuantity and the sale gets needsReview: true,
// reviewStatus "pending". Online sales still get 400 when stock is short.
saleRouter.post(
    "/sales",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "create"),
    branchScope,
    createSale
);

// GET /api/v1/sales — admin, manager, cashier
saleRouter.get(
    "/sales",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "view"),
    branchScope,
    getSales
);

// GET /api/v1/sales/review — offline sales that sold more than the branch had
// (items[].shortQuantity > 0). Query: status pending (default) | reviewed | all,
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

// POST /api/v1/sales/:id/review { resolution: "stock_corrected" | "accepted", note }
// Records who decided and when; does not adjust stock. 409 if already reviewed.
saleRouter.post(
    "/sales/:id/review",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "review"),
    branchScope,
    reviewSale
);

// GET /api/v1/sales/:id — admin, manager, cashier
saleRouter.get(
    "/sales/:id",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "view"),
    branchScope,
    getSaleById
);

// POST /api/v1/sales/:id/returns — goods brought back by the customer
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
