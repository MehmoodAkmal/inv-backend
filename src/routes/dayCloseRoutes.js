import express from "express";
import { getExpectedCash, postDayClose, getDayCloses } from "../controller/dayCloseController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const dayCloseRouter = express.Router();

const staff = (module, action) => [
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission(module, action),
    branchScope,
];

// Day close = counting the cash drawer of one branch at the end of a
// business-local day (BUSINESS_TIMEZONE). Managers/cashiers: their own branch
// only (asking for another → 403). Owner: branchId required (list: optional).
//
// expectedCash = cashSales − cashRefunds + customerPaymentsCash − expensesPaid − supplierPayments − salaryPayments
//   cashSales            amountPaid of the day's sales (cash sales in full + amounts paid up front on credit sales)
//   cashRefunds          SaleReturn.cashRefund of the day's returns
//   customerPaymentsCash customer payments recorded at the branch that day (not the up-front ones of credit sales)
//   expensesPaid         expenses of the branch dated that day (all assumed paid from the drawer)
//   supplierPayments     supplier payments recorded at the branch that day (incl. the part paid at stock in)
//   salaryPayments       salary payouts from the branch that day (payments[].paidAt; legacy entries skipped)
//   expensesIncluded: true. expectedCash can be negative.
//
// GET /day-close/expected?branchId&date   permission dayClose.view; date default today, never in the future
//   data { branchId, date, timeZone, from, to, expectedCash, breakdown { cashSales, cashRefunds,
//          customerPaymentsCash, expensesPaid, supplierPayments, salaryPayments, expensesPaidCash (= expensesPaid) },
//          expensesIncluded: true, detail { …, expenseCount, supplierPaymentCount, salaryPaymentCount } }
dayCloseRouter.get("/day-close/expected", ...staff("dayClose", "view"), getExpectedCash);

// POST /day-close { branchId, date?, countedCash, note? }   permission dayClose.close
//   date ≤ today (local). Same branch + date twice → 409. Saved record can't be changed.
//   201 data { id, branchId, branchName, date, expectedCash, countedCash, difference (counted − expected),
//              breakdown, expensesIncluded, detail, note, closedBy, closedAt }
dayCloseRouter.post("/day-close", ...staff("dayClose", "close"), postDayClose);

// GET /day-close?branchId&month=YYYY-MM   permission dayClose.view; month default this month
//   data { month, branchId, today, timeZone, closes [...as above...],
//          unclosedDays [{ date, branchId, branchName, saleCount }] }  (days before today with sales and no close)
dayCloseRouter.get("/day-close", ...staff("dayClose", "view"), getDayCloses);

export default dayCloseRouter;
