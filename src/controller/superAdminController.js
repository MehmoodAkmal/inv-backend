import mongoose from "mongoose";
import Organization from "../Schemas/organization.js";
import User from "../Schemas/auth.js";
import Branch from "../Schemas/branch.js";
import Sale from "../Schemas/sale.js";
import { createClientSchema, updatePlanSchema, renewSchema, updateFeaturesSchema } from "../validation/superAdmin.js";
import { enabledFeaturesOf, featuresToStore } from "../utils/features.js";
import { runInTransaction, AppError, sendError } from "../utils/transaction.js";
import { validateInput } from "../utils/validation.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { generateTemporaryPassword } from "../utils/password.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import {
    addDays,
    addMonthsClamped,
    businessTimeZone,
    localDateString,
    localMidnight,
    todayLocal,
} from "../utils/period.js";
import {
    DEFAULT_GRACE_DAYS,
    SUBSCRIPTION_STATUSES,
    SUBSCRIPTION_TYPES,
    TRIAL_DAYS,
    checkSubscriptionDates,
    endOfKarachiDay,
    karachiDay,
    subscriptionStatusExpr,
    subscriptionType,
    typeExpr,
} from "../utils/subscription.js";
import { subscriptionSummary } from "../utils/subscriptionAccess.js";

// ── Helpers ────────────────────────────────────────────────────────────────

const fail = (res, status, message) =>
    res.status(status).json({ success: false, message });

// Subscription filters for the list. The same $expr rules (utils/
// subscription.js) feed the stats counts, so the cards always match the list.
// ?type=trial|paid|unlimited and ?subscription=<status>; anything else is
// ignored (all). Returns an $expr condition or null.
export const subscriptionFilterExpr = ({ type, subscription } = {}, now = new Date()) => {
    const conds = [];
    if (SUBSCRIPTION_TYPES.includes(type)) conds.push({ $eq: [typeExpr(), type] });
    if (SUBSCRIPTION_STATUSES.includes(subscription)) {
        conds.push({ $eq: [subscriptionStatusExpr(now), subscription] });
    }
    if (conds.length === 0) return null;
    return conds.length === 1 ? conds[0] : { $and: conds };
};

/** The org's type/date fields for API responses (effective type, days as "YYYY-MM-DD" in `subscription`). */
const subscriptionFields = (org, now = new Date()) => ({
    subscriptionType:  subscriptionType(org),
    subscriptionStart: org.subscriptionStart ?? null,
    paidUntil:         org.paidUntil ?? null,
    graceDays:         org.graceDays ?? DEFAULT_GRACE_DAYS,
    subscription:      subscriptionSummary(org, now),
});

/** 400 BUSINESS_RULE for a date problem from checkSubscriptionDates. */
const dateRuleError = (problem) => new AppError(400, problem.message, {
    code: "BUSINESS_RULE",
    field: problem.field,
    ...(problem.needsConfirm ? { details: { needsConfirm: true } } : {}),
});

// The instant the current month starts in the business time zone (Karachi),
// never UTC: an org created at 00:30 Karachi on the 1st belongs to that month.
export const monthStartLocal = (now = new Date()) =>
    localMidnight(`${localDateString(now).slice(0, 8)}01`);

