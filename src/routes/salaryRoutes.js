import express from "express";
import { recordSalaryPayment, getSalaryPayments, reverseSalaryPayment } from "../controller/salaryController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const salaryRouter = express.Router();

// POST /api/v1/salary or /api/v1/salary-payments — staff roles; permission middleware decides access
// Idempotency-Key optional: replay → 200, other details → 409 IDEMPOTENCY_KEY_REUSED
salaryRouter.post(
    ["/salary", "/salary-payments"],
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("salary", "record"),
    branchScope,
    recordSalaryPayment
);

// POST /api/v1/salary/:id/reverse — correct a payout (same permission as recording)
salaryRouter.post(
    ["/salary/:id/reverse", "/salary-payments/:id/reverse"],
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("salary", "record"),
    branchScope,
    reverseSalaryPayment
);

// GET /api/v1/salary or /api/v1/salary-payments — staff roles; permission middleware decides access
salaryRouter.get(
    ["/salary", "/salary-payments"],
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("salary", "view"),
    branchScope,
    getSalaryPayments
);

export default salaryRouter;
