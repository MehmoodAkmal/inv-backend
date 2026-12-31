import Branch from "../Schemas/branch.js";
import Item from "../Schemas/item.js";
import Category from "../Schemas/category.js";
import Sale from "../Schemas/sale.js";
import SaleReturn from "../Schemas/saleReturn.js";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import StockMovement from "../Schemas/stockMovement.js";
import StockAdjustment from "../Schemas/stockAdjustment.js";
import StockTransfer from "../Schemas/stockTransfer.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import {
    r2, pct, growthPct, scope, emptyTotals, summaryFrom, profitLossFrom,
    loadPeriodTotals, moneyOwedByBranch, seriesList, isZeroTotals,
} from "./reportCore.js";
import { roundQty } from "../utils/quantity.js";
import { localDateString, daysBetween, businessTimeZone } from "../utils/period.js";
import { owedToSuppliers, supplierDues as supplierDuesData } from "./supplierService.js";

/**
 * Period reports (/api/v1/reports/period/...). Each function takes
 *   { orgId (ObjectId), branchId (ObjectId|null), period, compareTo (period|null), ... }
 * and returns { data, compare, source?, compareSource? } — the controller
 * adds the period labels. Every field is documented in routes/reportRoutes.js.
 */

async function branchNames(orgId) {
    const branches = await Branch.find({ organizationId: orgId }).select("name isActive").lean();
    return new Map(branches.map((b) => [String(b._id), b]));
}

/** Branches to list side by side: every active branch plus any other branch with figures. */
function branchesToShow(names, byBranch) {
    const ids = new Set([...names.values()].filter((b) => b.isActive).map((b) => String(b._id)));
    for (const [k, t] of byBranch) if (!isZeroTotals(t)) ids.add(k);
    return [...ids];
}

// ── 1. Business summary ────────────────────────────────────────────────────

async function businessSummaryData(orgId, branchId, period, names, owed) {
    const pt = await loadPeriodTotals({ orgId, branchId, period });
    const s = summaryFrom(pt.total);

    let bestBranch = null;
    let worstBranch = null;
    if (!branchId) {
        const rows = branchesToShow(names, pt.byBranch).map((id) => ({
            branchId: id,
            branchName: names.get(id)?.name ?? "Unknown branch",
            netSales: summaryFrom(pt.byBranch.get(id) ?? emptyTotals()).netSales,
            netProfit: summaryFrom(pt.byBranch.get(id) ?? emptyTotals()).netProfit,
        })).sort((a, b) => b.netProfit - a.netProfit);
        if (rows.length) {
            bestBranch = rows[0];
            worstBranch = rows[rows.length - 1];
        }
    }

    const owedTotal = [...owed.values()].reduce((sum, o) => sum + o.amount, 0);
    return {
        source: pt.source,
        closedMonths: pt.closedMonths,
        data: {
            ...s,
            moneyOwedNow: r2(owedTotal),
            seriesUnit: pt.buckets.unit,
            series: seriesList(pt.buckets.keys, pt.series),
            bestBranch,
            worstBranch,
        },
    };
}

export async function businessSummary({ orgId, branchId, period, compareTo }) {
    const [names, owed, supplierOwed] = await Promise.all([
        branchNames(orgId), moneyOwedByBranch(orgId, branchId), owedToSuppliers(orgId),
    ]);
    const cur = await businessSummaryData(orgId, branchId, period, names, owed);
    const cmp = compareTo ? await businessSummaryData(orgId, branchId, compareTo, names, owed) : null;
    // owedToSuppliers: snapshot of now, whole organization (suppliers have no
    // branch), same value in `compare`. Profit viewers only (controller).
    return {
        source: cur.source,
        closedMonths: cur.closedMonths,
        compareSource: cmp?.source ?? null,
        data: { ...cur.data, owedToSuppliers: supplierOwed },
        compare: cmp ? { ...cmp.data, owedToSuppliers: supplierOwed } : null,
    };
}

// ── 2. Branch performance (owner only) ─────────────────────────────────────

function branchRows(pt, names, owed) {
    const totalSales = summaryFrom(pt.total).netSales;
    return branchesToShow(names, pt.byBranch).map((id) => {
        const s = summaryFrom(pt.byBranch.get(id) ?? emptyTotals());
        return {
            branchId: id,
            branchName: names.get(id)?.name ?? "Unknown branch",
            isActive: names.get(id)?.isActive ?? false,
            ...s,
            moneyOwedNow: owed.get(id)?.amount ?? 0,
            shareOfSalesPct: pct(s.netSales, totalSales),
        };
    });
}

