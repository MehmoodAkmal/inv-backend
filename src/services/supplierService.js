import mongoose from "mongoose";
import Purchase from "../Schemas/purchase.js";
import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { closedToday, logNowChange, logNowChanges } from "./dayLockService.js";
import { resolveMoneyAccount } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { supplierOpeningDraft, supplierPaymentDraft } from "./ledger/rules.js";
import { assertNoDuplicatePerson, cleanName } from "../utils/duplicates.js";
import { resolvePhoneUpdate } from "../utils/phone.js";
import { BILL_ROW_FIELDS } from "../utils/purchaseQueries.js";
import { assertFeature } from "../utils/features.js";
import { assertSameDetails, byKey, fingerprint, idKey, saveOnce, textKey } from "../utils/requestKey.js";

/**
 * Suppliers and what the business owes them. The balance only moves with an
 * atomic $inc, always together with a SupplierLedger entry in the same
 * transaction (stock in = purchase, POST /suppliers/:id/payments = payment).
 */

/** Atomically add `delta` to a supplier's balance; returns the new (rounded) balance or null. */
export async function incrementSupplierBalance(supplierId, organizationId, delta, session, extraFilter = {}) {
    const updated = await Supplier.findOneAndUpdate(
        { _id: supplierId, organizationId, ...extraFilter },
        { $inc: { currentBalance: delta } },
        { returnDocument: "after", session }
    );
    if (!updated) return null;
    const rounded = round2(updated.currentBalance);
    if (rounded !== updated.currentBalance) {
        await Supplier.updateOne({ _id: supplierId }, { $set: { currentBalance: rounded } }, { session });
    }
    return rounded;
}

export async function createSupplier({ organizationId, userId, name, phone, address, openingBalance = 0, confirmDuplicate = false }) {
    return runInTransaction(async (session) => {
        const opening = round2(openingBalance);
        // Same name (any case or spacing, inactive included): blocked with the
        // same phone, a warning without one (QA Phase 1 fixes, B1).
        await assertNoDuplicatePerson(Supplier, organizationId, { name, phone, confirmDuplicate, label: "Supplier", session });
        const [supplier] = await Supplier.create([{
            organizationId, name: cleanName(name),
            phone: phone || null,
            address: address || null,
            openingBalance: opening,
            currentBalance: opening,
        }], { session });
        if (opening > 0) {
            await SupplierLedger.create([{
                organizationId, supplierId: supplier._id, branchId: null,
                type: "opening", amount: opening, balanceAfter: opening,
                refType: null, refId: null, note: "Opening balance", createdBy: userId,
            }], { session });
        }
        // General ledger #8: Dr opening balance equity, Cr supplier dues.
        await post(session, organizationId, () => supplierOpeningDraft({ supplier, userId }));
        return supplier;
    });
}

/**
 * PUT /suppliers/:id. The duplicate rule runs only when the name or the phone
 * changed, and the phone rule only when the phone changed, so an old record
 * can still be edited. Returns the updated lean supplier.
 */
export async function updateSupplier({ organizationId, id, changes }) {
    return runInTransaction(async (session) => {
        const supplier = await Supplier.findOne({ _id: id, organizationId }).session(session).lean();
        if (!supplier) throw new AppError(404, "Supplier not found");
        const { confirmDuplicate = false, ...rest } = changes;
        const set = { ...rest };
        if ("name" in set) set.name = cleanName(set.name);
        const phone = resolvePhoneUpdate(supplier.phone, set.phone);
        if (phone === undefined) delete set.phone; else set.phone = phone;
        if ("address" in set && !set.address) set.address = null;
        const nameChanged = "name" in set && set.name !== supplier.name;
        if (nameChanged || "phone" in set) {
            await assertNoDuplicatePerson(Supplier, organizationId, {
                name: set.name ?? supplier.name,
                phone: "phone" in set ? set.phone : supplier.phone,
                excludeId: supplier._id, confirmDuplicate, label: "Supplier", session,
            });
        }
        if (!Object.keys(set).length) return supplier;
        return Supplier.findOneAndUpdate(
            { _id: id, organizationId }, { $set: set },
            { returnDocument: "after", runValidators: true, session },
        ).lean();
    });
}

