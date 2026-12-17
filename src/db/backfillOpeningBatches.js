/**
 * Give every unbatched stock gap a batch (General ledger Phase 2c, plan §9).
 *
 * Legacy stock was added before stock lots existed, so for some (branch, item)
 * Stock.quantity is more than the sum of the active lots' remainingQuantity.
 * periodReportService.stockSnapshot values that gap at the item's cost price
 * of the moment. Before the ledger starts, the gap must become a real lot, so
 * that Σ lot remaining = Stock.quantity and ledger Inventory equals lot value
 * from day one (otherwise allocateFIFO would make a GAPFILL- lot later at
 * whatever the cost is then, and the books would drift).
 *
 * Usage:  npm run backfill:opening-batches -- --dry-run          (only print the plan)
 *         npm run backfill:opening-batches                       (apply)
 *         npm run backfill:opening-batches -- --org <organizationId>   (one shop only)
 *   A non-local database (e.g. Atlas) also needs --allow-remote, like the seed:
 *         npm run backfill:opening-batches -- --dry-run --allow-remote
 *         npm run backfill:opening-batches -- --allow-remote
 *
 * Order on production: backup -> dry run -> real run -> dry run again (it must
 * say 0 to create). The ledger Start also calls fillBatchGaps itself, so this
 * script is a preview and a way to fix the gap in advance, not a mandatory step.
 *
 * The batch number is GOLIVE-<stamp>. NEVER OPENING- or GAPFILL-: the rules
 * (services/ledger/rules.js isFoundBatch) treat a GAPFILL- lot made after
 * go-live as found stock (Dr Inventory / Cr Stock differences). A GOLIVE- lot
 * is stock the opening already counts, so it must not be treated that way.
 *
 * One lot per (branch, item) with gap > 0: costPrice = the item's current cost
 * price, initialQuantity = remainingQuantity = the exact gap, createdAt just
 * before the item's oldest active lot (so FIFO sells it first: legacy stock is
 * the oldest), createdBy = the organization's first admin.
 *
 * Excess lots (lot units > stock) are only reported, never trimmed.
 *
 * Cost on Atlas M0: one aggregate on StockBatch (the {org, branch, item,
 * status, createdAt} index), one lean Stock read (quantity > 0), one lean Item
 * read of the gap items only, one User read when there is something to write,
 * then one unordered bulkWrite of insertOne. A re-run finds no gap and writes
 * nothing.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import Stock from "../Schemas/stock.js";
import StockBatch from "../Schemas/stockBatch.js";
import Item from "../Schemas/item.js";
import User from "../Schemas/auth.js";
import { describeTarget } from "./backfillCategoryKeys.js";

export { describeTarget };

export const GOLIVE_PREFIX = "GOLIVE-";
export const GOLIVE_NOTE = "Opening batch (ledger start)";
/** Quantities closer than this are equal (float noise from summing fractions). */
export const GAP_EPSILON = 1e-6;

const key3 = (o, b, i) => `${o}:${b}:${i}`;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Gap with float noise removed (6 decimals is far below any real quantity step). */
const cleanQty = (n) => Math.round(n * 1e6) / 1e6;

export const GOLIVE_BATCH_NUMBER = (now = new Date()) => `${GOLIVE_PREFIX}${now.getTime().toString(36).toUpperCase()}`;

/**
 * Pure planner.
 * Input:
 *   stocks   lean { organizationId, branchId, itemId, quantity }
 *   lots     aggregate rows { _id: { o, b, i }, units, oldest }  (active, remaining > 0)
 *   items    lean { _id, name, costPrice }
 *   adminByOrg  Map(orgId string -> userId) for createdBy
 *   now      Date (batch number stamp, createdAt of a lot with no older lot)
 * Output:
 *   create   [{ organizationId, branchId, itemId, itemName, stock, lotUnits, gap, costPrice, value, createdAt }]
 *   doc(row) is not needed: toDocs(plan) builds the insert documents
 *   excess   [{ organizationId, branchId, itemId, itemName, stock, lotUnits, excess }]
 *   warnings { zeroCost: [..create rows], missingItem: n, noAdmin: [orgId..] }
 *   unchanged  number of (branch, item) rows with no gap
 *   totals   { batches, value }
 */
