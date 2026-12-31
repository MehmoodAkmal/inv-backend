/**
 * Who may see what the shop paid for its goods (purchase cost), and how to
 * take cost fields out of a response (QA phase 1, item 8).
 *
 * canSeeCost(req): the owner (admin / superAdmin), or anybody who may add
 * purchases (`stock.addPurchase`, they type the cost themselves) or see profit
 * (`reports.profitLoss`). A cashier has neither by default, so a cashier never
 * receives a cost, margin or batch cost from the API. The owner can switch
 * either right on for a person in Access rights.
 *
 * The strip helpers only remove keys, never change other values, so the
 * Counter, receipts, returns and day close (which never read cost on the
 * client) keep working. They accept plain objects (`.lean()`), never mutate
 * their input, and pass null/undefined through.
 */
import { getResolvedPermissions } from "../middleware/checkPermission.js";

export async function canSeeCost(req) {
    const role = req.user?.role;
    if (role === "admin" || role === "superAdmin") return true;
    // checkPermission already resolved them on every touched route; the
    // fallback keeps the helper safe on a route that has no checkPermission.
    const perms = req.permissions !== undefined
        ? req.permissions
        : await getResolvedPermissions({
            organizationId: req.user?.organizationId, role, userId: req.user?.id,
        });
    // null = unrestricted (admin) was handled above
    return Boolean(perms?.stock?.addPurchase || perms?.reports?.profitLoss);
}

/** Profit: the owner, or reports.profitLoss. Only on routes that ran checkPermission. */
export function canSeeProfit(req) {
    return req.user?.role === "admin" || Boolean(req.permissions?.reports?.profitLoss);
}

const omit = (obj, keys) => {
    if (!obj || typeof obj !== "object") return obj;
    const out = { ...obj };
    for (const k of keys) delete out[k];
    return out;
};

const mapLines = (lines, fn) => (Array.isArray(lines) ? lines.map(fn) : lines);

/** Item: costPrice. Also works on a populated `itemId` (plain object only). */
export const stripItemCost = (item) => omit(item, ["costPrice"]);

const stripPopulatedItem = (ref) =>
    (ref && typeof ref === "object" && !Array.isArray(ref) && ref._bsontype === undefined && ref.name !== undefined
        ? stripItemCost(ref)
        : ref);

/** Sale: per-line costPriceAtSale and batchAllocations (FIFO lots with cost). */
export const stripSaleCost = (sale) => {
    if (!sale) return sale;
    const out = { ...sale };
    out.items = mapLines(sale.items, (l) => omit(l, ["costPriceAtSale", "batchAllocations"]));
    if (out.items === undefined) delete out.items;
    return out;
};

/** Stock row (GET /stock): the populated item's costPrice. */
export const stripStockRowCost = (row) => {
    if (!row) return row;
    return { ...row, itemId: stripPopulatedItem(row.itemId) };
};

/** StockBatch: costPrice and value, plus the populated item's costPrice. */
export const stripBatchCost = (batch) => {
    if (!batch) return batch;
    const out = omit(batch, ["costPrice", "value"]);
    if (out.reversals) out.reversals = mapLines(out.reversals, (r) => omit(r, ["value"]));
    if (out.itemId !== undefined) out.itemId = stripPopulatedItem(out.itemId);
    return out;
};

/** StockMovement: costPrice, and the value of a stock in taken back. */
export const stripMovementCost = (movement) => omit(movement, ["costPrice", "value"]);

/** StockTransfer: value sent, shortfall value, per-line cost and lots. */
export const stripTransferCost = (transfer) => {
    if (!transfer) return transfer;
    const out = omit(transfer, ["totalValue", "totalShortfallValue"]);
    out.items = mapLines(transfer.items, (l) => omit(l, ["costValue", "shortfallValue", "batchAllocations"]));
    if (out.items === undefined) delete out.items;
    return out;
};

/** SaleReturn: cost of goods returned, written-off cost, lots with cost. */
export const stripReturnCost = (ret) => {
    if (!ret) return ret;
    const out = omit(ret, ["totalCost", "writtenOffCost"]);
    out.items = mapLines(ret.items, (l) => omit(l, ["costValue", "batchAllocations"]));
    if (out.items === undefined) delete out.items;
    return out;
};

/** StockAdjustment: unit cost, value, FIFO cost and lots. */
export const stripAdjustmentCost = (adj) =>
    omit(adj, ["unitCost", "value", "costValue", "batchAllocations"]);

/** Mongoose doc or plain object -> plain object (for responses built from docs). */
export const plain = (doc) => (doc && typeof doc.toObject === "function" ? doc.toObject() : doc);

/**
 * Apply `fn` to one document or to an array of them, only when `hide` is true
 * (Mongoose documents are turned into plain objects first). With `hide` false
 * the input is returned untouched.
 */
export const stripWhen = (hide, fn, docOrList) => {
    if (!hide) return docOrList;
    return Array.isArray(docOrList) ? docOrList.map((d) => fn(plain(d))) : fn(plain(docOrList));
};