/**
 * POST /suppliers/:id/reactivate. 400 when already active; 409 DUPLICATE when
 * an ACTIVE supplier now has the same name (same rule as create, so a
 * "same name" warning can be confirmed with confirmDuplicate).
 */
export async function reactivateSupplier({ organizationId, id, confirmDuplicate = false }) {
    return runInTransaction(async (session) => {
        const supplier = await Supplier.findOne({ _id: id, organizationId }).session(session).lean();
        if (!supplier) throw new AppError(404, "Supplier not found");
        if (supplier.isActive) throw new AppError(400, "Supplier is already active");
        await assertNoDuplicatePerson(Supplier, organizationId, {
            name: supplier.name, phone: supplier.phone, excludeId: supplier._id,
            activeOnly: true, confirmDuplicate, label: "Supplier", session,
        });
        return Supplier.findOneAndUpdate(
            { _id: id, organizationId, isActive: false }, { $set: { isActive: true } },
            { returnDocument: "after", session },
        ).lean();
    });
}

/**
 * Stock bought from a supplier, one or many lines (called inside the stock-in
 * transaction). lines: [{ value, paid, refId, note }], paid 0..value in whole
 * paisa. The balance goes up once by all values minus all paid parts. Every
 * line gets its own rows: "purchase" for its value and, when something was
 * paid, "payment", each with the balance right after it. `at` = the time of
 * the stock in, purchaseId = its bill.
 *
 * A paid part made after today's close of the branch: the "payment" entry
 * gets afterDayClose: true and a DayCloseChange row (stock_in_payment,
 * cashEffect −paid); the result then has afterDayClose: true.
 * Returns { balance, afterDayClose? }.
 */
export async function recordPurchase({
    organizationId, supplierId, branchId, lines, refType, userId, session, moneyAccountId = null, purchaseId = null, at,
}) {
    const added = round2(lines.reduce((sum, l) => sum + round2(l.value - l.paid), 0));
    const finalBalance = await incrementSupplierBalance(supplierId, organizationId, added, session, { isActive: true });
    if (finalBalance === null) throw new AppError(400, "Supplier not found or inactive");
    const closed = lines.some((l) => l.paid > 0) ? await closedToday({ organizationId, branchId, session, now: at }) : null;

    let balance = round2(finalBalance - added);
    const entries = lines.flatMap(({ value, paid, refId, note }) => {
        const row = {
            organizationId, supplierId, branchId, refType, refId, createdBy: userId, createdAt: at,
            ...(purchaseId ? { purchaseId } : {}),
        };
        balance = round2(balance + value);
        const purchase = { ...row, type: "purchase", amount: value, balanceAfter: balance, note };
        if (!(paid > 0)) return [purchase];
        balance = round2(balance - paid);
        return [purchase, {
            ...row, type: "payment", amount: paid, balanceAfter: balance, note: "Paid at stock in",
            ...(moneyAccountId ? { moneyAccountId } : {}),
            ...(closed ? { afterDayClose: true } : {}),
        }];
    });
    const saved = await SupplierLedger.insertMany(entries, { session, ordered: true });
    if (!closed) return { balance: finalBalance };

    await logNowChanges(closed, saved.filter((e) => e.type === "payment").map((e) => ({
        organizationId, branchId, kind: "stock_in_payment", refId: e._id,
        amount: e.amount, cashEffect: moneyAccountId ? 0 : round2(-e.amount), userId,
    })), session);
    return { balance: finalBalance, afterDayClose: true };
}

/**
 * Pay a supplier. Can't pay more than owed unless allowAdvance (the check and
 * the decrement are one atomic update). Idempotency-Key supported; the same
 * key with other details is a 409 (utils/requestKey.js).
 * Made after today's close of the branch: the entry gets afterDayClose: true
 * and a DayCloseChange row (cashEffect −amount); a replay returns before
 * that and is never logged twice.
 * Returns { entry, currentBalance, replayed }.
 */