export async function branchPerformance({ orgId, period, compareTo }) {
    const [names, owed] = await Promise.all([branchNames(orgId), moneyOwedByBranch(orgId, null)]);
    const cur = await loadPeriodTotals({ orgId, period, withSeries: false });
    const prev = compareTo ? await loadPeriodTotals({ orgId, period: compareTo, withSeries: false }) : null;

    const prevRows = prev ? new Map(branchRows(prev, names, owed).map((r) => [r.branchId, r])) : null;
    const rows = branchRows(cur, names, owed).map((r) => {
        const p = prevRows?.get(r.branchId);
        return {
            ...r,
            growth: prev ? {
                netSalesPct: growthPct(r.netSales, p?.netSales ?? 0),
                grossProfitPct: growthPct(r.grossProfit, p?.grossProfit ?? 0),
                netProfitPct: growthPct(r.netProfit, p?.netProfit ?? 0),
            } : null,
        };
    }).sort((a, b) => b.netProfit - a.netProfit);

    const owedTotal = r2([...owed.values()].reduce((s, o) => s + o.amount, 0));
    const shape = (pt, list) => ({
        branches: list,
        total: { ...summaryFrom(pt.total), moneyOwedNow: owedTotal },
    });

    return {
        source: cur.source,
        closedMonths: cur.closedMonths,
        compareSource: prev?.source ?? null,
        data: shape(cur, rows),
        compare: prev
            ? shape(prev, branchRows(prev, names, owed).map((r) => ({ ...r, growth: null }))
                .sort((a, b) => b.netProfit - a.netProfit))
            : null,
    };
}

// ── 3. Profit & loss ───────────────────────────────────────────────────────

async function profitLossData(orgId, branchId, period, names) {
    const pt = await loadPeriodTotals({ orgId, branchId, period, withSeries: false });
    const ids = branchId ? [String(branchId)] : branchesToShow(names, pt.byBranch);
    return {
        source: pt.source,
        closedMonths: pt.closedMonths,
        data: {
            total: profitLossFrom(pt.total),
            branches: ids.map((id) => ({
                branchId: id,
                branchName: names.get(id)?.name ?? "Unknown branch",
                ...profitLossFrom(pt.byBranch.get(id) ?? emptyTotals()),
            })).sort((a, b) => b.netProfit - a.netProfit),
        },
    };
}

export async function profitLoss({ orgId, branchId, period, compareTo }) {
    const names = await branchNames(orgId);
    const cur = await profitLossData(orgId, branchId, period, names);
    const cmp = compareTo ? await profitLossData(orgId, branchId, compareTo, names) : null;
    return {
        source: cur.source,
        closedMonths: cur.closedMonths,
        compareSource: cmp?.source ?? null,
        data: cur.data,
        compare: cmp?.data ?? null,
    };
}

// ── 4. Stock ───────────────────────────────────────────────────────────────

export const SLOW_MOVER_DAYS = 60;

const emptyMovements = () => ({
    purchased: { units: 0, value: 0 },
    purchaseUndone: { units: 0, value: 0 }, // wrong stock in (or opening stock) taken back, on the day it was undone
    openingStock: { units: 0, value: 0 },
    sold: { units: 0 },
    transferredIn: { units: 0 },
    transferredOut: { units: 0 },
    transferCancelledBack: { units: 0 },
    returnedByCustomers: { units: 0 },
    // Moved to a product sold loose: the same goods, so neither bought, sold nor lost.
    // Out is in the old unit (bags), in is in the new one (kg).
    repackedOut: { units: 0 },
    repackedIn: { units: 0 },
    adjusted: { added: 0, removed: 0, net: 0, valueAdded: 0, valueRemoved: 0, byReason: [] },
});

