import express from "express";
import {
    getPickerAccounts, getAllAccounts, createAccount, updateAccount, deactivateAccount,
} from "../controller/moneyAccountController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const moneyAccountRouter = express.Router();

const owner = [authentication, authorization("admin"), branchScope];

// Money accounts (General ledger Phase 1): where money goes — each branch's
// cash drawer (made automatically) plus bank / JazzCash / Easypaisa / other
// accounts the owner adds, at a branch or at Head office (branchId null).
//
// GET    /money-accounts?branchId=&purpose=   sales.create (staff: own branch only)
//   data [{ _id, name, moneyKind, branchId, isDrawer }]  active only, drawer first,
//   then the branch's accounts, then Head office ones. No balances.
//   purpose=counter leaves out "Cash with owner" (the Counter chips);
//   purpose=handover gives the day close "Cash handed to" choices: Cash with
//   owner first, the branch's own accounts, Head office accounts, no drawer.
//   No purpose: every usable account, as before.
// GET    /money-accounts/all          owner  every account (inactive too) with
//   { _id, code, name, moneyKind, group, branchId, branchName, last4, isActive, isDrawer, isSystem, createdAt, updatedAt }
// POST   /money-accounts              owner  { name, moneyKind, branchId?|null, last4? }
// PUT    /money-accounts/:id          owner  { name?, last4?, isActive?, branchId?|null }
// DELETE /money-accounts/:id          owner  turn off (soft)
// A system account (a cash drawer, Cash with owner) can be renamed but never turned off or moved (409 BUSINESS_RULE).
moneyAccountRouter.get(
    "/money-accounts",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "create"),
    branchScope,
    getPickerAccounts,
);
moneyAccountRouter.get("/money-accounts/all", ...owner, getAllAccounts);
moneyAccountRouter.post("/money-accounts", ...owner, createAccount);
moneyAccountRouter.put("/money-accounts/:id", ...owner, updateAccount);
moneyAccountRouter.delete("/money-accounts/:id", ...owner, deactivateAccount);

export default moneyAccountRouter;
