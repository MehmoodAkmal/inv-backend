import mongoose from "mongoose";
import Purchase from "../Schemas/purchase.js";
import StockBatch from "../Schemas/stockBatch.js";
import Supplier from "../Schemas/supplier.js";
import { AppError, round2 } from "../utils/transaction.js";
import { roundQty } from "../utils/quantity.js";
import { BILL_ROW_FIELDS, BILL_SORT, billListFilter, sameBillFilter } from "../utils/purchaseQueries.js";
import { assertSameDetails, byKey, fingerprint, idKey, OWNER_VIEWER, saveOnce, textKey } from "../utils/requestKey.js";
import { assertStockInFeatures, receiveLinesInSession } from "./stockService.js";
import { loadReversalShared, refuse, reverseStockInLots, valueOf, whatIsLeft } from "./stockReversalService.js";

/**
 * Purchase bills (plans/purchase-bills.md): one supplier bill saved with all
 * its lines, or not at all. The goods come in through receiveLinesInSession,
 * the same way as POST /stock/add, and go back through reverseStockInLots.
 */

const NOT_FOUND = "Bill not found";

/** What was asked for, without confirmDuplicate: "Save anyway" repeats the same bill with the same key. */
const purchaseHash = (p) => fingerprint({
    purchase: idKey(p.branchId), supplierId: idKey(p.supplierId),
    billNumber: textKey(p.billNumber), billDate: textKey(p.billDate), note: textKey(p.note),
    paidAmount: p.paidAmount ?? null, paidFromAccountId: idKey(p.paidFromAccountId),
    lines: p.lines.map((l) => [
        idKey(l.itemId), ...(l.packs ? [null, null] : [roundQty(l.quantity), l.costPrice]),
        l.sellingPrice ?? null, textKey(l.batchNumber)?.toUpperCase() ?? null,
        // Only on a line typed in packs, so the keys of older bills still match.
        ...(l.packs ? [l.packs, l.packSize, l.packCost] : []),
    ]),
});

/**
 * POST /purchases. Returns { purchase: { _id, createdBy, branchId }, supplier,
 * replayed }. supplier = { id, name, currentBalance, afterDayClose? } or null; on
 * a replay it has the balance of now.
 */
export async function createPurchase(input) {
    const { organizationId, idempotencyKey, viewer } = input;
    const seen = new Set();
    for (const [i, { itemId }] of input.lines.entries()) {
        if (seen.has(idKey(itemId))) {
            throw new AppError(400, "This product is already on the bill. Put it on one line.", { code: "BUSINESS_RULE", field: `lines.${i}.itemId` });
        }
        seen.add(idKey(itemId));
    }

    const hash = purchaseHash(input);
    return saveOnce({
        key: idempotencyKey,
        find: async (session) => {
            const saved = await Purchase.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
                .select("total createdAt createdBy branchId supplierId +clientRequestHash").session(session).lean();
            if (!saved) return null;
            const { _id, total: amount, createdAt, createdBy, branchId, supplierId, clientRequestHash } = saved;
            assertSameDetails({
                hash, viewer, label: "bill", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
            });
            const supplier = supplierId
                ? await Supplier.findOne({ _id: supplierId, organizationId }).select("name currentBalance").session(session).lean() : null;
            return {
                purchase: { _id, createdBy, branchId },
                supplier: supplier && { id: supplier._id, name: supplier.name, currentBalance: round2(supplier.currentBalance) },
                replayed: true,
            };
        },
        before: () => assertStockInFeatures(input),
        run: async (session) => {
            // In the transaction, after the key was looked up in it: a bill that
            // is being saved twice at once is a replay and never its own duplicate.
            if (!input.confirmDuplicate) await refuseSameBill(input, session);
            return savePurchase({ ...input, hash }, session);
        },
    });
}

/** 409 BILL_ALREADY_ENTERED. Someone who may not open the bill gets its _id only. */
async function refuseSameBill({ organizationId, supplierId, billNumber, viewer, seesSuppliers }, session) {
    const filter = sameBillFilter({ organizationId, supplierId, billNumber });
    const bill = filter && await Purchase.findOne(filter).sort(BILL_SORT)
        .select("billNumber billDate total createdAt branchId").populate("branchId", "name").session(session).lean();
    if (!bill) return;
    const { _id, billDate = null, total, createdAt, branchId: branch } = bill;
    const visible = seesSuppliers || viewer.anyBranch || idKey(branch?._id) === viewer.branchId;
    throw new AppError(409, "A bill with this number from this supplier was already entered", {
        code: "BILL_ALREADY_ENTERED",
        details: { data: { existing: visible ? { _id, billNumber: bill.billNumber, billDate, total, createdAt, branch } : { _id } } },
    });
}

