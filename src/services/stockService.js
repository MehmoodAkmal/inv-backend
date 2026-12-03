import Stock from "../Schemas/stock.js";
import StockMovement from "../Schemas/stockMovement.js";
import StockBatch from "../Schemas/stockBatch.js";
import Item from "../Schemas/item.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction } from "../utils/transaction.js";

/**
 * Stock in (purchase received): creates a FIFO batch, adds to the branch's
 * stock total and writes the movement record, all in one transaction.
 * The total is updated with $inc, so two purchases saved at the same moment
 * both count.
 */
export async function addStock(input) {
    return runInTransaction((session) => addStockInSession(input, session));
}

async function addStockInSession(input, session) {
    const { organizationId, userId, itemId, branchId, quantity, costPrice, sellingPrice, batchNumber, note } = input;

    const item = await Item.findOne({ _id: itemId, organizationId, isActive: true }).session(session);
    if (!item) throw new AppError(400, "Invalid item");

    const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true }).session(session).lean();
    if (!branch) throw new AppError(400, "Invalid branch");

    const batchCost = costPrice !== undefined ? Number(costPrice) : item.costPrice;
    const batchCode = batchNumber && batchNumber.trim()
        ? batchNumber.trim().toUpperCase()
        : `BATCH-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 900 + 100)}`;

    const [batch] = await StockBatch.create([{
        organizationId, branchId, itemId,
        batchNumber: batchCode,
        costPrice: batchCost,
        initialQuantity: quantity,
        remainingQuantity: quantity,
        status: "active",
        note: note || null,
        createdBy: userId,
    }], { session });

    const stock = await Stock.findOneAndUpdate(
        { organizationId, branchId, itemId },
        { $inc: { quantity } },
        { returnDocument: "after", upsert: true, session, setDefaultsOnInsert: false }
    );

    if (costPrice !== undefined || sellingPrice !== undefined) {
        if (costPrice !== undefined) item.costPrice = batchCost;
        if (sellingPrice !== undefined) item.sellingPrice = Number(sellingPrice);
        await item.save({ session });
    }

    const [movement] = await StockMovement.create([{
        organizationId, branchId, itemId,
        type: "purchase",
        quantity,
        previousQuantity: stock.quantity - quantity,
        newQuantity: stock.quantity,
        refId: batch._id,
        batchId: batch._id,
        costPrice: batchCost,
        note: note || null,
        createdBy: userId,
    }], { session });

    return { stock, batch, movement };
}
