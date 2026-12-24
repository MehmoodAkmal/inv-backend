import { post, getLedger, ledgerEnabled } from "./ledger/postingService.js";
import { stockCountDraft } from "./ledger/rules.js";
import StockCount from "../Schemas/stockCount.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import { AppError, runInTransaction } from "../utils/transaction.js";
import { requireActiveBranch } from "./inventoryCore.js";
import { assertQtyForUnit, roundQty, lineAmount } from "../utils/quantity.js";
import { applyAdjustmentStock } from "./adjustmentService.js";
import { workOutLines, isCounted } from "./countMovements.js";

/**
 * Stock counts (stock-taking):
 *   draft     — one line per active item; counted quantities are filled in
 *   submitted — each line is worked out: expected quantity and difference
 *   approved  — owner approved: the lines are worked out again and a
 *               count_correction adjustment is applied for every counted line
 *               where counted ≠ expected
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

/**
 * When a line was counted, from the seconds the app sends (its own clock is
 * not trusted): never before the count was started, never after now. Without
 * them both times stay empty and the line is taken as counted at Submit.
 * Saving again moves the last edit and keeps the earliest first edit, unless
 * the person counted it afresh (`recount`).
 */
function setCountTimes(line, { secondsSinceFirstEdit, secondsSinceLastEdit, recount }, { startedAt, now }) {
    if (!isCounted(line) || secondsSinceLastEdit === undefined) {
        line.countedAt = null;
        line.firstCountedAt = null;
        return;
    }
    const at = (seconds) => new Date(Math.min(now, Math.max(startedAt.getTime(), now - seconds * 1000)));
    const first = at(secondsSinceFirstEdit);
    const keep = !recount && line.firstCountedAt && line.firstCountedAt < first;
    line.countedAt = at(secondsSinceLastEdit);
    if (!keep) line.firstCountedAt = first;
}

/**
 * Save counted quantities while the count is a draft.
 * lines: [{ itemId, countedQuantity, secondsSinceFirstEdit?, secondsSinceLastEdit?, recount? }]
 */
export async function saveLines({ organizationId, countId, lines, allowedBranchId }) {
    const now = Date.now(); // the seconds are counted back from the request, not from a retry of the transaction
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
            setCountTimes(line, l, { startedAt: count.createdAt, now });
        }
        await count.save({ session });
        return count;
    });
}

/** Work out each line against the stock now. */
export async function submitCount({ organizationId, userId, countId, allowedBranchId }) {
    return runInTransaction(async (session) => {
        // Before the first read: a sale saved while this runs is then either in
        // the stock read below or after this time, never lost between the two.
        const now = new Date();
        const count = await loadCount(organizationId, countId, session, allowedBranchId);
        if (count.status !== "draft") throw new AppError(409, `Stock count is already ${count.status}`);
        if (!count.lines.some(isCounted)) {
            throw new AppError(400, "Enter at least one counted quantity before submitting");
        }

        await workOutLines(count, { defaultCountedAt: now, session });
        count.status = "submitted";
        count.submittedBy = userId;
        count.submittedAt = now;
        await count.save({ session });
        return count;
    });
}

/**
 * Owner approves: the lines are worked out again (goods may have moved, or a
 * late offline sale may have arrived, since Submit), then for every counted
 * line where counted ≠ expected, delta = counted − expected is applied to the
 * current stock as a count_correction adjustment. So stock becomes the counted
 * quantity plus what moved after counting. When more left after counting than
 * was counted, stock stops at zero and the line says so.
 *
 * Returns { count, changedSinceSubmit }: how many lines have another
 * difference than the owner saw.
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

        const seen = count.lines.map((l) => l.difference);
        // Submitted before count times existed: counted at Submit.
        const stockNow = await workOutLines(count, { defaultCountedAt: count.submittedAt ?? count.createdAt, session });
        const changedSinceSubmit = count.lines.filter((l, i) => (l.difference ?? null) !== (seen[i] ?? null)).length;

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
                const available = Math.max(0, stockNow.get(line.itemId.toString()) ?? 0);
                if (roundQty(-change) > available) {
                    clampNote = `Removal of ${roundQty(-change)} clamped to ${available} (only ${available} in stock at approval)`;
                    change = roundQty(-available);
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
        return { count, changedSinceSubmit };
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
