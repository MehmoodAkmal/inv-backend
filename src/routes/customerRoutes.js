import express from "express";
import {
    createCustomer, getCustomers, updateCustomer, deactivateCustomer, reactivateCustomer,
    lookupShopCustomers, getCustomerToCollect,
} from "../controller/customerController.js";
import { createWriteOff, reverseWriteOff, listWriteOffs, getWriteOff } from "../controller/customerWriteOffController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const customerRouter = express.Router();

customerRouter.post(   "/customers",     authentication, authorization("admin", "manager", "cashier"), checkPermission("customers", "create"),     branchScope, createCustomer);
customerRouter.get(    "/customers",     authentication, authorization("admin", "manager", "cashier"), checkPermission("customers", "view"),       branchScope, getCustomers);
customerRouter.put(    "/customers/:id", authentication, authorization("admin", "manager", "cashier"), checkPermission("customers", "edit"),       branchScope, updateCustomer);
customerRouter.delete( "/customers/:id", authentication, authorization("admin", "manager", "cashier"), checkPermission("customers", "deactivate"), branchScope, deactivateCustomer);
// POST /customers/:id/reactivate { confirmDuplicate? }  customers.deactivate. 400 already active / branch closed; 409 DUPLICATE vs ACTIVE customers.
customerRouter.post(   "/customers/:id/reactivate", authentication, authorization("admin", "manager", "cashier"), checkPermission("customers", "deactivate"), branchScope, reactivateCustomer);

// Collecting from any customer of the shop: payments.record. plans/phase-11-contract.md
// With sharing off (Organization.shareCustomers false) staff only find their own branch's customers.
// GET /customers/lookup?search=  at least 2 letters or 4 digits, else 400 VALIDATION_ERROR (search)
//   data [{ _id, name, phoneLast3, branch { _id, name }, ownBranch, isActive }], at most 20, switched-off ones last;
//   ownBranch rows (for the owner: every row) also have phone and currentBalance.
// GET /customers/:id/collect  the one picked: { _id, name, phoneLast3, branch, ownBranch, isActive, currentBalance, balanceAt }
//   404; 403 CUSTOMERS_NOT_SHARED. A look at another branch's customer is written to the server log.
const collect = [authentication, authorization("admin", "manager", "cashier"), checkPermission("payments", "record"), branchScope];
customerRouter.get("/customers/lookup", ...collect, lookupShopCustomers);
customerRouter.get("/customers/:id/collect", ...collect, getCustomerToCollect);

// Customer write-off (bad debt), owner only. plans/customer-write-off.md
// POST /customers/:id/write-off { amount, reason } + Idempotency-Key (required)
//   201 data { writeOff, currentBalance, replayed:false }; 200 on a replay (replayed:true).
//   400 VALIDATION_ERROR | BUSINESS_RULE (field amount), 404, 409 IDEMPOTENCY_KEY_REUSED
// POST /write-offs/:id/reverse { reason }  200 data { writeOff, currentBalance }
//   404, 409 WRITEOFF_REVERSED | WRITEOFF_ENTRY_MISSING | LEDGER_OPENING_PENDING | LEDGER_PAUSED
// GET /write-offs?from&to&status&customerId&page&limit  data { items, page, limit, total, pages }
// GET /write-offs/:id  data = the write-off
const owner = [authentication, authorization("admin"), branchScope];
customerRouter.post("/customers/:id/write-off", ...owner, createWriteOff);
customerRouter.get("/write-offs", ...owner, listWriteOffs);
customerRouter.post("/write-offs/:id/reverse", ...owner, reverseWriteOff);
customerRouter.get("/write-offs/:id", ...owner, getWriteOff);

export default customerRouter;
