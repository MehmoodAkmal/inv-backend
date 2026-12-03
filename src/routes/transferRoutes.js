import express from "express";
import {
    sendTransfer, receiveTransfer, cancelTransfer, getTransfers, getTransferById,
} from "../controller/transferController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const transferRouter = express.Router();
const staff = authorization("admin", "manager", "cashier");

// POST /api/v1/transfers — send stock to another branch (managers: from their own branch)
transferRouter.post("/transfers", authentication, staff, checkPermission("transfers", "send"), branchScope, sendTransfer);

// GET /api/v1/transfers — list (managers: transfers touching their branch)
transferRouter.get("/transfers", authentication, staff, checkPermission("transfers", "view"), branchScope, getTransfers);

// GET /api/v1/transfers/:id
transferRouter.get("/transfers/:id", authentication, staff, checkPermission("transfers", "view"), branchScope, getTransferById);

// POST /api/v1/transfers/:id/receive — managers: only into their own branch
transferRouter.post("/transfers/:id/receive", authentication, staff, checkPermission("transfers", "receive"), branchScope, receiveTransfer);

// POST /api/v1/transfers/:id/cancel — only while in transit; managers: only from their own branch
transferRouter.post("/transfers/:id/cancel", authentication, staff, checkPermission("transfers", "send"), branchScope, cancelTransfer);

export default transferRouter;