/** Stock movements in a period, per branch and total. */
async function stockMovements(orgId, branchId, range) {
    const base = scope(orgId, branchId);
    const createdAt = { $gte: range.start, $lt: range.end };

    const [moves, adjustments] = await Promise.all([
        StockMovement.aggregate([
            { $match: { ...base, createdAt, type: { $ne: "adjustment" } } },
            // A cancelled transfer books the stock back into the sending branch
            // as "transfer_in"; tell those apart from real arrivals.
            { $lookup: {
                from: "stocktransfers", localField: "refId", foreignField: "_id", as: "transfer",
                pipeline: [{ $project: { fromBranchId: 1 } }],
            }},
            { $addFields: {
                kind: { $cond: [
                    { $and: [ { $eq: ["$type", "purchase"] }, { $eq: ["$kind", "opening"] } ] },
                    "opening",
                { $cond: [
                    { $and: [
                        { $eq: ["$type", "transfer_in"] },
                        { $eq: [{ $arrayElemAt: ["$transfer.fromBranchId", 0] }, "$branchId"] },
                    ] },
                    "transfer_cancelled", "$type",
                ] } ] },
            }},
            { $group: {
                _id: { b: "$branchId", k: "$kind" },
                units: { $sum: "$quantity" },
                value: { $sum: { $ifNull: ["$value", { $multiply: ["$quantity", { $ifNull: ["$costPrice", 0] }] }] } },
            }},
        ]),
        StockAdjustment.aggregate([
            { $match: { ...base, status: "applied", appliedAt: { $gte: range.start, $lt: range.end } } },
            { $group: {
                _id: { b: "$branchId", r: "$reason" },
                added: { $sum: { $cond: [{ $gt: ["$quantityChange", 0] }, "$quantityChange", 0] } },
                removed: { $sum: { $cond: [{ $lt: ["$quantityChange", 0] }, { $multiply: ["$quantityChange", -1] }, 0] } },
                valueAdded: { $sum: { $cond: [{ $gt: ["$quantityChange", 0] }, { $ifNull: ["$costValue", "$value"] }, 0] } },
                valueRemoved: { $sum: { $cond: [{ $lt: ["$quantityChange", 0] }, { $ifNull: ["$costValue", "$value"] }, 0] } },
            }},
        ]),
    ]);

    const byBranch = new Map();
    const total = emptyMovements();
    const get = (b) => {
        const k = String(b);
        if (!byBranch.has(k)) byBranch.set(k, emptyMovements());
        return byBranch.get(k);
    };
    const KIND = {
        purchase: "purchased", opening: "openingStock", sale: "sold", transfer_in: "transferredIn", transfer_out: "transferredOut",
        transfer_cancelled: "transferCancelledBack", sale_return: "returnedByCustomers",
        purchase_reversal: "purchaseUndone", repack_out: "repackedOut", repack_in: "repackedIn",
    };
    for (const m of moves) {
        const field = KIND[m._id.k];
        if (!field) continue;
        for (const target of [get(m._id.b), total]) {
            target[field].units = roundQty(target[field].units + m.units);
            if ("value" in target[field]) target[field].value = r2(target[field].value + m.value);
        }
    }
    for (const a of adjustments) {
        for (const target of [get(a._id.b), total]) {
            const adj = target.adjusted;
            adj.added = roundQty(adj.added + a.added);
            adj.removed = roundQty(adj.removed + a.removed);
            adj.net = roundQty(adj.added - adj.removed);
            adj.valueAdded = r2(adj.valueAdded + a.valueAdded);
            adj.valueRemoved = r2(adj.valueRemoved + a.valueRemoved);
            let row = adj.byReason.find((x) => x.reason === a._id.r);
            if (!row) {
                row = { reason: a._id.r, added: 0, removed: 0, valueAdded: 0, valueRemoved: 0 };
                adj.byReason.push(row);
            }
            row.added = roundQty(row.added + a.added);
            row.removed = roundQty(row.removed + a.removed);
            row.valueAdded = r2(row.valueAdded + a.valueAdded);
            row.valueRemoved = r2(row.valueRemoved + a.valueRemoved);
        }
    }
    return { total, byBranch };
}

/** Open lots per branch and product: { _id: { b, i }, units, value }. */
const openLots = (base) => StockBatch.aggregate([
    { $match: { ...base, status: "active", remainingQuantity: { $gt: 0 } } },
    { $group: {
        _id: { b: "$branchId", i: "$itemId" },
        units: { $sum: "$remainingQuantity" },
        value: { $sum: { $multiply: ["$remainingQuantity", "$costPrice"] } },
    }},
]);
const lotsByKey = (lots) => new Map(lots.map((l) => [`${l._id.b}:${l._id.i}`, l]));