async function savePurchase(input, session) {
    const { organizationId, userId, billNumber, idempotencyKey, hash } = input;
    // Made first: the lots and the supplier rows, which never change, point at it.
    const _id = new mongoose.Types.ObjectId();
    const { at, branch, supplier, paidFromAccountId, lines } = await receiveLinesInSession({ ...input, bill: { _id, number: billNumber } }, session);
    const [purchase] = await Purchase.create([{
        _id, organizationId, branchId: branch._id, supplierId: supplier?.id ?? null, createdBy: userId,
        billNumber: billNumber || undefined, billDate: input.billDate || null, note: input.note || null,
        lines: lines.map(({ item, batch, amount, paid, pack }) => ({
            itemId: item._id, name: item.name, unit: item.unit,
            quantity: batch.initialQuantity, costPrice: batch.costPrice, amount, paid, batchId: batch._id,
            ...pack, // what was typed, and the product's pack as it was then
        })),
        total: round2(lines.reduce((sum, l) => sum + l.amount, 0)),
        paidAmount: round2(lines.reduce((sum, l) => sum + l.paid, 0)),
        ...(paidFromAccountId ? { paidFromAccountId } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: hash } : {}),
        createdAt: at,
    }], { session });
    return { purchase: { _id: purchase._id, createdBy: userId, branchId: branch._id }, supplier };
}

/** What every answer shows of a bill. Without `seesSuppliers` the supplier and what was paid are left out. */
const shapeRow = (b, seesSuppliers) => ({
    _id: b._id, billNumber: b.billNumber ?? null, billDate: b.billDate ?? null, createdAt: b.createdAt,
    branch: b.branchId, lineCount: b.lineCount ?? b.lines.length, total: b.total,
    reversedValue: round2(b.reversedValue), undone: Boolean(b.undo),
    ...(seesSuppliers ? { supplier: b.supplierId, paidAmount: b.paidAmount } : {}),
});

/** GET /purchases, newest first: { rows, hasMore }. branchId null = every branch. */
export async function listPurchases({ organizationId, branchId, supplierId, search, page, limit, seesSuppliers }) {
    const rows = await Purchase.find(billListFilter({ organizationId, branchId, supplierId, search }), BILL_ROW_FIELDS)
        .sort(BILL_SORT).skip((page - 1) * limit).limit(limit + 1)
        .populate("branchId", "name").populate(seesSuppliers ? { path: "supplierId", select: "name" } : []).lean();
    return { rows: rows.slice(0, limit).map((b) => shapeRow(b, seesSuppliers)), hasMore: rows.length > limit };
}

const lotsOf = async (bill, session = null) => {
    const lots = await StockBatch.find({ _id: { $in: bill.lines.map((l) => l.batchId) }, organizationId: bill.organizationId })
        .session(session).lean();
    const byId = new Map(lots.map((l) => [String(l._id), l]));
    return bill.lines.map((l) => byId.get(String(l.batchId)));
};

/** GET /purchases/:id. branchId: the only branch this person may see, or null. */
export async function getPurchase({ organizationId, id, branchId = null, seesSuppliers }) {
    const people = "firstName lastName";
    const bill = mongoose.isValidObjectId(id)
        ? await Purchase.findOne({ _id: id, organizationId, ...(branchId ? { branchId } : {}) })
            .populate("branchId", "name").populate("supplierId", "name")
            .populate("createdBy", people).populate("undo.by", people).lean()
        : null;
    if (!bill) throw new AppError(404, NOT_FOUND);
    const lots = await lotsOf(bill);
    const { undo } = bill;
    return {
        ...shapeRow(bill, seesSuppliers),
        ...(seesSuppliers ? { paidFromAccountId: bill.paidFromAccountId ?? null } : {}),
        note: bill.note ?? null, createdBy: bill.createdBy,
        undo: undo ? { at: undo.at, by: undo.by, reason: undo.reason, value: undo.value } : null,
        lines: bill.lines.map(({ paid, ...line }, i) => ({
            ...line,
            ...(seesSuppliers ? { paid } : {}),
            left: lots[i].remainingQuantity,
            reversedQuantity: lots[i].reversedQuantity ?? 0,
        })),
    };
}

