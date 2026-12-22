import { post, getLedger, ledgerEnabled } from "./ledger/postingService.js";
import { stockCountDraft } from "./ledger/rules.js";
import StockCount from "../Schemas/stockCount.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import Stock from "../Schemas/stock.js";
import { AppError, runInTransaction } from "../utils/transaction.js";
import { requireActiveBranch, currentQuantity } from "./inventoryCore.js";
import { assertQtyForUnit, roundQty, lineAmount } from "../utils/quantity.js";
import { applyAdjustmentStock } from "./adjustmentService.js";

/**
 * Stock counts (stock-taking):
 *   draft     — one line per active item; counted quantities are filled in
 *   submitted — each line's expected quantity is snapshotted from stock
 *   approved  — owner approved: a count_correction adjustment is applied for
 *               every counted line where counted ≠ expected
 *   rejected  — owner rejected; no stock changes
 * Lines left uncounted (countedQuantity null) are ignored.
 */

async function loadCount(organizationId, countId, session, allowedBranchId) {
    const count = await StockCount.findOne({ _id: countId, organizationId }).session(session);
    if (!count) throw new AppError(404, "Stock count not found");
    if (allowedBranchId && count.branchId.toString() !== allowedBranchId.toString()) {
        throw new AppError(404, "Stock count not found");
    }
    return count;
}

/** input: { organizationId, userId, branchId, categoryId?, note? } */
export async function createCount(input) {
    return runInTransaction(async (session) => {
        const { organizationId, userId, branchId, categoryId, note } = input;
        await requireActiveBranch(organizationId, branchId, session);

        const itemFilter = { organizationId, isActive: true };
        if (categoryId) {
            const category = await Category.findOne({ _id: categoryId, organizationId }).session(session).lean();
            if (!category) throw new AppError(400, "Category not found");
            itemFilter.categoryId = categoryId;
        }
        const items = await Item.find(itemFilter).sort({ name: 1 }).session(session).lean();
        if (!items.length) throw new AppError(400, "No active items to count");

        const [count] = await StockCount.create([{
            organizationId, branchId,
            categoryId: categoryId || null,
            status: "draft",
            lines: items.map((i) => ({ itemId: i._id, itemName: i.name })),
            note: note || null,
            createdBy: userId,
        }], { session });
        return count;
    });
}

/** Save counted quantities while the count is a draft. lines: [{ itemId, countedQuantity }] */
export async function saveLines({ organizationId, countId, lines, allowedBranchId }) {
    return runInTransaction(async (session) => {
        const count = await loadCount(organizationId, countId, session, allowedBranchId);
        if (count.status !== "draft") throw new AppError(409, `Stock count is already ${count.status}`);

        const byItem = new Map(count.lines.map((l) => [l.itemId.toString(), l]));
        const units = await Item.find({ _id: { $in: lines.map((l) => l.itemId) }, organizationId })
            .select("unit name").session(session).lean();
        const unitById = new Map(units.map((i) => [i._id.toString(), i]));
        for (const [i, l] of lines.entries()) {
            const line = byItem.get(l.itemId.toString());
            if (!line) throw new AppError(400, `Item ${l.itemId} is not part of this stock count`);
            const it = unitById.get(l.itemId.toString());
            if (it && l.countedQuantity !== null && l.countedQuantity !== undefined) {
                assertQtyForUnit(it.unit, l.countedQuantity, { field: `lines.${i}.countedQuantity`, itemName: it.name });
            }
            line.countedQuantity = l.countedQuantity === null || l.countedQuantity === undefined
                ? l.countedQuantity : roundQty(l.countedQuantity);
        }
        await count.save({ session });
        return count;
    });
}

/** Snapshot each line's expected quantity from current stock. */
export async function submitCount({ organizationId, userId, countId, allowedBranchId }) {
    return runInTransaction(async (session) => {
        const count = await loadCount(organizationId, countId, session, allowedBranchId);
        if (count.status !== "draft") throw new AppError(409, `Stock count is already ${count.status}`);
        if (!count.lines.some((l) => l.countedQuantity !== null && l.countedQuantity !== undefined)) {
            throw new AppError(400, "Enter at least one counted quantity before submitting");
        }

        const stocks = await Stock.find({
            organizationId, branchId: count.branchId, itemId: { $in: count.lines.map((l) => l.itemId) },
        }).session(session).lean();
        const qtyByItem = new Map(stocks.map((s) => [s.itemId.toString(), s.quantity]));

        for (const line of count.lines) {
            line.expectedQuantity = roundQty(qtyByItem.get(line.itemId.toString()) ?? 0);
            line.difference = line.countedQuantity === null || line.countedQuantity === undefined
                ? null
                : roundQty(line.countedQuantity - line.expectedQuantity);
        }
        count.status = "submitted";
        count.submittedBy = userId;
        count.submittedAt = new Date();
        await count.save({ session });
        return count;
    });
}

