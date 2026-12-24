import mongoose from "mongoose";
import StockTransfer from "../Schemas/stockTransfer.js";
import StockMovement from "../Schemas/stockMovement.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { removeStockFIFO, addStockLots, requireActiveBranch } from "./inventoryCore.js";
import { splitLots } from "./transferLots.js";
import { assertQtyForUnit, roundQty, QTY_EPS } from "../utils/quantity.js";
import { assertSameDetails, byKey, fingerprint, idKey, linesKey, saveOnce, textKey } from "../utils/requestKey.js";
import { post } from "./ledger/postingService.js";
import { transferSendDraft, transferReceiveDraft, transferCancelDraft } from "./ledger/rules.js";

/**
 * Stock transfers between branches of one organization.
 *
 *   send    — stock leaves the sending branch (FIFO), status "sent"; while in
 *             transit it belongs to no branch.
 *   receive — the receiving branch books in what arrived as new batches at
 *             the original costs; any shortfall is recorded on the transfer.
 *   cancel  — only while "sent": the stock goes back to the sending branch.
 *
 * Every step is one transaction, and receive/cancel flip the status with a
 * conditional update, so a transfer can be received or cancelled only once.
 */

const shortCode = (id) => id.toString().slice(-6).toUpperCase();

/**
 * The business's local date (YYYYMMDD) for transfer numbers. Servers run in
 * UTC, so a transfer made at 2 am in Pakistan would otherwise carry
 * yesterday's date. Set BUSINESS_TIMEZONE to change the zone.
 */
export function localDateStamp(date = new Date(), timeZone = process.env.BUSINESS_TIMEZONE || "Asia/Karachi") {
    try {
        return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
            .format(date)
            .replaceAll("-", "");
    } catch {
        return date.toISOString().slice(0, 10).replaceAll("-", ""); // unknown zone: fall back to UTC
    }
}

