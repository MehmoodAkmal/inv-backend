import StockAdjustment from "../Schemas/stockAdjustment.js";
import StockMovement from "../Schemas/stockMovement.js";
import Organization from "../Schemas/organization.js";
import Item from "../Schemas/item.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { assertSameDetails, byKey, fingerprint, idKey, saveOnce, textKey } from "../utils/requestKey.js";
import { assertQtyForUnit, roundQty, lineAmount, qtyGte } from "../utils/quantity.js";
import { removeStockFIFO, addStockLots, requireActiveBranch, currentQuantity } from "./inventoryCore.js";
import { post } from "./ledger/postingService.js";
import { adjustmentDraft } from "./ledger/rules.js";

/**
 * Stock adjustments: damaged, expired, stolen, lost or found goods and count
 * corrections.
 *
 *   quantityChange < 0 — removed FIFO; refused if the branch does not have it.
 *   quantityChange > 0 — added as a new batch at the item's current cost.
 *
 * Approval: the owner's adjustments apply at once. Anyone else's adjustment
 * whose value (|qty| × item cost) is above the organization's
 * adjustmentApprovalLimit is saved as "pending" and changes no stock until
 * the owner approves it.
 */

export const DEFAULT_APPROVAL_LIMIT = 10000;

function movementNote(adj) {
    const sign = adj.quantityChange > 0 ? "+" : "−";
    return `Adjustment (${adj.reason}) ${sign}${roundQty(Math.abs(adj.quantityChange))}${adj.note ? `: ${adj.note}` : ""}`;
}

/**
 * Apply an adjustment document's stock change inside the caller's
 * transaction: change stock, write the movement and fill the applied fields
 * on `adj` (not saved here). Throws AppError 400 when a removal is larger
 * than the stock now in the branch.
 * lots: [{ quantity, costPrice }] for an addition whose goods had several
 * costs (they add up to quantityChange); default is one lot at adj.unitCost.
 */
export async function applyAdjustmentStock(adj, item, userId, session, { skipPost = false, lots = null } = {}) {
    const qty = roundQty(Math.abs(adj.quantityChange));
    let result;
    let batchId = null;

    if (adj.quantityChange < 0) {
        const taken = await removeStockFIFO({
            organizationId: adj.organizationId, branchId: adj.branchId, item, qty, userId, session,
        });
        result = { previousQuantity: taken.previousQuantity, newQuantity: taken.newQuantity, totalCost: taken.totalCost };
        adj.batchAllocations = taken.allocations;
    } else {
        const added = await addStockLots({
            organizationId: adj.organizationId,
            branchId: adj.branchId,
            itemId: item._id,
            lots: lots ?? [{ quantity: qty, costPrice: adj.unitCost }],
            batchPrefix: "ADJ",
            note: movementNote(adj),
            userId,
            session,
        });
        result = added;
        batchId = added.batches.length === 1 ? added.batches[0]._id : null;
        adj.batchAllocations = added.batches.map((b) => ({
            batchId: b._id, batchNumber: b.batchNumber, quantity: b.initialQuantity, costPrice: b.costPrice,
        }));
    }

    adj.costValue = round2(result.totalCost);
    adj.previousQuantity = result.previousQuantity;
    adj.newQuantity = result.newQuantity;
    adj.appliedAt = new Date();

    await StockMovement.create([{
        organizationId: adj.organizationId,
        branchId: adj.branchId,
        itemId: item._id,
        type: "adjustment",
        quantity: qty,
        previousQuantity: result.previousQuantity,
        newQuantity: result.newQuantity,
        refId: adj._id,
        batchId,
        costPrice: round2(result.totalCost / qty),
        note: movementNote(adj),
        createdBy: userId,
    }], { session });

    // Ledger #10: one hook for create, approve and a stock count's correction.
    // Pending and rejected adjustments never get here.
    // skipPost: the caller (stock count approval) posts ONE aggregated entry
    // and gets what this adjustment would have posted.
    if (skipPost) return { costValue: adj.costValue, direction: adj.quantityChange < 0 ? "removal" : "addition" };
    await post(session, adj.organizationId, ({ ledger }) => adjustmentDraft({ adj, ledger, userId }));
    return null;
}

/**
 * input: { organizationId, userId, role, branchId, itemId, quantityChange, reason, note, idempotencyKey?, viewer }
 * Returns { adjustment (status "applied" or "pending"), replayed }. One
 * correction per Idempotency-Key, see utils/requestKey.js; a replay returns
 * the correction as it is now (it may have been approved since).
 */
