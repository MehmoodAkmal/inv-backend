import express from "express";
import {
    createAdjustment, approveAdjustment, rejectAdjustment, getAdjustments, getAdjustmentById,
} from "../controller/adjustmentController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const adjustmentRouter = express.Router();
const staff = authorization("admin", "manager", "cashier");

// POST /api/v1/stock/adjustments — damaged / expired / theft / lost / found / count_correction / other
// Idempotency-Key optional (utils/requestKey.js): replay → 200, other details → 409 IDEMPOTENCY_KEY_REUSED
adjustmentRouter.post("/stock/adjustments", authentication, staff, checkPermission("adjustments", "create"), branchScope, createAdjustment);

// GET /api/v1/stock/adjustments
adjustmentRouter.get("/stock/adjustments", authentication, staff, checkPermission("adjustments", "view"), branchScope, getAdjustments);

// GET /api/v1/stock/adjustments/:id
adjustmentRouter.get("/stock/adjustments/:id", authentication, staff, checkPermission("adjustments", "view"), branchScope, getAdjustmentById);

// POST /api/v1/stock/adjustments/:id/approve — owner only
adjustmentRouter.post("/stock/adjustments/:id/approve", authentication, authorization("admin"), checkPermission("adjustments", "approve"), branchScope, approveAdjustment);

// POST /api/v1/stock/adjustments/:id/reject — owner only
adjustmentRouter.post("/stock/adjustments/:id/reject", authentication, authorization("admin"), checkPermission("adjustments", "approve"), branchScope, rejectAdjustment);

export default adjustmentRouter;
