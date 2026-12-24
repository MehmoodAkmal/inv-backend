import express from "express";
import {
    getExpectedCash, postDayClose, getDayCloses, getPendingCloses, approveDayClose, rejectDayClose,
} from "../controller/dayCloseController.js";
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
//   movesIn / movesOut   owner money moves (POST /ledger/moves, not reversed) of that day into / out of the branch drawer
//   expectedCash += movesIn - movesOut
//   paymentsUndone       customer payments undone that day (POST /payments/:entryId/reverse), whenever they were made
//   expectedCash -= paymentsUndone
//   expensesIncluded: true. expectedCash can be negative.
//
// GET /day-close/expected?branchId&date   permission dayClose.view; date default today, never in the future
//   data { branchId, date, timeZone, from, to, expectedCash, breakdown { cashSales, cashRefunds,
//          customerPaymentsCash, expensesPaid, supplierPayments, salaryPayments, movesIn, movesOut, paymentsUndone, expensesPaidCash (= expensesPaid),
//          notInDrawer { sales, customerPayments, refunds, expenses, supplierPayments, salary, paymentsUndone } },
//          expensesIncluded: true, detail { cashSaleCount, creditSaleCount, cashSalesFull, creditSalesUpfront,
//          refundCount, customerPaymentCount, expenseCount, supplierPaymentCount, salaryPaymentCount,
//          moveCount, paymentsUndoneCount, notInDrawerCount } }
//   Money accounts: every figure and every detail count is DRAWER money only (no money account,
//   or the branch drawer's id); money in other accounts (JazzCash, bank, ...) is in
//   breakdown.notInDrawer and counted in detail.notInDrawerCount.
dayCloseRouter.get("/day-close/expected", ...staff("dayClose", "view"), getExpectedCash);

// POST /day-close { branchId, date?, countedCash, note? }   permission dayClose.close
//   date ≤ today (local). Owner's close: status "approved" at once; manager/cashier: "pending".
//   Day already closed → 409 ("<date> is already closed for this branch", or
//   "This day is waiting for the owner's OK" when pending). A sent-back (rejected)
//   day can be closed again: the old figures move to attempts[].
//   openingCash more than Rs 500 away from openingSuggested without a note → 400
//   OPENING_NOTE_REQUIRED, errors { note }. The record keeps openingSuggested (or null).
//   201 data { id, branchId, branchName, date, expectedCash, countedCash, difference (counted − expected),
//              breakdown, expensesIncluded, detail, note, closedBy, closedAt,
//              status, decidedBy, decidedAt, decisionNote, attempts }
dayCloseRouter.post("/day-close", ...staff("dayClose", "close"), postDayClose);

// GET /day-close?branchId&month=YYYY-MM   permission dayClose.view; month default this month
//   data { month, branchId, today, timeZone, closes [...as above..., lateSales { count, cash, notInDrawer },
//          lateChanges { count, cashEffect, items [{ kind, action, amount, cashEffect, before, after,
//                        reason, override, by { id, name }, at }] }],
//   (lateSales: sales made after the day was closed (afterDayClose). cash = their amountPaid that
//    went to the drawer (no moneyAccountId, or the branch drawer's id); notInDrawer = the rest
//    (JazzCash, bank, ...). count covers every late sale.)
//   (lateChanges: money changes to the day after it was closed, from the DayCloseChange log:
//    expenses dated today after today's close, owner overrides of a closed day (with reason).
//    Only rows logged after the close's closedAt (a re-close already counts the older ones).
//    cashEffect is signed: + more cash in the drawer, − less. items oldest first, max 20;
//    before/after { amount, date } on expense edits and deletes, else null.)
//          unclosedDays [{ date, branchId, branchName, saleCount, rejected?, rejectReason? }] }
//   (days before today with sales and no close, plus sent-back days)
//          todayStatus [{ branchId, branchName, saleCount, status: "open"|"pending"|"approved"|"rejected",
//                         closeId, difference, rejectReason }]
//   (only when the month contains today (Karachi), else []: every active branch in scope, plus an
//    inactive branch with sales or a close today; "open" = no close yet; sorted by branchName.
//    Managers and cashiers get their own branch only.)
dayCloseRouter.get("/day-close", ...staff("dayClose", "view"), getDayCloses);

// Owner approval (owner only, all branches).
const owner = [authentication, authorization("admin"), branchScope];

// GET /day-close/pending   data { closes [...as above, oldest day first, max 50], total }
dayCloseRouter.get("/day-close/pending", ...owner, getPendingCloses);

// POST /day-close/:id/approve { note? }   200 data = the close (status "approved")
// POST /day-close/:id/reject  { reason }  200 data = the close (status "rejected", figures kept)
//   Not in the organization → 404; not pending any more → 409.
dayCloseRouter.post("/day-close/:id/approve", ...owner, approveDayClose);
dayCloseRouter.post("/day-close/:id/reject", ...owner, rejectDayClose);

export default dayCloseRouter;