export async function paySupplier(input) {
    const { organizationId, idempotencyKey, viewer } = input;
    // allowAdvance is a permission to go below zero, not a detail of the payment.
    const hash = fingerprint({
        supplierId: idKey(input.supplierId), branchId: idKey(input.branchId), amount: round2(input.amount),
        note: textKey(input.note), moneyAccountId: idKey(input.moneyAccountId),
    });

    const find = async (session) => {
        const entry = await SupplierLedger.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
            .select("+clientRequestHash").session(session);
        if (!entry) return null;
        const { _id, amount, createdAt, createdBy, branchId, clientRequestHash } = entry;
        assertSameDetails({
            hash, viewer, label: "payment", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
        });
        const supplier = await Supplier.findById(entry.supplierId).session(session).lean();
        return { entry, currentBalance: round2(supplier?.currentBalance ?? entry.balanceAfter), replayed: true };
    };

    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find,
        before: () => {
            if (input.moneyAccountId) assertFeature(input.disabledFeatures, "moneyAccounts", "moneyAccountId");
        },
        run: (session) => paySupplierInSession({ ...input, requestHash: hash }, session),
    });
}

async function paySupplierInSession(input, session) {
    const {
        organizationId, userId, supplierId, branchId, amount, note, allowAdvance = false, idempotencyKey,
        moneyAccountId = null, requestHash,
    } = input;
    const payment = round2(amount);

    const branch = await Branch.findOne({ _id: branchId, organizationId }).session(session).lean();
    if (!branch) throw new AppError(400, "Branch not found");

    // Absent = the branch's drawer; an invalid account is a 400.
    const money = await resolveMoneyAccount({ organizationId, branchId, accountId: moneyAccountId, session });

    const supplier = await Supplier.findOne({ _id: supplierId, organizationId }).session(session).lean();
    if (!supplier) throw new AppError(404, "Supplier not found");

    const guard = allowAdvance ? {} : { currentBalance: { $gte: payment - 0.001 } };
    const newBalance = await incrementSupplierBalance(supplierId, organizationId, -payment, session, guard);
    if (newBalance === null) {
        const fresh = await Supplier.findById(supplierId).session(session).lean();
        throw new AppError(
            400,
            `Payment exceeds what you owe this supplier (balance: ${round2(fresh?.currentBalance).toFixed(2)}). Send allowAdvance: true to pay in advance.`,
            { code: "BUSINESS_RULE", field: "amount" }
        );
    }

    const closed = await closedToday({ organizationId, branchId, session });

    const [entry] = await SupplierLedger.create([{
        organizationId, supplierId, branchId,
        type: "payment", amount: payment, balanceAfter: newBalance,
        refType: null, refId: null,
        note: note || null,
        createdBy: userId,
        ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    }], { session });

    if (closed) {
        // cashEffect is the effect on the drawer: 0 when paid from another account.
        await logNowChange(closed, {
            organizationId, branchId, kind: "supplier_payment", refId: entry._id,
            amount: payment, cashEffect: money.moneyAccountId ? 0 : round2(-payment), userId,
        }, session);
    }

    // General ledger #7: Dr supplier dues, Cr money. Same transaction.
    await post(session, organizationId, () => supplierPaymentDraft({ entry, money }));

    return { entry, currentBalance: newBalance };
}

/**
 * A supplier's ledger with one row per purchase bill (GET /suppliers/:id/ledger
 * ?group=bill), newest first. Rows:
 *   { kind: "bill", purchaseId, billNumber, billDate, lineCount, amount, paid, balanceAfter, branchId, createdAt }
 *   { kind: "bill_undo", ... }  what one undo took back from a bill, all of it or one line
 *   { kind: "entry", ... }      any other ledger entry, as without grouping
 * All of the supplier's rows are grouped before the page is cut; the details
 * are read for the rows of this page only. Without a limit: every row.
 */
