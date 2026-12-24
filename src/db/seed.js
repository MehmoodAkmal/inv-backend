/**
 * Seed script — Ali Traders demo data
 *
 * Usage:  node src/db/seed.js
 * Add to package.json scripts:  "seed": "node src/db/seed.js"
 *
 * Safe to re-run: clears all seeded collections first
 * (preserves any existing superAdmin user).
 */

import mongoose from "mongoose";
import "dotenv/config";

// ── Model imports ──────────────────────────────────────────────────────────
import Organization  from "../Schemas/organization.js";
import User          from "../Schemas/auth.js";
import Branch        from "../Schemas/branch.js";
import Category      from "../Schemas/category.js";
import Item          from "../Schemas/item.js";
import Stock         from "../Schemas/stock.js";
import StockMovement from "../Schemas/stockMovement.js";
import Customer      from "../Schemas/customer.js";
import Sale          from "../Schemas/sale.js";
import LedgerEntry   from "../Schemas/ledgerEntry.js";
import Expense       from "../Schemas/expense.js";
import Employee      from "../Schemas/employee.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import Supplier      from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import DayClose      from "../Schemas/dayClose.js";
import DayCloseChange from "../Schemas/dayCloseChange.js";
import { categoryNameKey } from "../utils/categoryName.js";
import { closeDay, expectedCash } from "../services/dayCloseService.js";
import { addDays, addMonthsToFirst, localMidnight, todayLocal } from "../utils/period.js";

// ── Helpers ────────────────────────────────────────────────────────────────
const r2   = (n) => Math.round(n * 100) / 100;
const HOUR = 3_600_000;

// Fixed-seed generator, so two runs on the same day give the same figures.
let rngState = 20260701;
function random() {
    rngState = (rngState * 48271) % 2147483647;
    return rngState / 2147483647;
}
const randInt = (min, max) => min + Math.floor(random() * (max - min + 1));
const pick    = (arr) => arr[Math.floor(random() * arr.length)];

// All dates below are business (Pakistan) calendar days, "YYYY-MM-DD".
const NOW   = new Date();
const TODAY = todayLocal(NOW);
/** Two whole months of history before the current month. */
const HISTORY_START = addMonthsToFirst(TODAY, -2);

/** An instant `hour` hours into the business day `date`, never in the future. */
function at(date, hour) {
    const t = localMidnight(date).getTime() + hour * HOUR;
    return new Date(Math.min(t, NOW.getTime()));
}

/** A random time in shop hours; early in the morning, today's sales fall before now. */
function shopTime(date) {
    const midnight = localMidnight(date).getTime();
    let from = midnight + 9 * HOUR;
    let to = midnight + 20 * HOUR;
    if (date === TODAY) {
        to = Math.min(to, NOW.getTime());
        if (to <= from) from = midnight;
    }
    return new Date(from + Math.floor(random() * (to - from)));
}

// ── Main ───────────────────────────────────────────────────────────────────
/**
 * Safety guard. This script DELETES all business data in the target database,
 * so it never picks a database by default:
 *   - the target must be given in MONGODB_URI (MONGO_URI is still accepted)
 *   - it must be passed --yes to run at all
 *   - a non-local host (e.g. Atlas) also needs --allow-remote
 *
 *   MONGODB_URI=mongodb://127.0.0.1:27018/inventory_demo npm run seed -- --yes
 */
function resolveTarget() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("❌  Set MONGODB_URI to the database to seed. Nothing was changed.");
        process.exit(1);
    }

    // Show host and database only, never the credentials
    const match = uri.match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)\/?([^?]*)/);
    const host = match?.[1] ?? "unknown host";
    const dbName = match?.[2] || "(default database)";
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(,|$)/.test(host);

    console.log(`\n🎯  Target: ${host} / ${dbName}`);
    console.log("⚠️   This deletes ALL organizations, users (except superAdmin), branches, items, stock,");
    console.log("    sales, customers, ledgers, suppliers, expenses, payroll and day closes in that database.\n");

    if (!process.argv.includes("--yes")) {
        console.error("❌  Not run. Re-run with --yes if this is the right database:  npm run seed -- --yes");
        process.exit(1);
    }
    if (!isLocal && !process.argv.includes("--allow-remote")) {
        console.error("❌  Not run: the target is not on this computer. Add --allow-remote only if you are sure.");
        process.exit(1);
    }
    return uri;
}