export function planOpeningBatches({ stocks = [], lots = [], items = [], adminByOrg = new Map(), now = new Date() } = {}) {
    const lotMap = new Map(lots.map((l) => [key3(l._id.o, l._id.b, l._id.i), l]));
    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const seen = new Set();
    const create = [];
    const excess = [];
    const noAdmin = new Set();
    let missingItem = 0;
    let unchanged = 0;

    for (const s of stocks) {
        const k = key3(s.organizationId, s.branchId, s.itemId);
        if (seen.has(k)) continue;
        seen.add(k);
        const lot = lotMap.get(k);
        const lotUnits = lot?.units ?? 0;
        const gap = cleanQty(s.quantity - lotUnits);
        if (gap > GAP_EPSILON) {
            const item = itemMap.get(String(s.itemId));
            if (!item) { missingItem += 1; continue; }
            if (!adminByOrg.has(String(s.organizationId))) { noAdmin.add(String(s.organizationId)); continue; }
            const costPrice = item.costPrice ?? 0;
            create.push({
                organizationId: s.organizationId, branchId: s.branchId, itemId: s.itemId,
                itemName: item.name, stock: s.quantity, lotUnits: cleanQty(lotUnits), gap, costPrice,
                value: round2(gap * costPrice),
                createdBy: adminByOrg.get(String(s.organizationId)),
                // Just before the oldest active lot, so FIFO takes the legacy stock first.
                createdAt: lot?.oldest ? new Date(new Date(lot.oldest).getTime() - 1) : now,
            });
        } else if (lotUnits - s.quantity > GAP_EPSILON) {
            const item = itemMap.get(String(s.itemId));
            excess.push({
                organizationId: s.organizationId, branchId: s.branchId, itemId: s.itemId,
                itemName: item?.name, stock: s.quantity, lotUnits: cleanQty(lotUnits), excess: cleanQty(lotUnits - s.quantity),
            });
        } else {
            unchanged += 1;
        }
    }
    // Lots for (branch, item) with no Stock row at all are excess too.
    for (const [k, l] of lotMap) {
        if (seen.has(k) || !(l.units > GAP_EPSILON)) continue;
        excess.push({
            organizationId: l._id.o, branchId: l._id.b, itemId: l._id.i,
            itemName: itemMap.get(String(l._id.i))?.name, stock: 0, lotUnits: cleanQty(l.units), excess: cleanQty(l.units),
        });
    }

    return {
        create, excess, unchanged,
        warnings: { zeroCost: create.filter((c) => !(c.costPrice > 0)), missingItem, noAdmin: [...noAdmin] },
        totals: { batches: create.length, value: round2(create.reduce((s, c) => s + c.value, 0)) },
    };
}

/** bulkWrite operations for a plan. skipValidation: StockBatch.initialQuantity has min 1, but a gap can be fractional. */
export function opsFromPlan(plan, now = new Date()) {
    const batchNumber = GOLIVE_BATCH_NUMBER(now);
    return plan.create.map((c) => ({
        insertOne: {
            document: {
                organizationId: c.organizationId, branchId: c.branchId, itemId: c.itemId,
                batchNumber, costPrice: c.costPrice,
                initialQuantity: c.gap, remainingQuantity: c.gap,
                status: "active", supplierId: null, note: GOLIVE_NOTE, createdBy: c.createdBy,
                createdAt: c.createdAt, updatedAt: c.createdAt,
            },
        },
    }));
}

/**
 * Reads, plans, then writes the missing lots (unless dryRun).
 * organizationId limits it to one shop (Start passes it, with its session).
 * userId overrides the "first admin of the org" as createdBy.
 */