async function loadBill({ organizationId, id, session = null }) {
    const bill = mongoose.isValidObjectId(id)
        ? await Purchase.findOne({ _id: id, organizationId }).select("+undo.clientRequestHash").session(session).lean() : null;
    if (!bill) throw new AppError(404, NOT_FOUND);
    return bill;
}

const balanceOf = async (bill, session = null) => (bill.supplierId
    ? round2((await Supplier.findOne({ _id: bill.supplierId, organizationId: bill.organizationId })
        .select("currentBalance").session(session).lean())?.currentBalance)
    : null);

/** GET /purchases/:id/reverse-check: what an undo of the whole bill would do now. Reads only. */
export async function reverseCheck({ organizationId, id }) {
    const bill = await loadBill({ organizationId, id });
    const [lots, supplierBalance] = await Promise.all([lotsOf(bill), balanceOf(bill)]);
    const found = await whatIsLeft(lots);
    const lines = bill.lines.map(({ itemId, name, unit, quantity }, i) => {
        const takenBack = lots[i].reversedQuantity ?? 0;
        const { left } = found[i];
        // sold = everything that left the lot in another way
        return { itemId, name, unit, received: quantity, left, sold: roundQty(quantity - left - takenBack), takenBack };
    });
    let why = null;
    if (bill.undo) why = "ALREADY_REVERSED";
    else if (!lines.some((l) => l.left > 0)) why = "NOTHING_LEFT";
    return {
        canReverse: why === null, why,
        value: round2(lots.reduce((sum, lot, i) => sum + valueOf(lot, found[i].left), 0)),
        supplierBalance, paidAmount: bill.paidAmount, lines,
    };
}

/** What an undo of a whole bill did, read from its lots: the same on the first answer and on a replay. */
const undoResult = (bill, at, lots) => {
    const mine = lots.flatMap((lot) => (lot.reversals ?? []).filter((r) => r.createdAt.getTime() === at.getTime()));
    return {
        reversed: { lines: mine.length, value: round2(mine.reduce((sum, r) => sum + r.value, 0)) },
        notReversed: bill.lines.flatMap(({ itemId, name, quantity }, i) => {
            const sold = roundQty(quantity - (lots[i].reversedQuantity ?? 0));
            return sold > 0 ? [{ itemId, name, sold }] : [];
        }),
    };
};

/**
 * POST /purchases/:id/reverse: take back everything that is left of a bill, in
 * one transaction. No cash moves and product prices stay as they are.
 * Returns { reversed: { lines, value }, notReversed, supplierBalance, replayed }.
 */
export async function reversePurchase({ organizationId, userId, id, reason, idempotencyKey }) {
    const hash = fingerprint({ undoPurchase: idKey(id), reason: textKey(reason) });
    return saveOnce({
        key: idempotencyKey,
        // The key is looked up inside its own bill, so it needs no index.
        find: async (session) => {
            const bill = await loadBill({ organizationId, id, session });
            const { undo } = bill;
            if (undo?.clientRequestId !== idempotencyKey) return null;
            assertSameDetails({
                hash, viewer: OWNER_VIEWER, label: "undo",
                saved: { _id: bill._id, amount: undo.value, createdAt: undo.at, hash: undo.clientRequestHash },
            });
            return {
                ...undoResult(bill, undo.at, await lotsOf(bill, session)),
                supplierBalance: await balanceOf(bill, session), replayed: true,
            };
        },
        run: async (session) => {
            const at = new Date();
            const bill = await loadBill({ organizationId, id, session });
            if (bill.undo) throw new AppError(409, "This bill was already undone", { code: "ALREADY_REVERSED" });
            const { branchId, supplierId } = bill;
            const shared = await loadReversalShared(session, { organizationId, branchId, supplierId, at });
            const { value, supplierBalance, lots } = await reverseStockInLots(session, {
                takes: (await lotsOf(bill, session)).map((batch) => ({ batch })), reason, userId, at, shared,
            });
            if (!lots.some((l) => l.reversal)) throw refuse("NOTHING_LEFT");
            await Purchase.updateOne({ _id: bill._id, organizationId, undo: null }, {
                $inc: { reversedValue: value },
                $set: { undo: {
                    at, by: userId, reason, value,
                    ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: hash } : {}),
                } },
            }, { session });
            return { ...undoResult(bill, at, await lotsOf(bill, session)), supplierBalance };
        },
    });
}
