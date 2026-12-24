import express from "express";
import {
    createStockCount, saveStockCountLines, submitStockCount, approveStockCount,
    rejectStockCount, getStockCounts, getStockCountById,
} from "../controller/stockCountController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const stockCountRouter = express.Router();
const staff = authorization("admin", "manager", "cashier");

// POST /api/v1/stock-counts — start a count (draft)
stockCountRouter.post("/stock-counts", authentication, staff, checkPermission("stockCounts", "create"), branchScope, createStockCount);

// GET /api/v1/stock-counts
stockCountRouter.get("/stock-counts", authentication, staff, checkPermission("stockCounts", "view"), branchScope, getStockCounts);

// GET /api/v1/stock-counts/:id
stockCountRouter.get("/stock-counts/:id", authentication, staff, checkPermission("stockCounts", "view"), branchScope, getStockCountById);

// PUT /api/v1/stock-counts/:id/lines — save counted quantities while draft:
// { itemId, countedQuantity, secondsSinceFirstEdit?, secondsSinceLastEdit?, recount? }
stockCountRouter.put("/stock-counts/:id/lines", authentication, staff, checkPermission("stockCounts", "create"), branchScope, saveStockCountLines);

// POST /api/v1/stock-counts/:id/submit — works out expected quantities (stock now − moved after counting)
stockCountRouter.post("/stock-counts/:id/submit", authentication, staff, checkPermission("stockCounts", "create"), branchScope, submitStockCount);

// POST /api/v1/stock-counts/:id/approve — owner only; works the lines out again, applies count_correction
// adjustments; data.changedSinceSubmit = lines whose difference changed since submit
stockCountRouter.post("/stock-counts/:id/approve", authentication, authorization("admin"), checkPermission("stockCounts", "approve"), branchScope, approveStockCount);

// POST /api/v1/stock-counts/:id/reject — owner only
stockCountRouter.post("/stock-counts/:id/reject", authentication, authorization("admin"), checkPermission("stockCounts", "approve"), branchScope, rejectStockCount);

export default stockCountRouter;
