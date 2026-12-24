import express from "express";
import {
    createSupplier, getSuppliers, getSupplier, updateSupplier, deactivateSupplier, reactivateSupplier,
    getSupplierLedger, paySupplier,
} from "../controller/supplierController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const supplierRouter = express.Router();

const staff = (action) => [
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("suppliers", action),
    branchScope,
];

// Suppliers belong to the organization (every branch buys from them).
// currentBalance = what we owe them (negative = paid in advance). It moves
// only with stock in from the supplier (POST /stock/add with supplierId,
// paidAmount) and supplier payments — each with a SupplierLedger entry.
//
// POST   /suppliers               suppliers.create  { name, phone?, address?, openingBalance? ≥ 0 }
// GET    /suppliers               suppliers.view    ?search&includeInactive=true&page&limit
// GET    /suppliers/:id           suppliers.view
// PUT    /suppliers/:id           suppliers.edit    { name?, phone?, address? }  (balances can't be edited)
// DELETE /suppliers/:id           suppliers.edit    deactivate (soft)
// POST   /suppliers/:id/reactivate suppliers.edit   { confirmDuplicate? }  400 already active; 409 DUPLICATE vs ACTIVE suppliers
// GET    /suppliers/:id/ledger    suppliers.view    ?page&limit  newest first
//   data { supplier, entries [{ type opening|purchase|payment|purchase_reversal (a wrong stock in undone), amount, balanceAfter, branchId, refType, refId, note, createdBy, createdAt }] }
//   ?group=bill: one row per purchase bill, see supplierLedgerByBill
// POST   /suppliers/:id/payments  suppliers.pay     { amount, branchId (owner; staff: own branch), note?, allowAdvance? }
//   Idempotency-Key supported (replay → 200, other details → 409 IDEMPOTENCY_KEY_REUSED). More than owed → 400 unless allowAdvance: true.
//   201 data { entry, currentBalance }
supplierRouter.post("/suppliers", ...staff("create"), createSupplier);
supplierRouter.get("/suppliers", ...staff("view"), getSuppliers);
supplierRouter.get("/suppliers/:id", ...staff("view"), getSupplier);
supplierRouter.put("/suppliers/:id", ...staff("edit"), updateSupplier);
supplierRouter.delete("/suppliers/:id", ...staff("edit"), deactivateSupplier);
supplierRouter.post("/suppliers/:id/reactivate", ...staff("edit"), reactivateSupplier);
supplierRouter.get("/suppliers/:id/ledger", ...staff("view"), getSupplierLedger);
supplierRouter.post("/suppliers/:id/payments", ...staff("pay"), paySupplier);

export default supplierRouter;
