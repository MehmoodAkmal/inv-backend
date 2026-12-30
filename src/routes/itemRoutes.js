import express from "express";
import {
    createItem,
    getItems,
    getNextSku,
    updateItem,
    deactivateItem,
    getRepackCheck,
    repackItem,
} from "../controller/itemController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { checkPermission } from "../middleware/checkPermission.js";
import { branchScope } from "../middleware/branchScope.js";

const itemRouter = express.Router();

// POST and PUT /items: pack { name: bag | carton | can | packet, size, price? } ("1 bag = 50 kg", price
// of a whole one, fixed products only: 400 BUSINESS_RULE on pack.price otherwise or below cost), always as a whole;
// null removes it, and so does another unit without a pack. Errors on pack.name, pack.size, pack.price.
itemRouter.get("/items/generate-sku", authentication, authorization("admin", "manager", "cashier"), checkPermission("items", "view"), getNextSku);
itemRouter.post("/items",     authentication, authorization("admin", "manager", "cashier"), checkPermission("items", "create"), branchScope, createItem);
itemRouter.get("/items",      authentication, authorization("admin", "manager", "cashier"), checkPermission("items", "view"), getItems);
itemRouter.put("/items/:id",  authentication, authorization("admin", "manager", "cashier"), checkPermission("items", "edit"), updateItem);
itemRouter.delete("/items/:id", authentication, authorization("admin", "manager", "cashier"), checkPermission("items", "deactivate"), deactivateItem);

// "Sell this loose", owner only (services/repackService.js): moves all stock of a product counted in bags, boxes
// or pieces to another product, 1 old unit = size new ones, at the same value, and switches the old one off.
// GET  /items/:id/repack-check?toItemId&size   both optional; reads only
//   data { item { _id, name, unit, isActive, barcode }, branches [{ branchId, branchName, isActive, quantity, newQuantity?, value }],
//          quantity, newQuantity?, value, canRepack, blockers [{ why, message }] }   newQuantity only with size
// POST /items/:id/repack { toItemId, size, moveBarcode? }   Idempotency-Key required
//   200 { replayed, data { repack { _id, at, size, branches [{ branchId, branchName, quantity, newQuantity, value }], quantity,
//         newQuantity, value }, item { _id, name, unit, isActive }, toItem { _id, name, unit, barcode } } }
//   400 VALIDATION_ERROR | BUSINESS_RULE on toItemId, size or moveBarcode, 404, 409 IDEMPOTENCY_KEY_REUSED,
//   409 REPACK_BLOCKED with why: TRANSFER_ON_WAY | COUNT_OPEN | LOTS_MISSING | NOTHING_TO_MOVE
const owner = [authentication, authorization("admin"), checkPermission("items", "edit")];
itemRouter.get("/items/:id/repack-check", ...owner, getRepackCheck);
itemRouter.post("/items/:id/repack", ...owner, repackItem);

export default itemRouter;