export async function fillBatchGaps({
    organizationId, session, dryRun = false, userId, now = new Date(),
    stockModel = Stock, batchModel = StockBatch, itemModel = Item, userModel = User,
} = {}) {
    const scope = organizationId ? { organizationId: new mongoose.Types.ObjectId(String(organizationId)) } : {};
    const opt = session ? { session } : {};

    // Sequential: operations of one transaction session must not run in parallel.
    const readStocks = () => (
        stockModel.find({ ...scope, quantity: { $gt: 0 } }, { organizationId: 1, branchId: 1, itemId: 1, quantity: 1 })
            .session(session ?? null).lean()
    );
    const readLots = () => (
        batchModel.aggregate([
            { $match: { ...scope, status: "active", remainingQuantity: { $gt: 0 } } },
            { $group: {
                _id: { o: "$organizationId", b: "$branchId", i: "$itemId" },
                units: { $sum: "$remainingQuantity" }, oldest: { $min: "$createdAt" },
            } },
        ], opt)
    );
    const stocks = await readStocks();
    const lots = await readLots();

    // Items for the rows that have a gap or excess only.
    const lotMap = new Map(lots.map((l) => [key3(l._id.o, l._id.b, l._id.i), l.units]));
    const touched = new Set();
    for (const s of stocks) {
        if (Math.abs(s.quantity - (lotMap.get(key3(s.organizationId, s.branchId, s.itemId)) ?? 0)) > GAP_EPSILON) touched.add(String(s.itemId));
    }
    const stocked = new Set(stocks.map((s) => key3(s.organizationId, s.branchId, s.itemId)));
    for (const l of lots) if (!stocked.has(key3(l._id.o, l._id.b, l._id.i))) touched.add(String(l._id.i));
    const items = touched.size
        ? await itemModel.find({ _id: { $in: [...touched] } }, { name: 1, costPrice: 1 }).session(session ?? null).lean()
        : [];

    const adminByOrg = new Map();
    const orgsNeeded = [...new Set(stocks.map((s) => String(s.organizationId)))];
    if (userId) for (const o of orgsNeeded) adminByOrg.set(o, userId);
    else if (touched.size) {
        const admins = await userModel.find({ ...(organizationId ? scope : { organizationId: { $in: orgsNeeded } }), role: "admin" },
            { organizationId: 1, createdAt: 1 }).sort({ createdAt: 1, _id: 1 }).session(session ?? null).lean();
        for (const a of admins) if (!adminByOrg.has(String(a.organizationId))) adminByOrg.set(String(a.organizationId), a._id);
    }

    const plan = planOpeningBatches({ stocks, lots, items, adminByOrg, now });
    let result = null;
    if (!dryRun && plan.create.length) {
        result = await batchModel.bulkWrite(opsFromPlan(plan, now), { ordered: false, timestamps: false, skipValidation: true, ...opt });
    }
    return { total: stocks.length, ...plan, result };
}

function readArg(name) {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
    const dryRun = process.argv.includes("--dry-run");
    const orgArg = readArg("--org");
    if (process.argv.includes("--org") && !/^[0-9a-f]{24}$/i.test(orgArg ?? "")) {
        console.error("--org needs a 24-character organization id. Nothing was changed.");
        process.exit(1);
    }
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("Set MONGODB_URI to the database to backfill. Nothing was changed.");
        process.exit(1);
    }
    const { host, dbName, isLocal } = describeTarget(uri);
    console.log(`Target: ${host} / ${dbName}${dryRun ? "  (dry run, nothing is written)" : ""}${orgArg ? `  org ${orgArg}` : ""}`);
    if (!isLocal && !process.argv.includes("--allow-remote")) {
        console.error("Not run: the target is not on this computer. Add --allow-remote only if you are sure (and have a backup).");
        process.exit(1);
    }

    await mongoose.connect(uri);
    try {
        const out = await fillBatchGaps({ dryRun, organizationId: orgArg });
        console.log(`Stock rows read (quantity > 0): ${out.total}`);
        console.log(`Already covered by lots: ${out.unchanged}`);
        console.log(`${dryRun ? "Would create" : "Create"} opening batches (${GOLIVE_PREFIX}...): ${out.totals.batches}, worth Rs ${out.totals.value}`);
        for (const c of out.create) {
            console.log(`    org ${c.organizationId}  branch ${c.branchId}  "${c.itemName}"  stock ${c.stock}  lots ${c.lotUnits}  gap ${c.gap}  @ ${c.costPrice} = ${c.value}`);
        }
        if (out.result) console.log(`Created: ${out.result.insertedCount}`);
        if (out.warnings.zeroCost.length) {
            console.log(`\nWARNING: ${out.warnings.zeroCost.length} batch(es) have cost 0 (worth Rs 0). Set the item cost price first, then run again:`);
            for (const c of out.warnings.zeroCost) console.log(`    "${c.itemName}"  branch ${c.branchId}  gap ${c.gap}`);
        }
        if (out.warnings.missingItem) console.log(`\nWARNING: ${out.warnings.missingItem} stock row(s) point to an item that no longer exists. Skipped.`);
        if (out.warnings.noAdmin.length) console.log(`\nWARNING: no admin user found for org(s) ${out.warnings.noAdmin.join(", ")}. Skipped.`);
        if (out.excess.length) {
            console.log(`\nExcess lots (lot units above stock, nothing changed, look at these): ${out.excess.length}`);
            for (const e of out.excess) {
                console.log(`    org ${e.organizationId}  branch ${e.branchId}  "${e.itemName ?? e.itemId}"  stock ${e.stock}  lots ${e.lotUnits}  excess ${e.excess}`);
            }
        }
    } finally {
        await mongoose.disconnect();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((err) => {
        console.error("Backfill failed:", err.message);
        process.exit(1);
    });
}
