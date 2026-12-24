import express from "express";
import { getCatalog } from "../controller/posController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { branchScope } from "../middleware/branchScope.js";
import { checkPermission } from "../middleware/checkPermission.js";

const posRouter = express.Router();

// GET /api/v1/pos/catalog — permission sales.create
// Query: branchId (owner: required; managers/cashiers: their own branch, another → 403),
//        since (ISO date-time, optional: delta since the last sync),
//        customers=short (apps from Phase 11 on; the answer then has customersForm "short")
// data: {
//   branchId, serverTime (send back as `since` next time), since, full,
//   branch { name, address, phone }                    for the receipt; address and phone can be null
//   currency { code, symbol },
//   items [{ id, name, sku, barcode, unit, sellingPrice, categoryId, categoryName, stock }]   active only
//   categories [{ id, name }]                         active, always all
//   customers [{ id, name, phone, balance }]          active customers of the organization; with
//     customers=short those of other branches are { _id, id, name, phoneLast3, otherBranch: true, balanceHidden: true }.
//     Other branches' customers are left out when the shop does not share customers, and for
//     older apps from OLD_CATALOG_UNTIL on (services/posCatalogService.js).
//   deactivated { items, customers, categories } | null   ids to remove from the saved copy: deactivated
//     since `since`, and customers this branch no longer gets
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