function makeTransferNumber() {
    const ymd = localDateStamp();
    return `TRF-${ymd}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
}

// ── Send ───────────────────────────────────────────────────────────────────

/** Returns { transfer, replayed }. */
export async function sendTransfer(input) {
    const { organizationId, idempotencyKey, viewer } = input;
    const hash = fingerprint({
        fromBranchId: idKey(input.fromBranchId), toBranchId: idKey(input.toBranchId),
        items: linesKey(input.items), note: textKey(input.note),
    });
    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find: async (session) => {
            const transfer = await StockTransfer.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
                .select("+clientRequestHash").session(session);
            if (!transfer) return null;
            const { _id, createdAt, sentBy: createdBy, clientRequestHash } = transfer;
            assertSameDetails({
                hash, viewer, label: "transfer",
                saved: {
                    _id, amount: null, createdAt, createdBy,
                    branchId: [transfer.fromBranchId, transfer.toBranchId], hash: clientRequestHash,
                },
            });
            return { transfer, replayed: true };
        },
        run: async (session) => ({ transfer: await sendInSession({ ...input, requestHash: hash }, session) }),
    });
}

async function sendInSession(input, session) {
    const { organizationId, userId, fromBranchId, toBranchId, items, note, idempotencyKey, requestHash } = input;

    if (fromBranchId.toString() === toBranchId.toString()) {
        throw new AppError(400, "Sending and receiving branch must be different", {
            code: "BUSINESS_RULE", field: "toBranchId",
        });
    }
    const fromBranch = await requireActiveBranch(organizationId, fromBranchId, session, "Sending branch");
    const toBranch = await requireActiveBranch(organizationId, toBranchId, session, "Receiving branch");

    const itemIds = items.map((l) => l.itemId.toString());
    const itemDocs = await Item.find({ _id: { $in: itemIds }, organizationId, isActive: true })
        .session(session).lean();
    const itemMap = new Map(itemDocs.map((i) => [i._id.toString(), i]));
    const missing = itemIds.find((id) => !itemMap.has(id));
    if (missing) throw new AppError(400, `Item not found or inactive: ${missing}`);

    items.forEach((l, i) => {
        const it = itemMap.get(l.itemId.toString());
        assertQtyForUnit(it.unit, l.quantity, { field: `items.${i}.quantity`, itemName: it.name });
    });

    const transferId = new mongoose.Types.ObjectId();
    const transferNumber = makeTransferNumber();
    const lines = [];
    const movements = [];

    for (const line of items) {
        const item = itemMap.get(line.itemId.toString());
        const qty = roundQty(line.quantity);

        const taken = await removeStockFIFO({
            organizationId, branchId: fromBranch._id, item, qty, userId, session,
        });

        lines.push({
            itemId: item._id,
            itemName: item.name,
            quantity: qty,
            costValue: round2(taken.totalCost),
            batchAllocations: taken.allocations,
        });

        movements.push({
            organizationId,
            branchId: fromBranch._id,
            itemId: item._id,
            type: "transfer_out",
            quantity: qty,
            previousQuantity: taken.previousQuantity,
            newQuantity: taken.newQuantity,
            refId: transferId,
            costPrice: round2(taken.totalCost / qty),
            note: `Transfer ${transferNumber} sent to ${toBranch.name}${note ? ` — ${note}` : ""}`,
            createdBy: userId,
        });
    }

    const [transfer] = await StockTransfer.create([{
        _id: transferId,
        organizationId,
        transferNumber,
        fromBranchId: fromBranch._id,
        toBranchId: toBranch._id,
        status: "sent",
        items: lines,
        totalQuantity: roundQty(lines.reduce((s, l) => s + l.quantity, 0)),
        totalValue: round2(lines.reduce((s, l) => s + l.costValue, 0)),
        note: note || null,
        sentBy: userId,
        sentAt: new Date(),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
    }], { session });

    await StockMovement.create(movements, { session, ordered: true });

    // Ledger #11: stock leaves the sending branch into "in transit".
    await post(session, organizationId, ({ ledger }) => transferSendDraft({ transfer, ledger, userId }));
    return transfer;
}

// ── Receive ────────────────────────────────────────────────────────────────

/**
 * input: { organizationId, userId, transferId, items?: [{itemId, receivedQuantity}],
 *          note?, allowedBranchId? (manager: must be the receiving branch) }
 */
export async function receiveTransfer(input) {
    return runInTransaction((session) => receiveInSession(input, session));
}

async function receiveInSession(input, session) {
    const { organizationId, userId, transferId, items = [], note, allowedBranchId } = input;

    const transfer = await StockTransfer.findOne({ _id: transferId, organizationId }).session(session);
    if (!transfer) throw new AppError(404, "Transfer not found");
    if (allowedBranchId && transfer.toBranchId.toString() !== allowedBranchId.toString()) {
        throw new AppError(403, "You can only receive transfers sent to your branch");
    }
    if (transfer.status !== "sent") {
        throw new AppError(409, `Transfer is already ${transfer.status}`);
    }

    const toBranch = await requireActiveBranch(organizationId, transfer.toBranchId, session, "Receiving branch");
    const fromBranch = await Branch.findOne({ _id: transfer.fromBranchId, organizationId })
        .select("name").session(session).lean();

    const itemDocs = await Item.find({ _id: { $in: transfer.items.map((l) => l.itemId) }, organizationId })
        .session(session).lean();
    const itemMap = new Map(itemDocs.map((i) => [i._id.toString(), i]));

    // Received quantity per item (default: everything that was sent).
    const lineByItem = new Map(transfer.items.map((l) => [l.itemId.toString(), l]));
    const receivedByItem = new Map();
    for (const [index, r] of items.entries()) {
        const key = r.itemId.toString();
        const line = lineByItem.get(key);
        if (!line) throw new AppError(400, `Item ${key} is not part of this transfer`);
        const it = itemMap.get(key);
        if (it) {
            assertQtyForUnit(it.unit, r.receivedQuantity, { field: `items.${index}.receivedQuantity`, itemName: it.name });
        }
        if (roundQty(r.receivedQuantity) > line.quantity + QTY_EPS) {
            // Field path is the line's index in the request body's `items`.
            throw new AppError(400, `Received quantity for "${line.itemName}" cannot be more than sent (${line.quantity})`, {
                code: "BUSINESS_RULE", field: `items.${index}.receivedQuantity`,
            });
        }
        receivedByItem.set(key, roundQty(r.receivedQuantity));
    }

    const movements = [];
    const lineUpdates = [];
    let totalReceived = 0;
    let totalShortfall = 0;
    let totalShortfallValue = 0;

    for (const line of transfer.items) {
        const key = line.itemId.toString();
        const receivedQty = receivedByItem.has(key) ? receivedByItem.get(key) : line.quantity;
        const fallbackCost = line.quantity > 0 ? line.costValue / line.quantity : (itemMap.get(key)?.costPrice ?? 0);
        const { received, shortfallValue } = splitLots(line.batchAllocations ?? [], receivedQty, fallbackCost);
        const shortfall = roundQty(line.quantity - receivedQty);

        if (receivedQty > 0) {
            const added = await addStockLots({
                organizationId,
                branchId: toBranch._id,
                itemId: line.itemId,
                lots: received,
                batchPrefix: `TRF-${shortCode(transfer._id)}`,
                note: `Received from transfer ${transfer.transferNumber}`,
                userId,
                session,
            });
            movements.push({
                organizationId,
                branchId: toBranch._id,
                itemId: line.itemId,
                type: "transfer_in",
                quantity: receivedQty,
                previousQuantity: added.previousQuantity,
                newQuantity: added.newQuantity,
                refId: transfer._id,
                batchId: added.batches.length === 1 ? added.batches[0]._id : null,
                costPrice: round2(added.totalCost / receivedQty),
                note: `Transfer ${transfer.transferNumber} received from ${fromBranch?.name ?? "another branch"}`
                    + (shortfall > 0 ? ` (short by ${shortfall} of ${line.quantity})` : "")
                    + (note ? ` — ${note}` : ""),
                createdBy: userId,
            });
        }

        lineUpdates.push({ receivedQty, shortfall, shortfallValue });
        totalReceived = roundQty(totalReceived + receivedQty);
        totalShortfall = roundQty(totalShortfall + shortfall);
        totalShortfallValue += shortfallValue;
    }

    // Flip the status only if it is still "sent" (a parallel receive/cancel
    // makes this update match nothing, or conflict and retry).
    const set = {
        status: "received",
        receivedBy: userId,
        receivedAt: new Date(),
        receiveNote: note || null,
        totalReceivedQuantity: totalReceived,
        totalShortfallQuantity: totalShortfall,
        totalShortfallValue: round2(totalShortfallValue),
    };
    lineUpdates.forEach((u, i) => {
        set[`items.${i}.receivedQuantity`] = u.receivedQty;
        set[`items.${i}.shortfallQuantity`] = u.shortfall;
        set[`items.${i}.shortfallValue`] = u.shortfallValue;
    });
    const updated = await StockTransfer.findOneAndUpdate(
        { _id: transfer._id, organizationId, status: "sent" },
        { $set: set },
        { returnDocument: "after", session }
    );
    if (!updated) throw new AppError(409, "Transfer was already received or cancelled");

    if (movements.length) await StockMovement.create(movements, { session, ordered: true });

    // Ledger #12: transit cleared, shortfall to stock differences, stock in at the receiving branch.
    await post(session, organizationId, () => transferReceiveDraft({ transfer: updated, userId }));
    return updated;
}

// ── Cancel ─────────────────────────────────────────────────────────────────

/**
 * input: { organizationId, userId, transferId, reason?, allowedBranchId? (manager:
 *          must be the sending branch) }
 */
export async function cancelTransfer(input) {
    return runInTransaction((session) => cancelInSession(input, session));
}

async function cancelInSession(input, session) {
    const { organizationId, userId, transferId, reason, allowedBranchId } = input;

    const transfer = await StockTransfer.findOne({ _id: transferId, organizationId }).session(session);
    if (!transfer) throw new AppError(404, "Transfer not found");
    if (allowedBranchId && transfer.fromBranchId.toString() !== allowedBranchId.toString()) {
        throw new AppError(403, "You can only cancel transfers sent from your branch");
    }
    if (transfer.status !== "sent") {
        throw new AppError(409, `Only transfers in transit can be cancelled (this one is ${transfer.status})`);
    }

    const updated = await StockTransfer.findOneAndUpdate(
        { _id: transfer._id, organizationId, status: "sent" },
        { $set: { status: "cancelled", cancelledBy: userId, cancelledAt: new Date(), cancelReason: reason || null } },
        { returnDocument: "after", session }
    );
    if (!updated) throw new AppError(409, "Transfer was already received or cancelled");

    // The stock goes back to the sending branch even if it was deactivated
    // meanwhile: it was taken from there and must not disappear.
    const movements = [];
    for (const line of transfer.items) {
        const lots = line.batchAllocations?.length
            ? line.batchAllocations.map((a) => ({ quantity: a.quantity, costPrice: a.costPrice }))
            : [{ quantity: line.quantity, costPrice: line.costValue / line.quantity }];
        const added = await addStockLots({
            organizationId,
            branchId: transfer.fromBranchId,
            itemId: line.itemId,
            lots,
            batchPrefix: `TRF-${shortCode(transfer._id)}-RET`,
            note: `Returned: transfer ${transfer.transferNumber} cancelled`,
            userId,
            session,
        });
        movements.push({
            organizationId,
            branchId: transfer.fromBranchId,
            itemId: line.itemId,
            type: "transfer_in",
            quantity: line.quantity,
            previousQuantity: added.previousQuantity,
            newQuantity: added.newQuantity,
            refId: transfer._id,
            batchId: added.batches.length === 1 ? added.batches[0]._id : null,
            costPrice: round2(added.totalCost / line.quantity),
            note: `Transfer ${transfer.transferNumber} cancelled — stock returned to sending branch`
                + (reason ? ` (${reason})` : ""),
            createdBy: userId,
        });
    }
    await StockMovement.create(movements, { session, ordered: true });

    // Ledger #13: the reverse of the send.
    await post(session, organizationId, () => transferCancelDraft({ transfer: updated, userId }));
    return updated;
}