async function seed() {
    const uri = resolveTarget();
    console.log("🌱  Connecting …");
    await mongoose.connect(uri);
    console.log("✅  Connected.\n");

    // ── 1. Clear collections (keep superAdmin) ─────────────────────────────
    console.log("🗑   Clearing existing seed data …");
    // StockMovement and LedgerEntry have immutability guards on update/delete
    // query middleware — use deleteMany on the underlying collection directly
    // to bypass Mongoose middleware.
    await mongoose.connection.collection("stockmovements").deleteMany({});
    await mongoose.connection.collection("ledgerentries").deleteMany({});
    // Lots and the Phase 3 stock records go too, or they would point at deleted items
    for (const name of ["stockbatches", "stocktransfers", "stockadjustments", "stockcounts", "salereturns", "purchases"]) {
        await mongoose.connection.collection(name).deleteMany({});
    }
    // Immutable models as well: clear through the raw collection
    for (const model of [DayClose, DayCloseChange, SupplierLedger, Supplier]) {
        await model.collection.deleteMany({});
    }

    await Sale.deleteMany({});
    await Stock.deleteMany({});
    await Customer.deleteMany({});
    await Item.deleteMany({});
    await Category.deleteMany({});
    await Employee.deleteMany({});
    await SalaryPayment.deleteMany({});
    await Expense.deleteMany({});
    await Branch.deleteMany({});
    // Delete non-superAdmin users then the org
    await User.deleteMany({ role: { $ne: "superAdmin" } });
    await Organization.deleteMany({});
    console.log("✅  Collections cleared.\n");

    // ── 2. Organization ────────────────────────────────────────────────────
    const org = await Organization.create({
        name:             "Ali Traders",
        subscriptionPlan: "free",
        maxBranches:      5,
    });
    const orgId = org._id;

    // ── 3. Admin user ──────────────────────────────────────────────────────
    const admin = new User({
        firstName:      "Ali",
        lastName:       "Khan",
        email:          "ali@alitraders.com",
        password:       "password123",   // pre-save hook will hash this
        role:           "admin",
        organizationId: orgId,
        branchId:       null,
    });
    await admin.save();
    const adminId = admin._id;

    // ── 4. Branches ────────────────────────────────────────────────────────
    const [lahore, multan, faisalabad] = await Branch.insertMany([
        { organizationId: orgId, name: "Lahore Branch",     address: "Main Market, Lahore" },
        { organizationId: orgId, name: "Multan Branch",     address: "Hussain Agahi, Multan" },
        { organizationId: orgId, name: "Faisalabad Branch", address: "D-Ground, Faisalabad" },
    ]);
    const branches = [lahore, multan, faisalabad];

    // ── 5. Staff users (cashier per branch) ───────────────────────────────
    const cashierLahore = new User({
        firstName: "Bilal", lastName: "Ahmed",
        email: "bilal@alitraders.com", password: "password123",
        role: "cashier", organizationId: orgId, branchId: lahore._id,
    });
    const cashierMultan = new User({
        firstName: "Sajid", lastName: "Hussain",
        email: "sajid@alitraders.com", password: "password123",
        role: "cashier", organizationId: orgId, branchId: multan._id,
    });
    await cashierLahore.save();
    await cashierMultan.save();

    // ── 6. Categories ──────────────────────────────────────────────────────
    // nameKey is set explicitly (the schema's pre("validate") hook would set it
    // too, since insertMany validates each document).
    const [catSeeds, catFert, catPest] = await Category.insertMany(
        ["Seeds", "Fertilizer", "Pesticides"].map((name) => ({
            organizationId: orgId, name, nameKey: categoryNameKey(name),
        })),
    );

    // ── 7. Items ───────────────────────────────────────────────────────────
    const itemDefs = [
        // Seeds
        { categoryId: catSeeds._id, name: "Hybrid Maize Seed 1kg",     sku: "SEED-001", unit: "kg",  costPrice: 850,  sellingPrice: 1020, reorderLevel: 20 },
        { categoryId: catSeeds._id, name: "Wheat Seed Premium 40kg",   sku: "SEED-002", unit: "bag", costPrice: 2200, sellingPrice: 2600, reorderLevel: 10 },
        { categoryId: catSeeds._id, name: "Cotton Seed BT 1kg",        sku: "SEED-003", unit: "kg",  costPrice: 1100, sellingPrice: 1320, reorderLevel: 15 },
        { categoryId: catSeeds._id, name: "Rice Seed Basmati 40kg",    sku: "SEED-004", unit: "bag", costPrice: 3200, sellingPrice: 3800, reorderLevel: 8  },
        // Fertilizer
        { categoryId: catFert._id,  name: "DAP Fertilizer 50kg Bag",   sku: "FERT-001", unit: "bag", costPrice: 7500, sellingPrice: 8800, reorderLevel: 12 },
        { categoryId: catFert._id,  name: "Urea Fertilizer 50kg Bag",  sku: "FERT-002", unit: "bag", costPrice: 4200, sellingPrice: 4900, reorderLevel: 15 },
        { categoryId: catFert._id,  name: "NPK Fertilizer 25kg",       sku: "FERT-003", unit: "bag", costPrice: 3800, sellingPrice: 4500, reorderLevel: 10 },
        // Pesticides
        { categoryId: catPest._id,  name: "Pesticide Spray 1L",        sku: "PEST-001", unit: "litre", costPrice: 1800, sellingPrice: 2200, reorderLevel: 10 },
        { categoryId: catPest._id,  name: "Fungicide Powder 500g",     sku: "PEST-002", unit: "piece", costPrice: 950,  sellingPrice: 1150, reorderLevel: 8  },
    ];

    const items = await Item.insertMany(
        itemDefs.map((d) => ({ ...d, organizationId: orgId }))
    );

    // ── 8. Customers ───────────────────────────────────────────────────────
    const customerDefs = [
        { branchId: lahore._id,     name: "Tariq Farms",        phone: "0300-1111111", openingBalance: 15000 },
        { branchId: lahore._id,     name: "Iqbal Brothers",     phone: "0301-2222222", openingBalance: 0 },
        { branchId: multan._id,     name: "Ghulam Agriculture", phone: "0302-3333333", openingBalance: 8500 },
        { branchId: multan._id,     name: "Nawaz Seed Store",   phone: "0303-4444444", openingBalance: 0 },
        { branchId: faisalabad._id, name: "Chaudhry Farms",     phone: "0304-5555555", openingBalance: 5000 },
        { branchId: faisalabad._id, name: "Rehman Zamindar",    phone: "0305-6666666", openingBalance: 0 },
    ];

    const customers = await Customer.insertMany(
        customerDefs.map((d) => ({
            ...d,
            organizationId: orgId,
            currentBalance: d.openingBalance,  // start = opening balance
        }))
    );

    // ── 9. Plan the sales (every branch, every day up to today) ────────────
    // Sized so each branch earns well over its rent, bills and salaries, in the
    // current month (from its first days on) and over the whole history.
    const salesPerDay = [7, 5, 6];          // Lahore, Multan, Faisalabad
    const cashierOf   = [cashierLahore._id, cashierMultan._id, adminId];

    const days = [];
    for (let d = HISTORY_START; d <= TODAY; d = addDays(d, 1)) days.push(d);

    const plannedSales = [];
    const sold = branches.map(() => items.map(() => 0));
    days.forEach((date) => {
        branches.forEach((branch, bi) => {
            const own = customers.filter((c) => String(c.branchId) === String(branch._id));
            for (let n = 0; n < salesPerDay[bi]; n++) {
                const chosen = new Set();
                const lineCount = randInt(1, 3);
                while (chosen.size < lineCount) chosen.add(randInt(0, items.length - 1));
                const lines = [...chosen].map((ii) => ({ ii, qty: randInt(1, 5) }));
                lines.forEach((l) => { sold[bi][l.ii] += l.qty; });
                // One sale in every seven or so is on udhaar
                const customer = random() < 0.15 ? pick(own) : null;
                plannedSales.push({ bi, branch, date, at: shopTime(date), lines, customer });
            }
        });
    });
    plannedSales.sort((a, b) => a.at - b.at);

    // ── 10. Stock + opening StockMovements ─────────────────────────────────
    // What is on the shelf today. Values at or below the reorder level show as low stock.
    const stockNow = [
        //  0   1   2   3   4   5   6   7   8
        [45, 25, 30, 18,  9, 35, 22, 18,  6],   // Lahore: items 4, 8 low
        [28,  5, 24,  3, 22, 26, 19,  4, 17],   // Multan: items 1, 3, 7 low
        [30, 20, 11, 12, 27, 28,  7, 22, 16],   // Faisalabad: items 2, 6 low
    ];
    const initialQty = stockNow.map((row, bi) => row.map((qty, ii) => qty + sold[bi][ii]));
    const openingAt = at(addDays(HISTORY_START, -1), 10);

    const stockMap = initialQty.map((row) => [...row]);   // running quantity
    const stockMoves = [];
    for (let bi = 0; bi < branches.length; bi++) {
        for (let ii = 0; ii < items.length; ii++) {
            stockMoves.push({
                organizationId:   orgId,
                branchId:         branches[bi]._id,
                itemId:           items[ii]._id,
                type:             "purchase",
                quantity:         initialQty[bi][ii],
                previousQuantity: 0,
                newQuantity:      initialQty[bi][ii],
                refId:            null,
                note:             "Opening stock — seed",
                createdBy:        adminId,
                createdAt:        openingAt,
                updatedAt:        openingAt,
            });
        }
    }

    // ── 11. Sales + StockMovements + LedgerEntries ─────────────────────────
    const saleDocs = [];
    const ledgerEntries = [];
    const customerBalance = {};
    customers.forEach((c) => { customerBalance[c._id.toString()] = c.currentBalance; });
    const lastPaid = {};

    const ledger = (customer, branchId, type, amount, when, extra = {}) => {
        const id = customer._id.toString();
        customerBalance[id] = r2(customerBalance[id] + (type === "sale" ? amount : -amount));
        ledgerEntries.push({
            organizationId: orgId,
            branchId,
            customerId:     customer._id,
            type,
            amount,
            balanceAfter:   customerBalance[id],
            referenceSaleId: null,
            note:           null,
            createdBy:      adminId,
            createdAt:      when,
            updatedAt:      when,
            ...extra,
        });
    };

    for (const plan of plannedSales) {
        const { bi, branch, customer } = plan;
        const saleId = new mongoose.Types.ObjectId();
        const saleItems = plan.lines.map(({ ii, qty }) => ({
            _id:             new mongoose.Types.ObjectId(),
            itemId:          items[ii]._id,
            itemName:        items[ii].name,
            quantity:        qty,
            sellingPrice:    items[ii].sellingPrice,
            costPriceAtSale: items[ii].costPrice,
            lineTotal:       r2(qty * items[ii].sellingPrice),
        }));
        const totalAmount = r2(saleItems.reduce((s, l) => s + l.lineTotal, 0));  // no discount
        // Udhaar: some pay part now, rounded to 500
        const amountPaid = !customer ? totalAmount
            : random() < 0.4 ? Math.floor(totalAmount / 1000) * 500 : 0;

        // A customer who owes money clears most of it about once a week
        if (customer) {
            const id = customer._id.toString();
            const owed = customerBalance[id];
            if (owed > 5000 && plan.at - (lastPaid[id] ?? 0) > 6 * 24 * HOUR) {
                ledger(customer, branch._id, "payment", Math.floor(owed * 0.85 / 500) * 500,
                    new Date(plan.at.getTime() - 60_000));
                lastPaid[id] = plan.at;
            }
        }

        saleDocs.push({
            _id:            saleId,
            organizationId: orgId,
            branchId:       branch._id,
            customerId:     customer?._id ?? null,
            paymentType:    customer ? "credit" : "cash",
            items:          saleItems,
            subtotal:       totalAmount,
            discount:       0,
            totalAmount,
            amountPaid,
            balanceDue:     r2(totalAmount - amountPaid),
            createdBy:      cashierOf[bi],
            note:           null,
            createdAt:      plan.at,
            updatedAt:      plan.at,
        });

        for (const { ii, qty } of plan.lines) {
            const previousQty = stockMap[bi][ii];
            stockMap[bi][ii] = previousQty - qty;
            stockMoves.push({
                organizationId:   orgId,
                branchId:         branch._id,
                itemId:           items[ii]._id,
                type:             "sale",
                quantity:         qty,
                previousQuantity: previousQty,
                newQuantity:      previousQty - qty,
                refId:            saleId,
                note:             null,
                createdBy:        cashierOf[bi],
                createdAt:        plan.at,
                updatedAt:        plan.at,
            });
        }

        if (customer) {
            ledger(customer, branch._id, "sale", totalAmount, plan.at, { referenceSaleId: saleId });
            if (amountPaid > 0) {
                ledger(customer, branch._id, "payment", amountPaid, plan.at,
                    { referenceSaleId: saleId, note: "Partial payment at time of sale", atSale: true });
            }
        }
    }

    // Native driver: keeps our createdAt and skips the immutability hooks
    await mongoose.connection.collection("sales").insertMany(saleDocs);
    await mongoose.connection.collection("stockmovements").insertMany(stockMoves);
    await mongoose.connection.collection("ledgerentries").insertMany(ledgerEntries);

    // Sync Customer.currentBalance with in-memory final balances
    for (const cust of customers) {
        const finalBalance = customerBalance[cust._id.toString()];
        await Customer.updateOne({ _id: cust._id }, { $set: { currentBalance: finalBalance } });
    }

    // ── 11b. Stock documents and opening lots ──────────────────────────────
    // One lot per item per branch holding what is left after the seeded sales,
    // at the item's cost, so the stock screens show lots and sales/transfers
    // take cost from a real lot instead of creating an opening lot on the fly.
    const stockDocs = [];
    const lotDocs = [];
    for (let bi = 0; bi < branches.length; bi++) {
        for (let ii = 0; ii < items.length; ii++) {
            const base = { organizationId: orgId, branchId: branches[bi]._id, itemId: items[ii]._id };
            stockDocs.push({ ...base, quantity: stockMap[bi][ii] });
            lotDocs.push({
                ...base,
                batchNumber:       `OPENING-SEED-${bi + 1}-${ii + 1}`,
                costPrice:         items[ii].costPrice,
                initialQuantity:   initialQty[bi][ii],
                remainingQuantity: stockMap[bi][ii],
                status:            stockMap[bi][ii] > 0 ? "active" : "depleted",
                note:              "Opening stock — seed",
                createdBy:         adminId,
                createdAt:         openingAt,
                updatedAt:         openingAt,
            });
        }
    }
    await Stock.insertMany(stockDocs);
    await mongoose.connection.collection("stockbatches").insertMany(lotDocs);
    console.log(`✅  ${lotDocs.length} opening lots created.\n`);

    // ── 12. Expenses ───────────────────────────────────────────────────────
    // Every month of the history; dates still to come are left out.
    const months = [0, 1, 2].map((n) => addMonthsToFirst(HISTORY_START, n));
    const dayOfMonth = (first, day) => addDays(first, day - 1);
    const rents = [35000, 28000, 22000];
    const monthlyExpenses = (bi, name) => [
        { day: 5,  category: "rent",      amount: rents[bi], description: `Monthly shop rent — ${name}` },
        { day: 6,  category: "transport", amount: 2200 + bi * 450, description: "Delivery van fuel" },
        { day: 9,  category: "supplies",  amount: 1800,      description: "Packing material" },
        { day: 12, category: "utilities", amount: 4500 - bi * 350, description: "Electricity + water" },
        { day: 18, category: "transport", amount: 3100,      description: "Goods delivery charges" },
        { day: 21, category: "misc",      amount: 1500,      description: "Miscellaneous shop expenses" },
    ];

    const expenseDocs = [];
    for (const first of months) {
        branches.forEach((branch, bi) => {
            for (const { day, ...e } of monthlyExpenses(bi, branch.name.replace(" Branch", ""))) {
                const date = dayOfMonth(first, day);
                if (date > TODAY) continue;
                expenseDocs.push({ ...e, organizationId: orgId, branchId: branch._id, date: at(date, 11), createdBy: adminId });
            }
        });
    }
    await Expense.insertMany(expenseDocs);

    // ── 13. Employees ──────────────────────────────────────────────────────
    const employeeDefs = [
        { branch: lahore,     name: "Rashid Ali",      designation: "Sales Staff",  phone: "0311-1000001", monthlySalary: 25000 },
        { branch: lahore,     name: "Asif Raza",       designation: "Helper",       phone: "0311-1000002", monthlySalary: 18000 },
        { branch: multan,     name: "Kamran Shabbir",  designation: "Sales Staff",  phone: "0322-2000001", monthlySalary: 22000 },
        { branch: multan,     name: "Nadeem Iqbal",    designation: "Driver",       phone: "0322-2000002", monthlySalary: 20000 },
        { branch: faisalabad, name: "Imran Butt",      designation: "Sales Staff",  phone: "0333-3000001", monthlySalary: 23000 },
        { branch: faisalabad, name: "Zubair Ahmed",    designation: "Storekeeper",  phone: "0333-3000002", monthlySalary: 19000 },
    ];

    const employees = await Employee.insertMany(
        employeeDefs.map((d) => ({
            organizationId: orgId,
            branchId:       d.branch._id,
            name:           d.name,
            designation:    d.designation,
            phone:          d.phone,
            monthlySalary:  d.monthlySalary,
        }))
    );

    // ── 14. Salary Payments (paid on the 20th of each month) ───────────────
    // One payout per record, from the employee's branch, so the day close
    // subtracts it on the day it was paid.
    const salaryPaymentDocs = [];
    for (const first of months) {
        const payDay = dayOfMonth(first, 20);
        if (payDay > TODAY) continue;
        const paidOn = at(payDay, 17);
        for (const emp of employees) {
            salaryPaymentDocs.push({
                organizationId: orgId,
                branchId:       emp.branchId,
                employeeId:     emp._id,
                month:          first.slice(0, 7),
                amount:         emp.monthlySalary,
                paidOn,
                status:         "paid",
                note:           null,
                createdBy:      adminId,
                payments: [{
                    amount:    emp.monthlySalary,
                    paidAt:    paidOn,
                    branchId:  emp.branchId,
                    createdBy: adminId,
                    note:      null,
                }],
            });
        }
    }
    await SalaryPayment.insertMany(salaryPaymentDocs);

    // ── 15. Suppliers (money to pay) ───────────────────────────────────────
    const supplierDefs = [
        { name: "Punjab Seed Corporation", phone: "0300-7000001", address: "Lahore",     opening: 185000, paid: 40000, branch: lahore },
        { name: "Fauji Fertilizer Dealer", phone: "0300-7000002", address: "Multan",     opening: 320000, paid: 45000, branch: multan },
        { name: "Green Crop Chemicals",    phone: "0300-7000003", address: "Faisalabad", opening: 96000,  paid: 30000, branch: faisalabad },
    ];
    const paidAt = at(addDays(TODAY, -8), 15);
    for (const d of supplierDefs) {
        const balance = d.opening - d.paid;
        const supplier = await Supplier.create({
            organizationId: orgId, name: d.name, phone: d.phone, address: d.address,
            openingBalance: d.opening, currentBalance: balance,
        });
        const base = { organizationId: orgId, supplierId: supplier._id, createdBy: adminId };
        await SupplierLedger.collection.insertMany([
            { ...base, branchId: null, type: "opening", amount: d.opening, balanceAfter: d.opening,
                note: "Opening balance", createdAt: openingAt, updatedAt: openingAt },
            { ...base, branchId: d.branch._id, type: "payment", amount: d.paid, balanceAfter: balance,
                note: "Cash payment", createdAt: paidAt, updatedAt: paidAt },
        ]);
    }

    // ── 16. Day closes ─────────────────────────────────────────────────────
    // Every past day is closed except two, so "not closed yet" has something
    // to show. Today stays open. Uses the real Close the day service.
    const notClosed = new Set([
        `${multan._id}|${addDays(TODAY, -1)}`,
        `${faisalabad._id}|${addDays(TODAY, -3)}`,
    ]);
    const float = 50000;   // left in the drawer every night; covers rent and salary days
    console.log("🧾  Closing past days …");
    for (const branch of branches) {
        for (const date of days) {
            if (date === TODAY || notClosed.has(`${branch._id}|${date}`)) continue;
            const { expectedCash: net } = await expectedCash({ organizationId: orgId, branchId: branch._id, date });
            const counted = r2(float + net);
            const close = await closeDay({
                organizationId: orgId, branchId: branch._id, date,
                openingCash: float, countedCash: counted, leftInDrawer: Math.min(float, counted),
                userId: adminId, role: "admin",
            });
            const closedAt = at(date, 21);
            await DayClose.collection.updateOne(
                { _id: new mongoose.Types.ObjectId(close.id) },
                { $set: { closedAt, decidedAt: closedAt, createdAt: closedAt, updatedAt: closedAt } },
            );
        }
    }

    // ── Summary ────────────────────────────────────────────────────────────
    const [
        orgCount, branchCount, userCount, categoryCount, itemCount,
        stockCount, movCount, customerCount, saleCount,
        ledgerCount, expenseCount, employeeCount, salaryCount,
    ] = await Promise.all([
        Organization.countDocuments(),
        Branch.countDocuments(),
        User.countDocuments({ role: { $ne: "superAdmin" } }),
        Category.countDocuments(),
        Item.countDocuments(),
        Stock.countDocuments(),
        mongoose.connection.collection("stockmovements").countDocuments(),
        Customer.countDocuments(),
        mongoose.connection.collection("sales").countDocuments(),
        mongoose.connection.collection("ledgerentries").countDocuments(),
        Expense.countDocuments(),
        Employee.countDocuments(),
        SalaryPayment.countDocuments(),
    ]);

    console.log("═══════════════════════════════════════════════════");
    console.log("  ✅  Seed complete — Ali Traders demo data");
    console.log("═══════════════════════════════════════════════════");
    console.log(`  Organizations   : ${orgCount}`);
    console.log(`  Branches        : ${branchCount}`);
    console.log(`  Users (non-SA)  : ${userCount}`);
    console.log(`  Categories      : ${categoryCount}`);
    console.log(`  Items           : ${itemCount}`);
    console.log(`  Stock docs      : ${stockCount}`);
    console.log(`  Stock movements : ${movCount}`);
    console.log(`  Customers       : ${customerCount}`);
    console.log(`  Sales           : ${saleCount}`);
    console.log(`  Ledger entries  : ${ledgerCount}`);
    console.log(`  Expenses        : ${expenseCount}`);
    console.log(`  Employees       : ${employeeCount}`);
    console.log(`  Salary payments : ${salaryCount}`);
    console.log("───────────────────────────────────────────────────");
    console.log("  🔑  Login credentials");
    console.log("  Admin   : ali@alitraders.com  / password123");
    console.log("  Cashier : bilal@alitraders.com / password123  (Lahore Branch)");
    console.log("  Cashier : sajid@alitraders.com / password123  (Multan Branch)");
    console.log("═══════════════════════════════════════════════════\n");
}

// ── Run ────────────────────────────────────────────────────────────────────
seed()
    .catch((err) => {
        console.error("\n❌  Seed failed:", err.message);
        process.exit(1);
    })
    .finally(async () => {
        await mongoose.connection.close();
        console.log("🔌  Connection closed.");
    });
