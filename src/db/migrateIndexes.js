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
 *   - Lock closed days, Step 1: new DayCloseChange collection (change log of
 *     closed days), one new index, nothing dropped:
 *       DayCloseChange { organizationId, branchId, date }
 *     (the model list now lives in db/indexModels.js, shared with the tests.)
 *     (the new optional afterDayClose / closedDayReason / closedDayBy fields
 *      on Expense, LedgerEntry, SupplierLedger, SaleReturn and
 *      SalaryPayment.payments[] need no index.)
 *   - Category names (Dec 2026): Category is new to this list.
 *       create  Category { organizationId, nameKey } unique,
 *               partial { nameKey: { $exists: true } }
 *       create  Category { organizationId } (GET /categories by org)
 *       drop    Category organizationId_1_name_1 (old case-sensitive unique)
 *     Run `npm run backfill:category-keys` FIRST (dry run, then real), so
 *     existing categories have nameKey before the new index is built.
 *   - Money accounts (General ledger Phase 1, Dec 2026): new Account
 *     collection, Account is new to this list. Three new indexes, nothing
 *     dropped:
 *       Account { organizationId, code } unique
 *       Account { organizationId, systemKey } unique,
 *               partial { systemKey: { $exists: true } }
 *       Account { organizationId, isMoney, branchId }
 *     (the new optional moneyAccountId / moneyAccountFallback /
 *      paidFromAccountId / refundAccountId fields on Sale, LedgerEntry,
 *      SupplierLedger, StockBatch, Expense, SalaryPayment.payments[] and
 *      SaleReturn need no index.)
 *     Run this BEFORE `npm run backfill:money-accounts`, so the unique
 *     systemKey index exists when the drawers are written.
 *   - Journal (General ledger Phase 2a, Dec 2026): new JournalEntry
 *     collection, JournalEntry is new to this list. Five new indexes,
 *     nothing dropped:
 *       JournalEntry { organizationId, postingKey } unique
 *       JournalEntry { organizationId, date }
 *       JournalEntry { organizationId, lines.accountId, date, _id }
 *       JournalEntry { organizationId, sourceId }
 *       JournalEntry { organizationId, reversalOf } unique,
 *                    partial { reversalOf: { $exists: true } }
 *     (Organization.ledger is a new optional field and needs no index.)
 *   - Money movements (General ledger Phase 5a, Dec 2026): new MoneyMovement
 *     collection, MoneyMovement is new to this list. Four new indexes,
 *     nothing dropped:
 *       MoneyMovement { organizationId, idempotencyKey } unique
 *       MoneyMovement { organizationId, day: -1, _id: -1 }
 *       MoneyMovement { organizationId, fromBranchId, day }
 *       MoneyMovement { organizationId, toBranchId, day }
 *     No backfill. Run --dry-run first; it should list only these.
 *   - Manual journals (General ledger Phase 6a, Dec 2026): new ManualJournal
 *     collection, ManualJournal is new to this list. Two new indexes,
 *     nothing dropped:
 *       ManualJournal { organizationId, idempotencyKey } unique
 *       ManualJournal { organizationId, day: -1, _id: -1 }
 *     (the new manual_journal sourceType and the fixed_assets / accruals
 *      account groups are enum-only and need no index or backfill.)
 *     No backfill. Run --dry-run first; it should list only these.
 *   - Nothing recorded twice (Phase 6, Dec 2026): two new indexes, nothing
 *     dropped:
 *       Expense         { organizationId, clientRequestId } unique,
 *                       partial { clientRequestId: { $type: "string" } }
 *       StockAdjustment { organizationId, clientRequestId } unique, same partial
 *     No backfill: old records have no clientRequestId and stay outside.
 *     Expense, Stock, Customer, Branch, Employee, Permission and User are new
 *     to this list. Their existing indexes are unchanged, so apart from the
 *     Expense one above they should show "nothing to do".
 *   - Customer write-off (Dec 2026): new CustomerWriteOff collection,
 *     CustomerWriteOff is new to this list. Three new indexes, nothing dropped:
 *       CustomerWriteOff { organizationId, idempotencyKey } unique
 *       CustomerWriteOff { organizationId, customerId, _id: -1 }
 *       CustomerWriteOff { organizationId, createdAt: -1, _id: -1 }
 *     (the new LedgerEntry types writeoff / writeoff_reversal, the
 *      referenceWriteOffId field and the customer_writeoff sourceType are
 *      enum/field-only and need no index or backfill.)
 *     No backfill. Run --dry-run first; it should list only these.
 *   - Safer sign-in (Dec 2026): new LoginAttempt collection, LoginAttempt is
 *     new to this list. One new index, nothing dropped:
 *       LoginAttempt { expiresAt } expires at that time (removes old counters)
 *     (one document per key comes from _id, so the sign-in limits are already
 *      right before this runs; without it old counters are only not removed.)
 *     No backfill. Run --dry-run first; it should list only this.
 *   - Purchase bills (Phase 13, Dec 2026): new Purchase collection, Purchase is
 *     new to this list. Four new indexes, nothing dropped:
 *       Purchase { organizationId, clientRequestId } unique,
 *                partial { clientRequestId: { $type: "string" } }
 *       Purchase { organizationId, billNumberKey, supplierId }
 *                partial { billNumberKey: { $type: "string" } }
 *       Purchase { organizationId, createdAt: -1, branchId }
 *       Purchase { organizationId, supplierId, createdAt: -1 }
 *     (the new optional purchaseId fields on StockBatch and SupplierLedger need
 *      no index.)
 *     No backfill: older stock in has no bill. Run --dry-run first; it should
 *     list only these. Run it BEFORE the backend goes live.
 *   - Daily rates (Dec 2026): new RateSheet collection, RateSheet is new to this
 *     list. Two new indexes, nothing dropped:
 *       RateSheet { organizationId, createdAt: -1 }
 *       Item      { organizationId, name } partial { dailyRate: true }
 *     (the new optional Item fields dailyRate and rateDay have no default:
 *      without them a product has a fixed price.)
 *     No backfill. Run --dry-run first; it should list only these, plus those of
 *     an earlier release that was not migrated yet. Without them the feature is
 *     right, only slower.
 *
 * Mongoose's syncIndexes() drops indexes that are no longer in the schema
 * and creates the missing ones. Run with --dry-run first and check that
 * nothing you still need is listed as DROP. Before it changes anything it
 * looks for duplicates that would stop a unique index (BLOCKED); with one of
 * those the real run changes nothing and ends with an error code. Take a
 * backup before running it on production.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { migrateIndexes } from "./migrationPlan.js";

const dryRun = process.argv.includes("--dry-run");

// Without these, connecting alone starts building every collection and index in
// the background: the dry run would change the database, and a real run would
// change it before the duplicate check.
await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
try {
    const applied = await migrateIndexes({ dryRun });
    if (!dryRun && !applied) process.exitCode = 1;
} finally {
    await mongoose.disconnect();
}
