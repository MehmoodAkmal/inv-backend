import mongoose from "mongoose";
import Organization from "../Schemas/organization.js";
import Branch from "../Schemas/branch.js";
import Category from "../Schemas/category.js";
import Item from "../Schemas/item.js";
import User from "../Schemas/auth.js";
import Sale from "../Schemas/sale.js";
import { AppError } from "../utils/transaction.js";

/**
 * Guided setup for a new owner. Progress is worked out from the data every
 * time (never stored as "done" flags), so it stays right however the owner
 * fills things in — through the wizard or the normal screens.
 *
 * Only the optional steps can be skipped; a skip is remembered on the
 * organization (setupSkippedSteps).
 */

export const SETUP_STEPS = ["business", "branches", "products", "openingStock", "team", "firstSale"];
export const SKIPPABLE_STEPS = ["team", "firstSale"];

export async function getSetupStatus(organizationId) {
    const orgId = new mongoose.Types.ObjectId(organizationId.toString());
    const org = await Organization.findById(orgId).lean();
    if (!org) throw new AppError(404, "Organization not found");

    // Asked on every Home load, so nothing here may grow with the shop:
    // products, stock and sales stop at the first match.
    const [categories, anyItem, branches, staff, anySale] = await Promise.all([
        Category.countDocuments({ organizationId: orgId, isActive: true }),
        Item.exists({ organizationId: orgId, isActive: true }),
        Branch.aggregate([
            { $match: { organizationId: orgId, isActive: true } },
            { $lookup: {
                from: "stocks",
                let: { branchId: "$_id" },
                pipeline: [
                    { $match: { organizationId: orgId, quantity: { $gt: 0 }, $expr: { $eq: ["$branchId", "$$branchId"] } } },
                    { $limit: 1 },
                    { $project: { _id: 1 } },
                ],
                as: "stock",
            } },
            { $project: { hasStock: { $gt: [{ $size: "$stock" }, 0] } } },
        ]),
        User.countDocuments({ organizationId: orgId, role: { $in: ["manager", "cashier"] }, isActive: true }),
        Sale.exists({ organizationId: orgId }),
    ]);

    // `items` and `sales` are 1 when there is at least one and 0 when there is
    // none (not totals). They stay numbers because older apps may read them.
    const counts = {
        branches: branches.length,
        categories,
        items: anyItem ? 1 : 0,
        branchesWithStock: branches.filter((b) => b.hasStock).length,
        staff,
        sales: anySale ? 1 : 0,
    };

    const name = (org.name || "").trim();
    const skipped = new Set(org.setupSkippedSteps || []);
    const doneByStep = {
        business: name.length > 0,
        branches: counts.branches >= 1,
        products: counts.items >= 1,
        openingStock: counts.branches >= 1 && counts.branchesWithStock >= counts.branches,
        team: counts.staff >= 1,
        firstSale: counts.sales >= 1,
    };

    const steps = SETUP_STEPS.map((key) => {
        const optional = SKIPPABLE_STEPS.includes(key);
        return {
            key,
            done: doneByStep[key],
            optional,
            skipped: optional && !doneByStep[key] && skipped.has(key),
        };
    });

    return {
        business: {
            name,
            currencySet: Boolean(org.currency?.code),
            currency: org.currency || { code: "PKR", symbol: "Rs." },
            maxBranches: org.maxBranches ?? 1,
        },
        counts,
        steps,
        complete: steps.every((s) => s.done || s.skipped),
    };
}

export async function skipSetupStep(organizationId, step) {
    if (!SKIPPABLE_STEPS.includes(step)) {
        throw new AppError(400, "Only the team and first sale steps can be skipped");
    }
    const updated = await Organization.findByIdAndUpdate(
        organizationId,
        { $addToSet: { setupSkippedSteps: step } },
        { returnDocument: "after" }
    );
    if (!updated) throw new AppError(404, "Organization not found");
    return getSetupStatus(organizationId);
}