/**
 * What one stock row is worth. Lots cover the stock; any stock without lots
 * (added before lots existed) is valued at the item's cost price.
 */
function stockRowValue(quantity, lot, item) {
    const lotUnits = roundQty(lot?.units ?? 0);
    const lotValue = lot?.value ?? 0;
    if (quantity >= lotUnits) return r2(lotValue + (quantity - lotUnits) * (item.costPrice ?? 0));
    return r2(lotUnits ? (lotValue * quantity) / lotUnits : 0);
}

/** Branch values are rounded first, then added up. */
const sumBranchValues = (values) => r2(values.reduce((s, v) => s + r2(v), 0));

/** Only the stock value of stockSnapshot, for Home: the same figure from three small reads. */
export async function stockValueNow(orgId, branchId) {
    const base = scope(orgId, branchId);
    const [stocks, lots, items] = await Promise.all([
        Stock.find({ ...base, quantity: { $ne: 0 } }).select("branchId itemId quantity").lean(),
        openLots(base),
        Item.find({ organizationId: orgId }).select("costPrice").lean(),
    ]);
    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const lotMap = lotsByKey(lots);
    const byBranch = new Map();
    for (const s of stocks) {
        const item = itemMap.get(String(s.itemId));
        if (!item) continue;
        const b = String(s.branchId);
        byBranch.set(b, (byBranch.get(b) ?? 0) + stockRowValue(s.quantity, lotMap.get(`${b}:${s.itemId}`), item));
    }
    return sumBranchValues([...byBranch.values()]);
}

/** Current stock (snapshot): value at lot cost, units, low/out of stock, slow movers. */
async function stockSnapshot(orgId, branchId, names, now) {
    const base = scope(orgId, branchId);
    const since = new Date(now.getTime() - SLOW_MOVER_DAYS * 86400000);

    const [stocks, lots, items, recentSales, inTransit] = await Promise.all([
        Stock.find(base).select("branchId itemId quantity").lean(),
        openLots(base),
        Item.find({ organizationId: orgId }).select("name sku unit pack costPrice reorderLevel isActive").lean(),
        StockMovement.aggregate([
            { $match: { ...base, type: "sale", createdAt: { $gte: since } } },
            { $group: { _id: { b: "$branchId", i: "$itemId" } } },
        ]),
        StockTransfer.aggregate([
            { $match: { organizationId: orgId, status: "sent", ...(branchId ? { toBranchId: branchId } : {}) } },
            { $group: { _id: null, transfers: { $sum: 1 }, units: { $sum: "$totalQuantity" }, value: { $sum: "$totalValue" } } },
        ]),
    ]);

    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const lotMap = lotsByKey(lots);
    const soldRecently = new Set(recentSales.map((r) => `${r._id.b}:${r._id.i}`));

    const perBranch = new Map();
    const branchRow = (b) => {
        const k = String(b);
        if (!perBranch.has(k)) {
            perBranch.set(k, {
                branchId: k, branchName: names.get(k)?.name ?? "Unknown branch",
                stockValue: 0, units: 0, itemsInStock: 0,
                lowStockCount: 0, outOfStockCount: 0, slowMoverCount: 0,
            });
        }
        return perBranch.get(k);
    };
    for (const b of names.values()) if (b.isActive && (!branchId || String(b._id) === String(branchId))) branchRow(b._id);

    const lowStock = [];
    const outOfStock = [];
    const slowMovers = [];

    for (const s of stocks) {
        const item = itemMap.get(String(s.itemId));
        if (!item) continue;
        const key = `${s.branchId}:${s.itemId}`;
        const value = stockRowValue(s.quantity, lotMap.get(key), item);

        const row = branchRow(s.branchId);
        row.stockValue += value;
        row.units = roundQty(row.units + s.quantity);
        if (s.quantity > 0) row.itemsInStock += 1;
        if (!item.isActive) continue;

        const entry = {
            itemId: String(item._id), itemName: item.name, sku: item.sku ?? null, unit: item.unit, ...(item.pack ? { pack: item.pack } : {}),
            branchId: String(s.branchId), branchName: row.branchName,
            quantity: s.quantity, reorderLevel: item.reorderLevel ?? 0,
        };
        if (s.quantity <= 0) {
            outOfStock.push(entry);
            row.outOfStockCount += 1;
        } else if (s.quantity <= (item.reorderLevel ?? 0)) {
            lowStock.push(entry);
            row.lowStockCount += 1;
        }
        if (s.quantity > 0 && !soldRecently.has(key)) {
            slowMovers.push({ ...entry, stockValue: value, lastSoldAt: null });
            row.slowMoverCount += 1;
        }
    }

    if (slowMovers.length) {
        const last = await StockMovement.aggregate([
            { $match: { ...base, type: "sale", itemId: { $in: [...new Set(slowMovers.map((s) => s.itemId))].map((i) => itemMap.get(i)._id) } } },
            { $group: { _id: { b: "$branchId", i: "$itemId" }, at: { $max: "$createdAt" } } },
        ]);
        const lastMap = new Map(last.map((l) => [`${l._id.b}:${l._id.i}`, l.at]));
        for (const s of slowMovers) s.lastSoldAt = lastMap.get(`${s.branchId}:${s.itemId}`) ?? null;
    }

    const branches = [...perBranch.values()].map((b) => ({ ...b, stockValue: r2(b.stockValue) }))
        .sort((a, b) => b.stockValue - a.stockValue);
    const t = inTransit[0];
    return {
        stockValue: sumBranchValues(branches.map((b) => b.stockValue)),
        units: branches.reduce((s, b) => s + b.units, 0),
        inTransit: { transfers: t?.transfers ?? 0, units: t?.units ?? 0, value: r2(t?.value ?? 0) },
        branches,
        lowStock: lowStock.sort((a, b) => a.quantity - b.quantity),
        outOfStock,
        slowMovers: slowMovers.sort((a, b) => b.stockValue - a.stockValue),
    };
}

