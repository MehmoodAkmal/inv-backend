/**
 * The models whose indexes `npm run migrate:indexes` syncs (see
 * migrateIndexes.js for the history). Kept in its own module, without a DB
 * connection, so tests can check the migration plan on an in-memory DB.
 */
import Expense from "../Schemas/expense.js";
import Stock from "../Schemas/stock.js";
import Customer from "../Schemas/customer.js";
import Branch from "../Schemas/branch.js";
import Employee from "../Schemas/employee.js";
import Permission from "../Schemas/permission.js";
import User from "../Schemas/auth.js";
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
import LoginAttempt from "../Schemas/loginAttempt.js";
import Purchase from "../Schemas/purchase.js";
import RateSheet from "../Schemas/rateSheet.js";

export const INDEX_MODELS = [
    Expense, Stock, Customer, Branch, Employee, Permission, User,
    Item, Sale, LedgerEntry, StockTransfer, StockAdjustment, StockCount, SaleReturn, MonthClose,
    StockBatch, StockMovement, DayClose, Supplier, SupplierLedger, SalaryPayment,
    DayCloseChange, Category, Account, JournalEntry,
    MoneyMovement, ManualJournal, CustomerWriteOff, LoginAttempt, Purchase,
    RateSheet,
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
