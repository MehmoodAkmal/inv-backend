/**
 * One-time index migration for existing databases.
 *
 * Usage:  npm run migrate:indexes
 *
 * Rebuilds the indexes of the models whose index definitions changed in
 * Phase 1 so the database matches the schemas:
 *   - Item: SKU and barcode uniqueness now ignore items without a value
 *   - Sale, LedgerEntry: new Idempotency-Key uniqueness
 *
 * Mongoose's syncIndexes() drops indexes that are no longer in the schema
 * and creates the missing ones. Take a backup before running it on production.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Item from "../Schemas/item.js";
import Sale from "../Schemas/sale.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";

await mongoose.connect(process.env.MONGODB_URI);
for (const model of [Item, Sale, LedgerEntry]) {
    const dropped = await model.syncIndexes();
    console.log(`${model.modelName}: indexes synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
}
await mongoose.disconnect();
