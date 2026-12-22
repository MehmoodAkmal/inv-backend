import express from "express";
import {
    getPlatformStats,
    getOrganizations,
    getOrganizationDetail,
    toggleOrganizationStatus,
    updateOrganizationPlan,
    getSignupTrend,
    getMostActiveOrganizations,
    getAllUsers,
    createClient,
    resetOwnerPassword,
    renewOrganization,
    updateOrganizationFeatures,
} from "../controller/superAdminController.js";
import { authentication } from "../middleware/authentication.js";
import { authorization } from "../middleware/authorization.js";
import { superAdminGuard } from "../middleware/superAdminGuard.js";

const superAdminRouter = express.Router();

// Every route in this file requires superAdmin authentication, role verification,
// optional security secret validation, and audit logging.
const guard = [authentication, authorization("superAdmin"), superAdminGuard];

// Platform-level stats (counts only — no business data)
superAdminRouter.get("/admin/stats",                             ...guard, getPlatformStats);

// Organization list (paginated, filtered, sorted — meta only)
// ?status=active|suspended &plan= &type=trial|paid|unlimited
// &subscription=active|due_soon|grace|expired|no_date|unlimited
superAdminRouter.get("/admin/organizations",                     ...guard, getOrganizations);

// Create a client: organization + owner account with a temporary password
superAdminRouter.post("/admin/organizations",                    ...guard, createClient);

// Single organization detail (meta + user/branch lists — no business data)
superAdminRouter.get("/admin/organizations/:id",                 ...guard, getOrganizationDetail);

// Flip isActive: true <-> false (suspend / reactivate)
superAdminRouter.patch("/admin/organizations/:id/toggle-status", ...guard, toggleOrganizationStatus);

// Update plan, branch limit, subscription type / dates / grace days
superAdminRouter.patch("/admin/organizations/:id/plan",          ...guard, updateOrganizationPlan);

// Renew by 1/3/6/12 months (compare-and-set; a trial becomes paid)
superAdminRouter.put("/admin/organizations/:id/features",        ...guard, updateOrganizationFeatures);

superAdminRouter.post("/admin/organizations/:id/renew",          ...guard, renewOrganization);

// New temporary password for the owner; ends their open sessions
superAdminRouter.post("/admin/organizations/:id/reset-owner-password", ...guard, resetOwnerPassword);

// Daily signup counts over the last N days (for trend chart)
superAdminRouter.get("/admin/signup-trend",                      ...guard, getSignupTrend);

// Top N orgs by sale count (COUNT only — no monetary data)
superAdminRouter.get("/admin/active-organizations",              ...guard, getMostActiveOrganizations);

// All users across all orgs (identity + role only — no business data)
superAdminRouter.get("/admin/users", ...guard, getAllUsers);

export default superAdminRouter;