function movementBlock(m, names, branchId) {
    const ids = new Set([...m.byBranch.keys()]);
    if (branchId) ids.add(String(branchId));
    return {
        total: m.total,
        branches: [...ids]
            .filter((id) => !branchId || id === String(branchId))
            .map((id) => ({ branchId: id, branchName: names.get(id)?.name ?? "Unknown branch", ...(m.byBranch.get(id) ?? emptyMovements()) })),
    };
}

/**
 * Stock report. The stock on hand (value, units, low/out of stock, slow
 * movers) is a snapshot of now; `movements` cover the period. `compare`
 * holds only the movements of the compare period (a past snapshot of stock
 * on hand is not kept).
 */
export async function stockReport({ orgId, branchId, period, compareTo, now = new Date() }) {
    const names = await branchNames(orgId);
    const [snapshot, moves, prevMoves] = await Promise.all([
        stockSnapshot(orgId, branchId, names, now),
        stockMovements(orgId, branchId, period),
        compareTo ? stockMovements(orgId, branchId, compareTo) : null,
    ]);
    return {
        data: {
            onHand: snapshot,
            slowMoverDays: SLOW_MOVER_DAYS,
            movements: movementBlock(moves, names, branchId),
        },
        compare: prevMoves ? { movements: movementBlock(prevMoves, names, branchId) } : null,
    };
}

// ── 5. Product sales ───────────────────────────────────────────────────────

