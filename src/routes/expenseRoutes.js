import express from "express";
import { createExpense, getExpenses, updateExpense, deleteExpense } from "../controller/expenseController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const expenseRouter = express.Router();

// POST /api/v1/expenses — staff roles; permission middleware decides access
// Idempotency-Key optional: replay → 200, other details → 409 IDEMPOTENCY_KEY_REUSED
expenseRouter.post(
    "/expenses",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("expenses", "create"),
    branchScope,
    createExpense
);

// GET /api/v1/expenses — staff roles; permission middleware decides access
expenseRouter.get(
    "/expenses",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("expenses", "view"),
    branchScope,
    getExpenses
);

// PUT /api/v1/expenses/:id — staff roles; ownership rules are enforced in controller
expenseRouter.put(
    "/expenses/:id",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("expenses", "edit"),
    branchScope,
    updateExpense
);

// Lock closed days: creating an expense in a past closed day (pending or
// approved close), or changing the amount/date of one in a closed day, or
// deleting it → 409 { success:false, code:"DAY_CLOSED", message, errors? { date },
// day { date, status, closeId }, canOverride }. The owner may resend with
// closedDayReason (3–300 chars). An expense dated today after today's close is
// allowed for everyone and comes back with afterDayClose: true.

// DELETE /api/v1/expenses/:id — admin only; optional JSON body { closedDayReason }
expenseRouter.delete(
    "/expenses/:id",
    authentication,
    authorization("admin"),
    deleteExpense
);

export default expenseRouter;
