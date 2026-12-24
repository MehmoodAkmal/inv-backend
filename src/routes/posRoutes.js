import express from "express";
import { getCatalog } from "../controller/posController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const posRouter = express.Router();

// GET /api/v1/pos/catalog — permission sales.create
// Query: branchId (owner: required; managers/cashiers: their own branch, another → 403),
//        since (ISO date-time, optional: delta since the last sync)
// data: {
//   branchId, serverTime (send back as `since` next time), since, full,
//   branch { name, address, phone }                    for the receipt; address and phone can be null
//   currency { code, symbol },
//   items [{ id, name, sku, barcode, unit, sellingPrice, categoryId, categoryName, stock }]   active only
//   categories [{ id, name }]                         active, always all
//   customers [{ id, name, phone, balance }]          active customers of the organization
//   deactivated { items, customers, categories } | null   ids deactivated since `since`
// }
// With `since`, items = active items whose record or branch stock changed
// since then; customers = active customers changed since then.
posRouter.get(
    "/pos/catalog",
    authentication,
    authorization("admin", "manager", "cashier"),
    checkPermission("sales", "create"),
    branchScope,
    getCatalog
);

export default posRouter;
