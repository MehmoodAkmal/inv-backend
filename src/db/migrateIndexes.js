/**
 * One-time index migration for existing databases.
 *
 * Usage:  npm run migrate:indexes
 *
 * Rebuilds the indexes of the models whose index definitions changed in
 * Phase 1 so the database matches the schemas:
 *   - Item: SKU and barcode uniqueness now ignore items without a value
 *   - Sale, LedgerEntry: new Idempotency-Key uniqueness
 * and (Phase 3A) creates the indexes of the new stock-operation collections:
 *   - StockTransfer, SaleReturn (Idempotency-Key uniqueness), StockAdjustment, StockCount
 * and (Phase 4A) the closed-month snapshots:
 *   - MonthClose (one snapshot per organization, month and branch)
 * and the Idempotency-Key uniqueness of new products (Item.clientRequestId).
 *
 * Mongoose's syncIndexes() drops indexes that are no longer in the schema
 * and creates the missing ones. Take a backup before running it on production.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Item from "../Schemas/item.js";
import Sale from "../Schemas/sale.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import StockTransfer from "../Schemas/stockTransfer.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import StockCount from "../Schemas/stockCount.js";
import SaleReturn from "../Schemas/saleReturn.js";
import MonthClose from "../Schemas/monthClose.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import DayClose from "../Schemas/dayClose.js";
import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";

await mongoose.connect(process.env.MONGODB_URI);
for (const model of [
    Item, Sale, LedgerEntry, StockTransfer, StockAdjustment, StockCount, SaleReturn, MonthClose,
    StockBatch, StockMovement, DayClose, Supplier, SupplierLedger,
]) {
    const dropped = await model.syncIndexes();
    console.log(`${model.modelName}: indexes synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
}
await mongoose.disconnect();