// ── 1. getPlatformStats ────────────────────────────────────────────────────
// GET /admin/stats — superAdmin only
export const getPlatformStats = async (req, res) => {
    try {
        const now        = new Date();
        const monthStart = monthStartLocal(now);

        const [
            totalOrganizations,
            activeOrganizations,
            suspendedOrganizations,
            newOrganizationsThisMonth,
            totalUsers,
            totalBranches,
            subscriptionGroups,
        ] = await Promise.all([
            Organization.countDocuments({}),
            Organization.countDocuments({ isActive: true }),
            Organization.countDocuments({ isActive: false }),
            Organization.countDocuments({ createdAt: { $gte: monthStart } }),
            // Exclude superAdmin accounts from the user count — they are
            // platform operators, not tenant users
            User.countDocuments({ role: { $ne: "superAdmin" } }),
            Branch.countDocuments({}),
            // One pass over the (small) org collection, grouped by
            // effective type and status — same $expr as the list filters
            Organization.aggregate([
                { $group: {
                    _id: { type: typeExpr(), status: subscriptionStatusExpr(now) },
                    n:   { $sum: 1 },
                }},
            ]),
        ]);

        const subscriptionCounts = Object.fromEntries(SUBSCRIPTION_STATUSES.map((k) => [k, 0]));
        const typeCounts = Object.fromEntries(SUBSCRIPTION_TYPES.map((k) => [k, 0]));
        let trialsEndingSoon = 0;
        for (const { _id, n } of subscriptionGroups) {
            if (_id.status in subscriptionCounts) subscriptionCounts[_id.status] += n;
            if (_id.type in typeCounts) typeCounts[_id.type] += n;
            // Trials whose last day is within DUE_SOON_DAYS (not yet in grace)
            if (_id.type === "trial" && _id.status === "due_soon") trialsEndingSoon += n;
        }
        // Kept for one release (old frontend cards)
        const overdueOrganizations = subscriptionCounts.grace + subscriptionCounts.expired;
        const dueSoonOrganizations = subscriptionCounts.due_soon;

        return res.status(200).json({
            success: true,
            message: "Platform stats fetched",
            data: {
                totalOrganizations,
                activeOrganizations,
                suspendedOrganizations,
                newOrganizationsThisMonth,
                totalUsers,
                totalBranches,
                overdueOrganizations,
                dueSoonOrganizations,
                subscriptionCounts,
                typeCounts,
                trialsEndingSoon,
            },
        });
    } catch (err) {
        console.error("getPlatformStats error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 2. getOrganizations ────────────────────────────────────────────────────
// GET /admin/organizations — superAdmin only, paginated + filtered
export const getOrganizations = async (req, res) => {
    try {
        const {
            search, status, plan, type, subscription,
            page  = 1,
            limit = 20,
            sortBy = "newest",
        } = req.query;

        const pageNum  = Math.max(1, parseInt(page,  10) || 1);
        const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
        const skip     = (pageNum - 1) * limitNum;

        // ── Build match stage ──────────────────────────────────────────────
        const match = {};
        if (search) {
            match.name = { $regex: escapeRegex(search), $options: "i" };
        }
        if (status === "active")    match.isActive = true;
        if (status === "suspended") match.isActive = false;
        if (plan && ["free","basic","pro"].includes(plan)) {
            match.subscriptionPlan = plan;
        }
        // Type / subscription status filters (see subscriptionFilterExpr)
        const now = new Date();
        const subExpr = subscriptionFilterExpr({ type, subscription }, now);
        if (subExpr) match.$expr = subExpr;

        // ── Sort stage ─────────────────────────────────────────────────────
        const sortMap = {
            newest:  { createdAt: -1 },
            oldest:  { createdAt:  1 },
            name:    { name:       1 },
        };
        const sort = sortMap[sortBy] ?? sortMap.newest;

        // ── Aggregation — single round-trip for org + counts ───────────────
        // Privacy rule: only meta counts, never business data
        const [result] = await Organization.aggregate([
            { $match: match },
            { $sort: sort },
            { $facet: {
                data: [
                    { $skip: skip },
                    { $limit: limitNum },
                    // Branch count per org
                    { $lookup: {
                        from: "branches",
                        let:  { orgId: "$_id" },
                        pipeline: [
                            { $match: { $expr: { $eq: ["$organizationId", "$$orgId"] } } },
                            { $count: "n" },
                        ],
                        as: "branchAgg",
                    }},
                    // User count per org (excluding superAdmin role globally)
                    { $lookup: {
                        from: "users",
                        let:  { orgId: "$_id" },
                        pipeline: [
                            { $match: { $expr: {
                                $and: [
                                    { $eq: ["$organizationId", "$$orgId"] },
                                    { $ne: ["$role", "superAdmin"] },
                                ],
                            }}},
                            { $count: "n" },
                        ],
                        as: "userAgg",
                    }},
                    { $project: {
                        name:               1,
                        isActive:           1,
                        subscriptionPlan:   1,
                        maxBranches:        1,
                        // Effective type (legacy orgs without one included)
                        subscriptionType:   typeExpr(),
                        subscriptionStart:  { $ifNull: ["$subscriptionStart", null] },
                        paidUntil:          { $ifNull: ["$paidUntil", null] },
                        graceDays:          { $ifNull: ["$graceDays", DEFAULT_GRACE_DAYS] },
                        createdAt:          1,
                        branchCount: { $ifNull: [{ $arrayElemAt: ["$branchAgg.n", 0] }, 0] },
                        userCount:   { $ifNull: [{ $arrayElemAt: ["$userAgg.n",   0] }, 0] },
                    }},
                ],
                total: [
                    { $count: "n" },
                ],
            }},
        ]);

        const organizations = (result?.data ?? []).map((org) => ({
            ...org,
            subscription: subscriptionSummary(org, now),
        }));
        const total         = result?.total[0]?.n ?? 0;

        return res.status(200).json({
            success: true,
            message: "Organizations fetched",
            data:    organizations,
            pagination: {
                total,
                page:       pageNum,
                limit:      limitNum,
                totalPages: Math.ceil(total / limitNum),
            },
        });
    } catch (err) {
        console.error("getOrganizations error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 3. getOrganizationDetail ───────────────────────────────────────────────
// GET /admin/organizations/:id — superAdmin only
// PRIVACY: returns meta-info only — no Sale, Customer, Item, Stock, Expense,
// or SalaryPayment data of any kind.
export const getOrganizationDetail = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const org = await Organization.findById(id).lean();
        if (!org) return fail(res, 404, "Organization not found");

        // Renewal history, newest first, with the Super Admin's name (one read)
        const renewals = [...(org.renewals ?? [])].reverse();
        const byIds = [...new Set(renewals.map((r) => r.by && String(r.by)).filter(Boolean))];

        const [branches, users, renewedBy] = await Promise.all([
            // Branches: name + status only — no address or financial data
            Branch.find({ organizationId: id })
                .select("name isActive createdAt")
                .sort({ createdAt: -1 })
                .lean(),
            // Users: identity + role only — password is select:false on schema
            // so it won't appear, but we also explicitly exclude it just in case
            User.find({ organizationId: id, role: { $ne: "superAdmin" } })
                .select("firstName lastName email role isActive branchId createdAt")
                .sort({ createdAt: -1 })
                .lean(),
            byIds.length
                ? User.find({ _id: { $in: byIds } }).select("firstName lastName").lean()
                : [],
        ]);
        const names = new Map(renewedBy.map((u) => [String(u._id), `${u.firstName} ${u.lastName}`.trim()]));

        return res.status(200).json({
            success: true,
            message: "Organization detail fetched",
            data: {
                // Organization meta
                _id:                org._id,
                name:               org.name,
                isActive:           org.isActive,
                subscriptionPlan:   org.subscriptionPlan,
                maxBranches:        org.maxBranches,
                enabledFeatures:    enabledFeaturesOf(org),
                ...subscriptionFields(org),
                renewals: renewals.map((r) => ({
                    at:     r.at,
                    months: r.months,
                    from:   r.from ?? null,
                    to:     r.to,
                    by:     r.by ? { id: r.by, name: names.get(String(r.by)) ?? null } : null,
                })),
                currency:           org.currency,
                createdAt:          org.createdAt,
                updatedAt:          org.updatedAt,
                // Counts. activeBranchCount lets the UI warn before maxBranches
                // is lowered below the branches already in use.
                branchCount: branches.length,
                activeBranchCount: branches.filter((b) => b.isActive !== false).length,
                userCount:   users.length,
                // Meta lists (no business data)
                branches,
                users,
            },
        });
    } catch (err) {
        console.error("getOrganizationDetail error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 4. toggleOrganizationStatus ────────────────────────────────────────────
// PATCH /admin/organizations/:id/toggle-status — superAdmin only
// NOTE: The authentication middleware checks Organization.isActive for every
// non-superAdmin request. Flipping isActive to false here will immediately
// prevent users of the suspended org from authenticating on their next request.
// Other server instances notice within the org status cache window (60s).
// To end one owner's sessions, use reset-owner-password (bumps tokenVersion).
export const toggleOrganizationStatus = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const org = await Organization.findById(id);
        if (!org) return fail(res, 404, "Organization not found");

        org.isActive = !org.isActive;
        await org.save();

        const action = org.isActive ? "reactivated" : "suspended";

        return res.status(200).json({
            success: true,
            message: `Organization ${action} successfully`,
            data: {
                _id:      org._id,
                name:     org.name,
                isActive: org.isActive,
            },
        });
    } catch (err) {
        console.error("toggleOrganizationStatus error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 5. updateOrganizationPlan ──────────────────────────────────────────────
// PATCH /admin/organizations/:id/plan — superAdmin only
// Body (all optional): { subscriptionPlan, maxBranches, subscriptionType,
//   subscriptionStart, paidUntil, graceDays, confirmPastDate }.
// Lowering maxBranches below the active branch count is allowed: existing
// branches keep working, the owner just can't add more.
// Type rules:
//   → unlimited: paidUntil is cleared (never blocked).
//   unlimited → trial/paid: a paidUntil date is required in the body.
//   paid ↔ trial: allowed.
// Date rules (checkSubscriptionDates) run only when a type/date field is sent:
// paidUntil must be after the start; a paid-until day in the past needs
// confirmPastDate (else 400 with needsConfirm: true), unless it is unchanged.
// Manual edits are NOT recorded in `renewals` (only the renew endpoint is).
// The $set goes through findOneAndUpdate, whose hook clears the org cache.
export const updateOrganizationPlan = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const { error, value } = validateInput(updatePlanSchema, req.body);
        if (error) return failValidation(res, error);

        const current = await Organization.findById(id)
            .select("subscriptionType subscriptionStart paidUntil graceDays createdAt")
            .lean();
        if (!current) return fail(res, 404, "Organization not found");

        const update = {};
        if (value.subscriptionPlan !== undefined) update.subscriptionPlan = value.subscriptionPlan;
        if (value.maxBranches !== undefined) update.maxBranches = value.maxBranches;
        if (value.graceDays !== undefined) update.graceDays = value.graceDays;

        const touchesDates = value.subscriptionType !== undefined
            || value.subscriptionStart !== undefined
            || value.paidUntil !== undefined;

        if (touchesDates) {
            const oldType = subscriptionType(current);
            const newType = value.subscriptionType ?? oldType;
            update.subscriptionType = newType; // also pins the type of legacy orgs

            if (value.subscriptionStart !== undefined) {
                update.subscriptionStart = value.subscriptionStart
                    ? localMidnight(karachiDay(value.subscriptionStart))
                    : null;
            }

            if (newType === "unlimited") {
                update.paidUntil = null;
            } else {
                const startDay = value.subscriptionStart !== undefined
                    ? (karachiDay(value.subscriptionStart) ?? karachiDay(current.createdAt))
                    : (karachiDay(current.subscriptionStart) ?? karachiDay(current.createdAt));
                const currentPaidDay = karachiDay(current.paidUntil);
                // Coming from unlimited, the date must be given now
                const paidDay = value.paidUntil !== undefined
                    ? karachiDay(value.paidUntil)
                    : (oldType === "unlimited" ? null : currentPaidDay);

                const problem = checkSubscriptionDates({
                    type: newType,
                    startDay,
                    paidDay,
                    today: todayLocal(),
                    isCreate: false,
                    // An unchanged past day (e.g. editing only the start or
                    // the plan of an expired client) needs no confirmation
                    confirmPastDate: value.confirmPastDate
                        || (paidDay === currentPaidDay && oldType !== "unlimited"),
                });
                if (problem) throw dateRuleError(problem);

                if (value.paidUntil !== undefined) update.paidUntil = endOfKarachiDay(paidDay);
            }
        }

        const org = await Organization.findByIdAndUpdate(
            id,
            { $set: update },
            { returnDocument: "after", runValidators: true, projection: { renewals: 0 } }
        ).lean();
        if (!org) return fail(res, 404, "Organization not found");

        return res.status(200).json({
            success: true,
            message: "Organization plan updated",
            data: {
                _id:              org._id,
                name:             org.name,
                subscriptionPlan: org.subscriptionPlan,
                maxBranches:      org.maxBranches,
                ...subscriptionFields(org),
            },
        });
    } catch (err) {
        return sendError(res, err, "updateOrganizationPlan");
    }
};

// ── 5b. renewOrganization ──────────────────────────────────────────────────
// POST /admin/organizations/:id/renew — superAdmin only
// Body: { months: 1|3|6|12, expectedPaidUntil: "YYYY-MM-DD" | null }.
// New paid-until day = max(today, current paid-until day) + months (clamped to
// the month's last day). A trial becomes "paid". One compare-and-set write on
// the stored paidUntil + type: if someone changed them meanwhile (or the
// expectedPaidUntil the Super Admin saw is stale) → 409, nothing written.
// The renewal is pushed to `renewals` (last 24 kept). The write's hook clears
// the org access cache on this instance.
export const RENEW_STALE_MESSAGE = "This client's date changed. Reload and try again.";

export const renewOrganization = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const { error, value } = validateInput(renewSchema, req.body);
        if (error) return failValidation(res, error);

        const current = await Organization.findById(id)
            .select("subscriptionType paidUntil")
            .lean();
        if (!current) return fail(res, 404, "Organization not found");

        if (subscriptionType(current) === "unlimited") {
            throw new AppError(400, "Unlimited clients don't need renewing", { code: "BUSINESS_RULE" });
        }

        const currentDay = karachiDay(current.paidUntil);
        const stale = () => new AppError(409, RENEW_STALE_MESSAGE, { code: "BUSINESS_RULE" });
        if ((value.expectedPaidUntil ?? null) !== currentDay) throw stale();

        const today = todayLocal();
        const base = currentDay && currentDay > today ? currentDay : today;
        const newDay = addMonthsClamped(base, value.months);
        const to = endOfKarachiDay(newDay);
        const renewal = {
            at:     new Date(),
            by:     mongoose.isValidObjectId(req.user?.id) ? req.user.id : undefined,
            months: value.months,
            from:   current.paidUntil ?? null,
            to,
        };

        const org = await Organization.findOneAndUpdate(
            {
                _id: id,
                // null also matches a missing field (legacy orgs)
                paidUntil:        current.paidUntil ?? null,
                subscriptionType: current.subscriptionType ?? null,
            },
            {
                $set:  { paidUntil: to, subscriptionType: "paid" },
                $push: { renewals: { $each: [renewal], $slice: -24 } },
            },
            { returnDocument: "after", runValidators: true, projection: { renewals: 0 } }
        ).lean();
        if (!org) throw stale();

        return res.status(200).json({
            success: true,
            message: "Subscription renewed",
            data: {
                _id:  org._id,
                name: org.name,
                ...subscriptionFields(org),
                renewal: { at: renewal.at, months: renewal.months, from: renewal.from, to: renewal.to },
            },
        });
    } catch (err) {
        return sendError(res, err, "renewOrganization");
    }
};

// ── 5c. updateOrganizationFeatures ─────────────────────────────────────────
// PUT /admin/organizations/:id/features { features: string[] | null }
// null (or every key) removes the field: everything, future features included.
// Data of a hidden feature is kept. The write hook clears the org cache.
export const updateOrganizationFeatures = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const { error, value } = validateInput(updateFeaturesSchema, req.body ?? {});
        if (error) return failValidation(res, error);

        const features = featuresToStore(value.features);
        const org = await Organization.findByIdAndUpdate(
            id,
            features ? { $set: { enabledFeatures: features } } : { $unset: { enabledFeatures: 1 } },
            { returnDocument: "after", projection: { name: 1, enabledFeatures: 1 } }
        ).lean();
        if (!org) return fail(res, 404, "Organization not found");

        return res.status(200).json({
            success: true,
            message: "Features updated",
            data: { _id: org._id, name: org.name, enabledFeatures: enabledFeaturesOf(org) },
        });
    } catch (err) {
        return sendError(res, err, "updateOrganizationFeatures");
    }
};

// ── 6. getSignupTrend ──────────────────────────────────────────────────────
// GET /admin/signup-trend — superAdmin only
export const getSignupTrend = async (req, res) => {
    try {
        const days      = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
        const timeZone  = businessTimeZone();
        const firstDay  = addDays(todayLocal(), -(days - 1));
        const cutoff    = localMidnight(firstDay, timeZone);

        // Aggregate organizations grouped by signup day, in business time
        const raw = await Organization.aggregate([
            { $match: { createdAt: { $gte: cutoff } } },
            { $group: {
                _id:   { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: timeZone } },
                count: { $sum: 1 },
            }},
            { $sort: { "_id": 1 } },
        ]);

        // Build a lookup map then fill every day in the range with 0 if absent
        const rawMap = Object.fromEntries(raw.map((r) => [r._id, r.count]));
        const trend  = Array.from({ length: days }, (_, i) => {
            const key = addDays(firstDay, i);
            return { date: key, count: rawMap[key] ?? 0 };
        });

        return res.status(200).json({
            success: true,
            message: "Signup trend fetched",
            data:    trend,
        });
    } catch (err) {
        console.error("getSignupTrend error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 7. getMostActiveOrganizations ─────────────────────────────────────────
// GET /admin/active-organizations — superAdmin only
// PRIVACY: returns saleCount (a count) only — no monetary amounts,
// customer names, item names, or any other business content.
export const getMostActiveOrganizations = async (req, res) => {
    try {
        const days  = Math.min(365, Math.max(1, parseInt(req.query.days,  10) || 30));
        const limit = Math.min(50,  Math.max(1, parseInt(req.query.limit, 10) || 10));

        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - days);
        cutoff.setUTCHours(0, 0, 0, 0);

        const results = await Sale.aggregate([
            { $match: { createdAt: { $gte: cutoff } } },

            // COUNT only — never sum or expose totalAmount per the privacy rule
            { $group: {
                _id:       "$organizationId",
                saleCount: { $sum: 1 },
            }},

            { $sort: { saleCount: -1 } },
            { $limit: limit },

            // Join organization name (meta-info only)
            { $lookup: {
                from:         "organizations",
                localField:   "_id",
                foreignField: "_id",
                as:           "org",
            }},
            { $unwind: { path: "$org", preserveNullAndEmptyArrays: true } },

            { $project: {
                _id:              0,
                organizationId:   "$_id",
                organizationName: "$org.name",
                saleCount:        1,
                // Explicitly exclude anything that could be business data
            }},
        ]);

        return res.status(200).json({
            success: true,
            message: "Most active organizations fetched",
            data:    results,
        });
    } catch (err) {
        console.error("getMostActiveOrganizations error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 8. getAllUsers ─────────────────────────────────────────────────────────
// GET /admin/users — superAdmin only
// Returns all non-superAdmin users across every organization.
// PRIVACY: identity fields only — no business data.
export const getAllUsers = async (req, res) => {
    try {
        const {
            search,
            role,
            status,
            organizationId,
            page  = 1,
            limit = 20,
        } = req.query;

        const pageNum  = Math.max(1, parseInt(page,  10) || 1);
        const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
        const skip     = (pageNum - 1) * limitNum;

        const match = { role: { $ne: "superAdmin" } };

        if (search) {
            const rx = { $regex: escapeRegex(search), $options: "i" };
            match.$or = [{ firstName: rx }, { lastName: rx }, { email: rx }];
        }
        if (role && ["admin","manager","cashier"].includes(role)) {
            match.role = role;
        }
        if (status === "active")   match.isActive = true;
        if (status === "inactive") match.isActive = false;
        if (organizationId && mongoose.isValidObjectId(organizationId)) {
            match.organizationId = new mongoose.Types.ObjectId(organizationId);
        }

        const [result] = await User.aggregate([
            { $match: match },
            { $sort: { createdAt: -1 } },
            { $facet: {
                data: [
                    { $skip: skip },
                    { $limit: limitNum },
                    // Join organization name
                    { $lookup: {
                        from: "organizations",
                        localField: "organizationId",
                        foreignField: "_id",
                        as: "org",
                    }},
                    { $project: {
                        firstName:      1,
                        lastName:       1,
                        email:          1,
                        role:           1,
                        isActive:       1,
                        organizationId: 1,
                        branchId:       1,
                        createdAt:      1,
                        organizationName: { $ifNull: [{ $arrayElemAt: ["$org.name", 0] }, "—"] },
                    }},
                ],
                total: [{ $count: "n" }],
            }},
        ]);

        const users = result?.data        ?? [];
        const total = result?.total[0]?.n ?? 0;

        return res.status(200).json({
            success: true,
            message: "Users fetched",
            data:    users,
            pagination: {
                total,
                page:       pageNum,
                limit:      limitNum,
                totalPages: Math.ceil(total / limitNum),
            },
        });
    } catch (err) {
        console.error("getAllUsers error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 9. createClient ────────────────────────────────────────────────────────
// POST /admin/organizations — superAdmin only
// There is no public signup and no payment gateway: the Dukaan Plus team sets
// up each client and sends the owner their email and temporary password over
// WhatsApp. The owner must change that password after first signing in.
const ownerSummary = (user) => ({
    id:    user._id,
    name:  `${user.firstName} ${user.lastName}`.trim(),
    email: user.email,
});

const isDuplicateEmail = (err) =>
    err?.code === 11000 && (err.keyPattern?.email || /email/.test(err.message ?? ""));

export const createClient = async (req, res) => {
    try {
        const { error, value } = validateInput(createClientSchema, req.body);
        if (error) return failValidation(res, error);

        // Type and dates (all Karachi days). A trial without a date runs
        // TRIAL_DAYS from its start; unlimited has no date at all.
        const today = todayLocal();
        const type = value.subscriptionType;
        const startDay = value.subscriptionStart ? karachiDay(value.subscriptionStart) : today;
        let paidDay = null;
        if (type !== "unlimited") {
            paidDay = value.paidUntil ? karachiDay(value.paidUntil) : null;
            if (!paidDay && type === "trial") paidDay = addDays(startDay, TRIAL_DAYS);
        }
        const problem = checkSubscriptionDates({ type, startDay, paidDay, today, isCreate: true });
        if (problem) throw dateRuleError(problem);

        const features = featuresToStore(value.features); // null = all
        const temporaryPassword = generateTemporaryPassword();

        // One transaction: if the owner can't be created (the email is taken),
        // the organization is rolled back too, so no empty tenant is left.
        // The unique index on User.email is what detects the duplicate.
        // (The legacy subscriptionStatus is no longer set here.)
        const { org, owner } = await runInTransaction(async (session) => {
            const [org] = await Organization.create([{
                name:               value.businessName,
                currency:           value.currency,
                subscriptionPlan:   value.subscriptionPlan,
                maxBranches:        value.maxBranches,
                subscriptionType:   type,
                subscriptionStart:  localMidnight(startDay),
                paidUntil:          paidDay ? endOfKarachiDay(paidDay) : null,
                graceDays:          value.graceDays,
                ...(features ? { enabledFeatures: features } : {}),
            }], { session });

            const [owner] = await User.create([{
                firstName:          value.ownerFirstName,
                lastName:           value.ownerLastName,
                email:              value.ownerEmail,
                phone:              value.ownerPhone || null,
                password:           temporaryPassword, // plain — pre-save hook hashes it
                role:               "admin",
                organizationId:     org._id,
                mustChangePassword: true,
            }], { session });

            return { org, owner };
        });

        // The response carries a password, so nothing along the way may keep it
        res.set("Cache-Control", "no-store");
        return res.status(201).json({
            success: true,
            message: "Client account created",
            data: {
                organization: {
                    _id:                org._id,
                    name:               org.name,
                    isActive:           org.isActive,
                    subscriptionPlan:   org.subscriptionPlan,
                    maxBranches:        org.maxBranches,
                    enabledFeatures:    enabledFeaturesOf(org.toObject()),
                    ...subscriptionFields(org.toObject()),
                    currency:           org.currency,
                    createdAt:          org.createdAt,
                },
                owner: ownerSummary(owner),
                // The only time the plain password leaves the server
                temporaryPassword,
            },
        });
    } catch (err) {
        if (isDuplicateEmail(err)) {
            const message = "An account with this email already exists";
            return res.status(409).json({
                success: false, message, code: "DUPLICATE", errors: { ownerEmail: message },
            });
        }
        return sendError(res, err, "createClient");
    }
};

// ── 10. resetOwnerPassword ─────────────────────────────────────────────────
// POST /admin/organizations/:id/reset-owner-password — superAdmin only
// Gives the owner a new temporary password and ends every session they have
// open (tokenVersion is part of each token; see middleware/authentication.js).
export const resetOwnerPassword = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return fail(res, 400, "Invalid organization ID");
        }

        const org = await Organization.exists({ _id: id });
        if (!org) return fail(res, 404, "Organization not found");

        // The owner is the first admin of the organization
        const owner = await User.findOne({ organizationId: id, role: "admin" })
            .sort({ createdAt: 1, _id: 1 });
        if (!owner) throw new AppError(404, "This organization has no owner account");

        const temporaryPassword = generateTemporaryPassword();
        owner.password = temporaryPassword; // plain — pre-save hook hashes it
        owner.mustChangePassword = true;
        owner.tokenVersion = (owner.tokenVersion ?? 0) + 1;
        await owner.save();

        res.set("Cache-Control", "no-store");
        return res.status(200).json({
            success: true,
            message: "Owner password reset",
            data: {
                owner: ownerSummary(owner),
                temporaryPassword,
            },
        });
    } catch (err) {
        return sendError(res, err, "resetOwnerPassword");
    }
};