async function productSalesData(orgId, branchId, period, categoryItemIds) {
    const createdAt = { $gte: period.start, $lt: period.end };
    const base = scope(orgId, branchId);
    const itemFilter = categoryItemIds ? { "items.itemId": { $in: categoryItemIds } } : null;

    const [sold, returned] = await Promise.all([
        Sale.aggregate([
            { $match: { ...base, createdAt, ...(itemFilter ?? {}) } },
            { $unwind: "$items" },
            ...(itemFilter ? [{ $match: itemFilter }] : []),
            { $group: {
                _id: "$items.itemId",
                itemName: { $last: "$items.itemName" },
                units: { $sum: "$items.quantity" },
                gross: { $sum: "$items.lineTotal" },
                // The sale's discount is shared over its lines by value.
                discountShare: { $sum: { $cond: [
                    { $gt: ["$subtotal", 0] },
                    { $divide: [{ $multiply: ["$items.lineTotal", { $ifNull: ["$discount", 0] }] }, "$subtotal"] },
                    0,
                ] } },
                cost: { $sum: { $multiply: ["$items.quantity", "$items.costPriceAtSale"] } },
            }},
        ]),
        SaleReturn.aggregate([
            { $match: { ...base, createdAt, ...(itemFilter ?? {}) } },
            { $unwind: "$items" },
            ...(itemFilter ? [{ $match: itemFilter }] : []),
            { $group: {
                _id: "$items.itemId",
                itemName: { $last: "$items.itemName" },
                units: { $sum: "$items.quantity" },
                refund: { $sum: "$items.refundAmount" },
                cost: { $sum: "$items.costValue" },
            }},
        ]),
    ]);

    const rows = new Map();
    for (const s of sold) {
        rows.set(String(s._id), {
            itemId: s._id, itemName: s.itemName,
            units: roundQty(s.units), sales: s.gross - s.discountShare, cost: s.cost,
            returnedUnits: 0, returnsAmount: 0,
        });
    }
    for (const r of returned) {
        const k = String(r._id);
        const row = rows.get(k) ?? { itemId: r._id, itemName: r.itemName, units: 0, sales: 0, cost: 0, returnedUnits: 0, returnsAmount: 0 };
        row.units = roundQty(row.units - r.units);
        row.sales -= r.refund;
        row.cost -= r.cost;
        row.returnedUnits = roundQty(row.returnedUnits + r.units);
        row.returnsAmount += r.refund;
        rows.set(k, row);
    }

    const items = await Item.find({ _id: { $in: [...rows.values()].map((r) => r.itemId) } })
        .select("name sku unit categoryId").lean();
    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const cats = await Category.find({ _id: { $in: [...new Set(items.map((i) => String(i.categoryId)))] } })
        .select("name").lean();
    const catMap = new Map(cats.map((c) => [String(c._id), c.name]));

    const products = [...rows.values()].map((r) => {
        const doc = itemMap.get(String(r.itemId));
        const netSales = r2(r.sales);
        const costOfGoods = r2(r.cost);
        const grossProfit = r2(netSales - costOfGoods);
        return {
            itemId: String(r.itemId),
            itemName: doc?.name ?? r.itemName,
            sku: doc?.sku ?? null,
            unit: doc?.unit ?? null,
            categoryId: doc?.categoryId ? String(doc.categoryId) : null,
            categoryName: doc?.categoryId ? (catMap.get(String(doc.categoryId)) ?? "Uncategorized") : "Uncategorized",
            unitsSold: r.units,
            netSales,
            costOfGoods,
            grossProfit,
            marginPct: pct(grossProfit, netSales),
            returnedUnits: r.returnedUnits,
            returnsAmount: r2(r.returnsAmount),
        };
    }).sort((a, b) => b.grossProfit - a.grossProfit || b.netSales - a.netSales);

    const byCat = new Map();
    for (const p of products) {
        const k = p.categoryId ?? "none";
        const c = byCat.get(k) ?? { categoryId: p.categoryId, categoryName: p.categoryName, productCount: 0, unitsSold: 0, netSales: 0, costOfGoods: 0 };
        c.productCount += 1;
        c.unitsSold += p.unitsSold;
        c.netSales += p.netSales;
        c.costOfGoods += p.costOfGoods;
        byCat.set(k, c);
    }
    const byCategory = [...byCat.values()].map((c) => {
        const netSales = r2(c.netSales);
        const costOfGoods = r2(c.costOfGoods);
        const grossProfit = r2(netSales - costOfGoods);
        return { ...c, netSales, costOfGoods, grossProfit, marginPct: pct(grossProfit, netSales) };
    }).sort((a, b) => b.netSales - a.netSales);

    const netSales = r2(products.reduce((s, p) => s + p.netSales, 0));
    const costOfGoods = r2(products.reduce((s, p) => s + p.costOfGoods, 0));
    const grossProfit = r2(netSales - costOfGoods);
    const byUnits = [...products].sort((a, b) => b.unitsSold - a.unitsSold || b.netSales - a.netSales);

    return {
        totals: {
            productCount: products.length,
            unitsSold: products.reduce((s, p) => s + p.unitsSold, 0),
            netSales, costOfGoods, grossProfit,
            marginPct: pct(grossProfit, netSales),
        },
        products,
        topByProfit: products.slice(0, 10),
        bottomByProfit: products.slice(-10).reverse(),
        topByUnits: byUnits.slice(0, 10),
        bottomByUnits: byUnits.slice(-10).reverse(),
        byCategory,
    };
}