/**
 * Owner approves: for every counted line where counted ≠ expected, apply
 * delta = counted − expected to the current stock as a count_correction
 * adjustment. A removal larger than what is in stock now is clamped to zero
 * and noted on the line.
 */
export async function approveCount({ organizationId, userId, countId }) {
    return runInTransaction(async (session) => {
        const count = await StockCount.findOneAndUpdate(
            { _id: countId, organizationId, status: "submitted" },
            { $set: { status: "approved", approvedBy: userId, approvedAt: new Date() } },
            { returnDocument: "after", session }
        );
        if (!count) {
            const exists = await StockCount.findOne({ _id: countId, organizationId }).session(session).lean();
            if (!exists) throw new AppError(404, "Stock count not found");
            throw new AppError(409, exists.status === "draft"
                ? "Submit the stock count before approving it"
                : `Stock count is already ${exists.status}`);
        }
        await requireActiveBranch(organizationId, count.branchId, session);

        const toCorrect = count.lines.filter((l) => l.difference !== null && l.difference !== undefined && l.difference !== 0);
        const items = await Item.find({ _id: { $in: toCorrect.map((l) => l.itemId) }, organizationId })
            .session(session).lean();
        const itemMap = new Map(items.map((i) => [i._id.toString(), i]));

        // One ledger read for the whole count; the lines post ONE aggregated entry below.
        const ledger = ledgerEnabled() ? await getLedger(session, organizationId) : null;
        const applied = [];

        for (const line of count.lines) {
            if (line.difference === null || line.difference === undefined) {
                line.resultNote = "Not counted";
                continue;
            }
            if (line.difference === 0) {
                line.appliedChange = 0;
                continue;
            }
            const item = itemMap.get(line.itemId.toString());
            if (!item) {
                line.appliedChange = 0;
                line.resultNote = "Item no longer exists; not adjusted";
                continue;
            }

            let change = line.difference;
            let clampNote = null;
            if (change < 0) {
                const available = await currentQuantity(organizationId, count.branchId, item._id, session);
                if (roundQty(-change) > available) {
                    clampNote = `Removal of ${roundQty(-change)} clamped to ${available} (only ${available} in stock at approval)`;
                    change = -available;
                }
            }
            if (change === 0) {
                line.appliedChange = 0;
                line.resultNote = clampNote || "No change";
                continue;
            }

            const unitCost = Number(item.costPrice) || 0;
            const [adj] = await StockAdjustment.create([{
                organizationId,
                branchId: count.branchId,
                itemId: item._id,
                itemName: item.name,
                quantityChange: change,
                reason: "count_correction",
                note: `Stock count ${count._id.toString().slice(-6).toUpperCase()}: counted ${line.countedQuantity}, expected ${line.expectedQuantity}`
                    + (clampNote ? `. ${clampNote}` : ""),
                status: "applied",
                unitCost,
                value: lineAmount(Math.abs(change), unitCost),
                stockCountId: count._id,
                createdBy: userId,
                approvedBy: userId,
                approvedAt: new Date(),
            }], { session });
            await applyAdjustmentStock(adj, item, userId, session, { skipPost: true });
            await adj.save({ session });
            applied.push(adj);

            line.appliedChange = change;
            line.adjustmentId = adj._id;
            line.resultNote = clampNote;
        }

        await count.save({ session });
        if (ledger && applied.length) {
            await post(session, organizationId, () => stockCountDraft({ count, adjustments: applied, ledger, userId }), { ledger });
        }
        return count;
    });
}

/** Owner rejects a draft or submitted count. */
export async function rejectCount({ organizationId, userId, countId, reason }) {
    return runInTransaction(async (session) => {
        const count = await StockCount.findOneAndUpdate(
            { _id: countId, organizationId, status: { $in: ["draft", "submitted"] } },
            { $set: { status: "rejected", rejectedBy: userId, rejectedAt: new Date(), rejectionReason: reason || null } },
            { returnDocument: "after", session }
        );
        if (!count) {
            const exists = await StockCount.findOne({ _id: countId, organizationId }).session(session).lean();
            if (!exists) throw new AppError(404, "Stock count not found");
            throw new AppError(409, `Stock count is already ${exists.status}`);
        }
        return count;
    });
}
