import express from "express";
import {
    createPurchase, getPurchase, getPurchaseReverseCheck, getPurchases, reversePurchase,
} from "../controller/purchaseController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const purchaseRouter = express.Router();

// Purchase bills (plans/purchase-bills.md section 3). Staff see and save bills
// of their own branch only. Without suppliers.view, or without the Suppliers
// feature, the supplier and what was paid are left out of every answer.
const staff = [authentication, authorization("admin", "manager", "cashier"), checkPermission("stock", "addPurchase"), branchScope];
const owner = [authentication, authorization("admin"), checkPermission("stock", "addPurchase"), branchScope];

// POST /api/v1/purchases   Idempotency-Key supported
//   { branchId, supplierId?, billNumber?, billDate? "YYYY-MM-DD", note?, paidAmount?, paidFromAccountId?, confirmDuplicate?,
//     lines [{ itemId, quantity, costPrice, sellingPrice?, batchNumber? }] }   1 to 100 lines, each product once
//   or in packs: { itemId, packs, packSize, packCost, sellingPrice?, batchNumber? }, 5 bags of 50 at 7,000.
//   The answer's line then has packs, packName, packSize, packCost next to quantity and costPrice.
//   201 (replay 200) { replayed, data { purchase, supplier { id, name, currentBalance, afterDayClose? } | null } }
//   400 VALIDATION_ERROR | BUSINESS_RULE | PACK_CHANGED (lines.N.packSize), 403 BUSINESS_RULE | FEATURE_NOT_AVAILABLE,
//   409 BILL_ALREADY_ENTERED data.existing | IDEMPOTENCY_KEY_REUSED data.saved; a line's field is "lines.3.quantity"
purchaseRouter.post("/purchases", ...staff, createPurchase);

// GET /api/v1/purchases   ?supplierId&branchId&search&page&limit   newest received first, rows without lines
//   search = start of the bill number, letters and digits only, at least 2 (less = no search)
//   pagination { page, limit, hasMore }
purchaseRouter.get("/purchases", ...staff, getPurchases);

// GET /api/v1/purchases/:id   with `left` and `reversedQuantity` per line
purchaseRouter.get("/purchases/:id", ...staff, getPurchase);

// Undo a whole bill, owner only: takes back what is left of every line.
// GET /api/v1/purchases/:id/reverse-check
//   data { canReverse, why: null | NOTHING_LEFT | ALREADY_REVERSED, value, supplierBalance, paidAmount,
//          lines [{ itemId, name, unit, received, left, sold, takenBack }] }
// POST /api/v1/purchases/:id/reverse { reason }   Idempotency-Key supported
//   200 data { purchase, reversed { lines, value }, notReversed [{ itemId, name, sold }], supplierBalance }
//   400 VALIDATION_ERROR, 404, 409 NOTHING_LEFT | ALREADY_REVERSED | IDEMPOTENCY_KEY_REUSED
purchaseRouter.get("/purchases/:id/reverse-check", ...owner, getPurchaseReverseCheck);
purchaseRouter.post("/purchases/:id/reverse", ...owner, reversePurchase);

export default purchaseRouter;