export async function supplierLedgerByBill({ organizationId, supplierId, skip, limit }) {
    const [{ rows, count }] = await SupplierLedger.aggregate([
        { $match: { organizationId: new mongoose.Types.ObjectId(String(organizationId)), supplierId } },
        { $project: { type: 1, amount: 1, balanceAfter: 1, createdAt: 1, purchaseId: 1 } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $group: {
            // The rows of one undo share their time. Without a bill each row is alone.
            _id: {
                bill: "$purchaseId",
                undoneAt: { $cond: [{ $eq: ["$type", "purchase_reversal"] }, "$createdAt", null] },
                entry: { $cond: [{ $ifNull: ["$purchaseId", false] }, null, "$_id"] },
            },
            last: { $first: "$_id" },
            type: { $first: "$type" },
            createdAt: { $first: "$createdAt" },
            balanceAfter: { $first: "$balanceAfter" },
            amount: { $sum: { $cond: [{ $eq: ["$type", "payment"] }, 0, "$amount"] } },
            paid: { $sum: { $cond: [{ $eq: ["$type", "payment"] }, "$amount", 0] } },
        } },
        { $facet: {
            rows: [{ $sort: { createdAt: -1, last: -1 } }, { $skip: skip }, ...(limit > 0 ? [{ $limit: limit }] : [])],
            count: [{ $count: "total" }],
        } },
    ]);

    const onBill = rows.filter((r) => r._id.bill);
    const [bills, entries] = await Promise.all([
        Purchase.find({ _id: { $in: onBill.map((r) => r._id.bill) }, organizationId }, BILL_ROW_FIELDS).populate("branchId", "name").lean(),
        ledgerEntries({ _id: { $in: rows.filter((r) => !r._id.bill).map((r) => r.last) } }),
    ]);
    const byId = new Map([...bills, ...entries].map((d) => [String(d._id), d]));
    return {
        total: count[0]?.total ?? 0,
        entries: rows.map((r) => {
            if (!r._id.bill) return { kind: "entry", ...byId.get(String(r.last)) };
            const bill = byId.get(String(r._id.bill));
            const undo = r.type === "purchase_reversal";
            return {
                kind: undo ? "bill_undo" : "bill",
                purchaseId: r._id.bill, billNumber: bill?.billNumber ?? null,
                ...(undo ? {} : { billDate: bill?.billDate ?? null, lineCount: bill?.lineCount ?? 0, paid: round2(r.paid) }),
                amount: round2(r.amount), balanceAfter: r.balanceAfter, branchId: bill?.branchId ?? null, createdAt: r.createdAt,
            };
        }),
    };
}

/** Supplier ledger rows with the names the statement shows, newest first. */
export const ledgerEntries = (filter) => SupplierLedger.find(filter)
    .populate("branchId", "name")
    .populate("createdBy", "firstName lastName")
    .sort({ createdAt: -1, _id: -1 })
    .lean();

/** Total owed to suppliers right now (positive balances; advances are not netted off). */
export async function owedToSuppliers(organizationId) {
    const [row] = await Supplier.aggregate([
        { $match: { organizationId, currentBalance: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: "$currentBalance" } } },
    ]);
    return round2(row?.total ?? 0);
}

/**
 * Suppliers with a balance (≠ 0), largest first. Deactivated suppliers are
 * included (the debt is still there). Advances show as negative balances at
 * the end and are not part of totalOwed.
 * organizationId must be an ObjectId (aggregate).
 */
export async function supplierDues(organizationId) {
    const suppliers = await Supplier.find({ organizationId, currentBalance: { $ne: 0 } })
        .select("name phone isActive currentBalance").sort({ currentBalance: -1, name: 1 }).lean();
    const lastRows = suppliers.length
        ? await SupplierLedger.aggregate([
            { $match: { organizationId, supplierId: { $in: suppliers.map((x) => x._id) }, type: { $in: ["purchase", "payment"] } } },
            { $group: { _id: { s: "$supplierId", t: "$type" }, last: { $max: "$createdAt" } } },
        ])
        : [];
    const last = new Map(lastRows.map((r) => [`${r._id.s}|${r._id.t}`, r.last]));
    const rows = suppliers.map((x) => ({
        supplierId: String(x._id),
        name: x.name,
        phone: x.phone ?? null,
        isActive: x.isActive,
        balance: round2(x.currentBalance),
        lastPurchaseAt: last.get(`${x._id}|purchase`) ?? null,
        lastPaymentAt: last.get(`${x._id}|payment`) ?? null,
    }));
    return {
        supplierCount: rows.filter((r) => r.balance > 0).length,
        totalOwed: round2(rows.filter((r) => r.balance > 0).reduce((t, r) => t + r.balance, 0)),
        totalAdvance: round2(-rows.filter((r) => r.balance < 0).reduce((t, r) => t + r.balance, 0)),
        suppliers: rows,
    };
}
