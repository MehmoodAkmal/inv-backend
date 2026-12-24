import express from "express";
import { addStock, getStockByBranch, getStockMovementHistory, getStockBatches } from "../controller/stockController.js";
import { getStockInReverseCheck, reverseStockIn } from "../controller/reversalController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const stockRouter = express.Router();

// POST /api/v1/stock/add — staff roles; permission middleware decides access
stockRouter.post(
    "/stock/add",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("stock", "addPurchase"),
    branchScope,
    addStock
);

// GET /api/v1/stock — admin, manager, cashier
stockRouter.get(
    "/stock",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("stock", "view"),
    branchScope,
    getStockByBranch
);

// GET /api/v1/stock/batches — staff roles; view active batches
stockRouter.get(
    "/stock/batches",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("stock", "view"),
    branchScope,
    getStockBatches
);

// GET /api/v1/stock/movements — staff roles; permission middleware decides access
stockRouter.get(
    "/stock/movements",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("stock", "view"),
    branchScope,
    getStockMovementHistory
);

// Undo a wrong stock in, one lot, owner only.
// GET /api/v1/stock/batches/:batchId/reverse-check
//   data { batchId, itemName, unit, received, left, sold, takenBack, costPrice, value, supplier { _id, name } | null,
//          supplierBalance, paidAtStockIn, canReverse, why: null | NOT_A_STOCK_IN | NOTHING_LEFT | ALREADY_REVERSED }
//   left = what can be taken back, value = its cost; sold = everything that left the lot another way
// POST /api/v1/stock/batches/:batchId/reverse { reason, quantity? }   Idempotency-Key optional
//   takes back what is left, at most `quantity`
//   200 data { reversal { _id, quantity, value }, batch, supplierBalance, stockQuantity }
//   400 VALIDATION_ERROR | NOT_A_STOCK_IN, 404, 409 NOTHING_LEFT | ALREADY_REVERSED | IDEMPOTENCY_KEY_REUSED
const owner = [authentication, authorization("admin"), branchScope];
stockRouter.get("/stock/batches/:batchId/reverse-check", ...owner, getStockInReverseCheck);
stockRouter.post("/stock/batches/:batchId/reverse", ...owner, reverseStockIn);

export default stockRouter;