export async function productSales({ orgId, branchId, period, compareTo, categoryId = null }) {
    let categoryItemIds = null;
    if (categoryId) {
        const items = await Item.find({ organizationId: orgId, categoryId }).select("_id").lean();
        categoryItemIds = items.map((i) => i._id);
    }
    const [data, compare] = await Promise.all([
        productSalesData(orgId, branchId, period, categoryItemIds),
        compareTo ? productSalesData(orgId, branchId, compareTo, categoryItemIds) : null,
    ]);
    return { data, compare };
}

// ── 6. Customer dues (ageing) ──────────────────────────────────────────────

export const AGE_BUCKETS = ["days0to30", "days31to60", "days61to90", "over90"];
const bucketFor = (days) => (days <= 30 ? "days0to30" : days <= 60 ? "days31to60" : days <= 90 ? "days61to90" : "over90");
const emptyBuckets = () => Object.fromEntries(AGE_BUCKETS.map((b) => [b, 0]));

/**
 * What each customer owes now, split by age.
 *
 * The customer's payments and returns are applied to the oldest debts first
 * (the opening balance counts as the oldest debt, dated when the customer was
 * created). Doing that leaves exactly the newest debts unpaid, so the current
 * balance is spread over the credit sales from newest to oldest; whatever is
 * left after the sales is the opening balance. Age = days from the debt's
 * local date to today (business time zone).
 */
export async function customerDues({ orgId, branchId, now = new Date() }) {
    const tz = businessTimeZone();
    const today = localDateString(now, tz);
    const [customers, names] = await Promise.all([
        Customer.find({ ...scope(orgId, branchId), currentBalance: { $gt: 0 } })
            .select("name phone branchId currentBalance openingBalance createdAt isActive").lean(),
        branchNames(orgId),
    ]);

    const debts = customers.length
        ? await LedgerEntry.find({ organizationId: orgId, customerId: { $in: customers.map((c) => c._id) }, type: "sale" })
            .select("customerId amount createdAt").sort({ createdAt: -1, _id: -1 }).lean()
        : [];
    const debtsBy = new Map();
    for (const d of debts) {
        const k = String(d.customerId);
        if (!debtsBy.has(k)) debtsBy.set(k, []);
        debtsBy.get(k).push(d);
    }

    const totals = emptyBuckets();
    const rows = customers.map((c) => {
        const buckets = emptyBuckets();
        let left = r2(c.currentBalance);
        let oldest = null;
        for (const d of debtsBy.get(String(c._id)) ?? []) {
            if (left <= 0) break;
            const part = Math.min(left, d.amount);
            buckets[bucketFor(daysBetween(localDateString(d.createdAt, tz), today))] += part;
            oldest = d.createdAt;
            left = r2(left - part);
        }
        if (left > 0) {
            // Opening balance (and anything older than the ledger): dated at customer creation.
            buckets[bucketFor(daysBetween(localDateString(c.createdAt, tz), today))] += left;
            oldest = c.createdAt;
        }
        for (const b of AGE_BUCKETS) {
            buckets[b] = r2(buckets[b]);
            totals[b] += buckets[b];
        }
        return {
            customerId: String(c._id),
            name: c.name,
            phone: c.phone ?? null,
            branchId: String(c.branchId),
            branchName: names.get(String(c.branchId))?.name ?? "Unknown branch",
            isActive: c.isActive,
            balance: r2(c.currentBalance),
            ...buckets,
            oldestUnpaidDate: oldest ? localDateString(oldest, tz) : null,
            oldestUnpaidDays: oldest ? daysBetween(localDateString(oldest, tz), today) : 0,
        };
    }).sort((a, b) => b.balance - a.balance);

    for (const b of AGE_BUCKETS) totals[b] = r2(totals[b]);
    return {
        data: {
            asOf: today,
            customerCount: rows.length,
            totalOwed: r2(rows.reduce((s, r) => s + r.balance, 0)),
            totals,
            customers: rows,
        },
        compare: null,
    };
}

// ── Supplier dues ──────────────────────────────────────────────────────────

/** What the business owes its suppliers now (period params are ignored). */
export async function supplierDues({ orgId, now = new Date() }) {
    const dues = await supplierDuesData(orgId);
    return {
        data: { asOf: localDateString(now, businessTimeZone()), ...dues },
        compare: null,
    };
}
