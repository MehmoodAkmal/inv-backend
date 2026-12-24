import express from "express";
import {
    recordPayment,
    getCustomerLedger,
    getCustomersWithBalance,
} from "../controller/paymentController.js";
import { reversePayment } from "../controller/reversalController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const paymentRouter = express.Router();

// POST /api/v1/payments — admin, manager, cashier
// Idempotency-Key optional: replay → 200, other details → 409 IDEMPOTENCY_KEY_REUSED
// data { entry, currentBalance, customerBalanceAt }: the balance and when it was read, also on a replay
// The customer may belong to another branch; branchId is the branch that got the money. 403
// CUSTOMERS_NOT_SHARED when the owner switched sharing off (services/customerSharingService.js).
paymentRouter.post(
    "/payments",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("payments", "record"),
    branchScope,
    recordPayment
);

// GET /api/v1/payments/customer/:customerId — admin, manager, cashier
// Must be registered BEFORE /payments/:id to prevent Express matching
// "customer" as a dynamic :id segment
// With startDate / endDate: data.period { startDate, endDate, openingBalance, closingBalance,
//   totals { sales, payments, returns, writeoffs, writeoffReversals, paymentReversals } }
paymentRouter.get(
    "/payments/customer/:customerId",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("payments", "viewLedger"),
    branchScope,
    getCustomerLedger
);

// GET /api/v1/payments/outstanding — admin, manager, cashier
paymentRouter.get(
    "/payments/outstanding",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("payments", "viewLedger"),
    branchScope,
    getCustomersWithBalance
);

// POST /api/v1/payments/:entryId/reverse { reason } — owner. Undo a wrong payment.
// Idempotency-Key optional (replay → 200 with replayed: true).
//   200 data { reversal, payment, currentBalance }
//   400 VALIDATION_ERROR | NOT_A_PAYMENT | PAID_AT_SALE | BRANCH_CLOSED (cash of a closed branch)
//   404, 409 ALREADY_REVERSED | IDEMPOTENCY_KEY_REUSED
paymentRouter.post("/payments/:entryId/reverse", authentication, authorization("admin"), branchScope, reversePayment);

export default paymentRouter;
