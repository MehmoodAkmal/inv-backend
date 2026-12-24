import Supplier from "../Schemas/supplier.js";
import SupplierLedger from "../Schemas/supplierLedger.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { resolveMoneyAccount } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { supplierOpeningDraft, supplierPaymentDraft } from "./ledger/rules.js";
import { assertNoDuplicatePerson, cleanName } from "../utils/duplicates.js";
import { resolvePhoneUpdate } from "../utils/phone.js";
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
 * Stock bought from a supplier (called inside the stock-in transaction).
 * Balance goes up by value − paidAmount, with a "purchase" entry for the full
 * value and a "payment" entry for paidAmount when it is > 0.
 *
 * A paid part made after today's close of the branch: the "payment" entry
 * gets afterDayClose: true and a DayCloseChange row (stock_in_payment,
 * cashEffect −paid); the result then has afterDayClose: true.
 * Returns { balance, afterDayClose? }.
 */
export async function recordPurchase({
    organizationId, supplierId, branchId, value, paidAmount = 0, refType, refId, note, userId, session,
    moneyAccountId = null,
}) {
    const amount = round2(value);
    const paid = round2(paidAmount);
    if (paid < 0 || paid > amount) {
        throw new AppError(400, `paidAmount must be between 0 and the stock value (${amount})`, { code: "BUSINESS_RULE", field: "paidAmount" });
    }
    const finalBalance = await incrementSupplierBalance(supplierId, organizationId, round2(amount - paid), session, { isActive: true });
    if (finalBalance === null) throw new AppError(400, "Supplier not found or inactive");
    const before = round2(finalBalance - (amount - paid));

    const entries = [{
        organizationId, supplierId, branchId,
        type: "purchase", amount, balanceAfter: round2(before + amount),
        refType, refId, note: note || null, createdBy: userId,
    }];
    const closed = paid > 0 ? await closedToday({ organizationId, branchId, session }) : null;
    if (paid > 0) {
        entries.push({
            organizationId, supplierId, branchId,
            type: "payment", amount: paid, balanceAfter: finalBalance,
            refType, refId, note: "Paid at stock in", createdBy: userId,
            ...(moneyAccountId ? { moneyAccountId } : {}),
            ...(closed ? { afterDayClose: true } : {}),
        });
    }
    const created = await SupplierLedger.create(entries, { session, ordered: true });
    if (closed) {
        await logNowChange(closed, {
            organizationId, branchId, kind: "stock_in_payment", refId: created[1]._id,
            amount: paid, cashEffect: moneyAccountId ? 0 : round2(-paid), userId,
        }, session);
        return { balance: finalBalance, afterDayClose: true };
    }
    return { balance: finalBalance };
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
