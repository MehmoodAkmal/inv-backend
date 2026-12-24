/**
 * The models whose indexes `npm run migrate:indexes` syncs (see
 * migrateIndexes.js for the history). Kept in its own module, without a DB
 * connection, so tests can check the migration plan on an in-memory DB.
 */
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
import DayCloseChange from "../Schemas/dayCloseChange.js";
import Category from "../Schemas/category.js";
import Account from "../Schemas/account.js";
import JournalEntry from "../Schemas/journalEntry.js";
import MoneyMovement from "../Schemas/moneyMovement.js";
import ManualJournal from "../Schemas/manualJournal.js";
import CustomerWriteOff from "../Schemas/customerWriteOff.js";
import Expense from "../Schemas/expense.js";
import Stock from "../Schemas/stock.js";
import Customer from "../Schemas/customer.js";
import Branch from "../Schemas/branch.js";
import Employee from "../Schemas/employee.js";
import Permission from "../Schemas/permission.js";
import User from "../Schemas/auth.js";

export const INDEX_MODELS = [
    Item, Sale, LedgerEntry, StockTransfer, StockAdjustment, StockCount, SaleReturn, MonthClose,
    StockBatch, StockMovement, DayClose, Supplier, SupplierLedger, SalaryPayment,
    DayCloseChange, Category, Account, JournalEntry,
    MoneyMovement, ManualJournal, CustomerWriteOff,
    Expense, Stock, Customer, Branch, Employee, Permission, User,
];

/** Dry-run plan: what syncIndexes() would create and drop, per model. */
export async function indexPlan(models = INDEX_MODELS) {
    const plan = [];
    for (const model of models) {
        const { toDrop, toCreate } = await model.diffIndexes();
        plan.push({ model: model.modelName, toCreate, toDrop });
    }
    return plan;
}

/**
 * Groups of records that already break a unique index about to be built.
 * Returns { groups, examples: up to 5 lists of record ids }. Only reads.
 */
async function duplicatesOf(model, keys, options) {
    const [found] = await model.collection.aggregate([
        { $match: options.partialFilterExpression ?? {} },
        {
            $group: {
                _id: Object.fromEntries(Object.keys(keys).map((k, i) => [`k${i}`, `$${k}`])),
                ids: { $firstN: { input: "$_id", n: 5 } },
                count: { $sum: 1 },
            },
        },
        { $match: { count: { $gt: 1 } } },
        { $facet: { total: [{ $count: "n" }], examples: [{ $limit: 5 }, { $project: { ids: 1 } }] } },
    ]).toArray();
    return { groups: found?.total[0]?.n ?? 0, examples: (found?.examples ?? []).map((e) => e.ids.map(String)) };
}

/**
 * What the migration will do, per model: { model, create, drop }.
 *   create  [{ keys, unique, where, duplicates }]; duplicates is null for a
 *           normal index, else see duplicatesOf
 *   drop    [{ name, keys, unique }]
 */
export async function migrationPlan(models = INDEX_MODELS) {
    const plan = [];
    for (const model of models) {
        const { toCreate, toDrop } = await model.diffIndexes({ indexOptionsToCreate: true });
        const create = [];
        for (const [keys, options = {}] of toCreate) {
            create.push({
                keys, unique: Boolean(options.unique), where: options.partialFilterExpression ?? null,
                duplicates: options.unique ? await duplicatesOf(model, keys, options) : null,
            });
        }
        const existing = toDrop.length ? await model.collection.indexes() : [];
        const drop = toDrop.map((name) => {
            const index = existing.find((i) => i.name === name);
            return { name, keys: index?.key ?? {}, unique: Boolean(index?.unique) };
        });
        plan.push({ model: model.modelName, create, drop });
    }
    return plan;
}

const isBlocked = (index) => index.duplicates?.groups > 0;

/** True when a unique index of the plan can't be built because of duplicates. */
export const planBlocked = (plan) => plan.some((p) => p.create.some(isBlocked));

/** The plan as lines to print: one block per model, then the totals. */
export function planLines(plan) {
    const lines = [];
    const totals = { create: 0, drop: 0, blocked: 0 };
    for (const { model, create, drop } of plan) {
        if (!create.length && !drop.length) {
            lines.push(`${model}: nothing to do`);
            continue;
        }
        lines.push(`${model}:`);
        for (const index of create) {
            totals.create += 1;
            lines.push(`  CREATE ${JSON.stringify(index.keys)}${index.unique ? " unique" : ""}`
                + (index.where ? ` only where ${JSON.stringify(index.where)}` : ""));
            if (!isBlocked(index)) continue;
            totals.blocked += 1;
            lines.push(`    BLOCKED: ${index.duplicates.groups} group(s) of records have the same values. Record ids:`);
            for (const ids of index.duplicates.examples) lines.push(`      ${ids.join(", ")}`);
        }
        for (const index of drop) {
            totals.drop += 1;
            lines.push(`  DROP   ${index.name} ${JSON.stringify(index.keys)}${index.unique ? " unique" : ""}`);
        }
    }
    lines.push("", `Total: create ${totals.create}, drop ${totals.drop}, blocked ${totals.blocked}`);
    if (totals.blocked) lines.push("Nothing can be migrated until the duplicates above are solved. Nothing was changed.");
    return lines;
}

/**
 * Build and drop indexes. Checked first for every model: with a blocked unique
 * index nothing at all is changed (syncIndexes would drop old indexes first
 * and then fail half way). Returns true when it was applied.
 */
export async function migrateIndexes({ dryRun = false, models = INDEX_MODELS, log = console.log } = {}) {
    const plan = await migrationPlan(models);
    for (const line of planLines(plan)) log(line);
    if (dryRun || planBlocked(plan)) return false;
    for (const model of models) {
        const dropped = await model.syncIndexes();
        log(`${model.modelName}: indexes synced${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`);
    }
    return true;
}