export async function createAdjustment(input) {
    const { organizationId, idempotencyKey, viewer } = input;
    const hash = fingerprint({
        branchId: idKey(input.branchId), itemId: idKey(input.itemId), quantityChange: roundQty(input.quantityChange),
        reason: input.reason, note: textKey(input.note),
    });
    return saveOnce({
        key: idempotencyKey,
        find: async (session) => {
            const adj = await StockAdjustment.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
                .select("+clientRequestHash").session(session);
            if (!adj) return null;
            const { _id, quantityChange: amount, createdAt, createdBy, branchId, clientRequestHash } = adj;
            assertSameDetails({
                hash, viewer, label: "stock correction",
                saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
            });
            return { adjustment: adj, replayed: true };
        },
        run: async (session) => ({ adjustment: await createAdjustmentInSession({ ...input, requestHash: hash }, session) }),
    });
}

async function createAdjustmentInSession(input, session) {
    const {
        organizationId, userId, role, branchId, itemId, quantityChange, reason, note, idempotencyKey, requestHash,
    } = input;

    await requireActiveBranch(organizationId, branchId, session);
    const item = await Item.findOne({ _id: itemId, organizationId, isActive: true }).session(session).lean();
    if (!item) throw new AppError(400, "Item not found or inactive");

    assertQtyForUnit(item.unit, quantityChange, { field: "quantityChange", itemName: item.name });
    const unitCost = Number(item.costPrice) || 0;
    const value = lineAmount(Math.abs(quantityChange), unitCost);

    const org = await Organization.findById(organizationId).session(session).lean();
    const limit = org?.adjustmentApprovalLimit ?? DEFAULT_APPROVAL_LIMIT;
    const needsApproval = role !== "admin" && value > limit;

    const [adj] = await StockAdjustment.create([{
        organizationId, branchId, itemId: item._id, itemName: item.name,
        quantityChange: roundQty(quantityChange), reason, note: note || null,
        status: needsApproval ? "pending" : "applied",
        unitCost, value,
        createdBy: userId,
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
    }], { session });

    if (needsApproval) {
        // Fail fast: a removal the branch cannot cover now would be refused anyway.
        if (quantityChange < 0) {
            const available = await currentQuantity(organizationId, branchId, item._id, session);
            if (!qtyGte(available, Math.abs(quantityChange))) {
                throw new AppError(400, `Insufficient stock for "${item.name}" (available: ${available})`, {
                    code: "BUSINESS_RULE", field: "quantityChange",
                });
            }
        }
        return adj;
    }

    try {
        await applyAdjustmentStock(adj, item, userId, session);
    } catch (err) {
        // Not enough stock to remove: point the form at the quantity
        // (status and message unchanged; approve keeps the plain error).
        if (err instanceof AppError && err.status === 400 && !err.field && quantityChange < 0
            && err.message.startsWith("Insufficient stock")) {
            err.code = "BUSINESS_RULE";
            err.field = "quantityChange";
        }
        throw err;
    }
    await adj.save({ session });
    return adj;
}

/** Owner approves a pending adjustment; the stock is re-checked now. */
export async function approveAdjustment({ organizationId, userId, adjustmentId }) {
    return runInTransaction(async (session) => {
        const adj = await StockAdjustment.findOneAndUpdate(
            { _id: adjustmentId, organizationId, status: "pending" },
            { $set: { status: "applied", approvedBy: userId, approvedAt: new Date() } },
            { returnDocument: "after", session }
        );
        if (!adj) {
            const exists = await StockAdjustment.findOne({ _id: adjustmentId, organizationId }).session(session).lean();
            if (!exists) throw new AppError(404, "Adjustment not found");
            throw new AppError(409, `Adjustment is already ${exists.status}`);
        }

        await requireActiveBranch(organizationId, adj.branchId, session);
        const item = await Item.findOne({ _id: adj.itemId, organizationId }).session(session).lean();
        if (!item) throw new AppError(400, "Item not found");

        await applyAdjustmentStock(adj, item, userId, session);
        await adj.save({ session });
        return adj;
    });
}

/** Owner rejects a pending adjustment. No stock changes. */
export async function rejectAdjustment({ organizationId, userId, adjustmentId, reason }) {
    return runInTransaction(async (session) => {
        const adj = await StockAdjustment.findOneAndUpdate(
            { _id: adjustmentId, organizationId, status: "pending" },
            { $set: { status: "rejected", rejectedBy: userId, rejectedAt: new Date(), rejectionReason: reason || null } },
            { returnDocument: "after", session }
        );
        if (!adj) {
            const exists = await StockAdjustment.findOne({ _id: adjustmentId, organizationId }).session(session).lean();
            if (!exists) throw new AppError(404, "Adjustment not found");
            throw new AppError(409, `Adjustment is already ${exists.status}`);
        }
        return adj;
    });
}
