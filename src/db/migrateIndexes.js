/**
 * Index migration for existing databases.
 *
 * Usage:  npm run migrate:indexes                 (apply)
 *         npm run migrate:indexes -- --dry-run    (only print the plan)
 *
 * Rebuilds the indexes of the models whose index definitions changed so the
 * database matches the schemas:
 *   - Phase 1: Item SKU/barcode uniqueness ignores items without a value;
 *     Sale and LedgerEntry Idempotency-Key uniqueness
 *   - Phase 3A: StockTransfer, SaleReturn (Idempotency-Key uniqueness),
 *     StockAdjustment, StockCount
 *   - Phase 4A: MonthClose (one snapshot per organization, month and branch)
 *     and Item.clientRequestId uniqueness
 *   - Day close Phase 1, Step A ("money out"), three new indexes, nothing dropped:
 *       LedgerEntry    { organizationId, branchId, createdAt: -1 }
 *       SupplierLedger { organizationId, branchId, type, createdAt: -1 }
 *       SalaryPayment  { organizationId, "payments.branchId", "payments.paidAt" }
 *     (SalaryPayment is new to this list; its unique
 *      { organizationId, employeeId, month } index is unchanged and kept.)
 *   - Day close Phase 1, Step C (owner approval), one new index, nothing dropped:
 *       DayClose { organizationId, status } partial { status: "pending" }
 *     (the unique { organizationId, branchId, date } index is unchanged and kept;
 *      Sale.afterDayClose and reviewReasons "day_closed" need no index.)
 *
 * Mongoose's syncIndexes() drops indexes that are no longer in the schema
 * and creates the missing ones. Run with --dry-run first and check that
 * nothing you still need is listed under "drop". Take a backup before
 * running it on production.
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
import SalaryPayment from "../Schemas/salaryPayment.js";

const dryRun = process.argv.includes("--dry-run");

await mongoose.connect(process.env.MONGODB_URI);
for (const model of [
    Item, Sale, LedgerEntry, StockTransfer, StockAdjustment, StockCount, SaleReturn, MonthClose,
    StockBatch, StockMovement, DayClose, Supplier, SupplierLedger, SalaryPayment,
]) {
    if (dryRun) {
        const { toDrop, toCreate } = await model.diffIndexes();
        const create = toCreate.map((spec) => JSON.stringify(spec));
        console.log(`${model.modelName}: create [${create.join(", ")}] drop [${toDrop.join(", ")}]`);
        continue;
    }
    const dropped = await model.syncIndexes();
    console.log(`${model.modelName}: indexes synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
}
await mongoose.disconnect();
