import User, { hashPassword } from "../Schemas/auth.js";
import Branch from "../Schemas/branch.js";
import Organization from "../Schemas/organization.js";
import Employee from "../Schemas/employee.js";
import {
  updateProfileSchema,
  changePasswordSchema,
  updateOrganizationSchema,
  skipSetupStepSchema,
} from "../validation/account.js";
import { createSessionToken } from "../utils/accesstoken.js";
import * as setupService from "../services/setupService.js";
import { sendError, AppError } from "../utils/transaction.js";
import { resolvePhoneUpdate } from "../utils/phone.js";
import { validateInput } from "../utils/validation.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { subscriptionSummary } from "../utils/subscriptionAccess.js";
import { sharesCustomers } from "../services/customerSharingService.js";

const STAFF_ROLES = ["manager", "cashier"];
const tidyName = (name) => String(name ?? "").trim().replace(/\s+/g, " ");
const sameName = (a, b) => tidyName(a) === tidyName(b);

/**
 * GET /account/subscription
 * The caller's subscription summary, already computed by the authentication
 * middleware from its cached org fields: no extra database read. An expired
 * owner can still call it (EXPIRED_OWNER_ROUTES), e.g. for "Check again".
 */
export const getAccountSubscription = (req, res) => {
  // superAdmin has no org: the middleware skips them, so fall back here
  const data = req.subscription ?? subscriptionSummary(null);
  res.set("Cache-Control", "no-store");
  return res.status(200).json({ success: true, data: { ...data, disabledFeatures: req.disabledFeatures ?? [] } });
};

/**
 * GET /account/profile
 * Retrieves full profile details for the authenticated user,
 * including linked branch, organization, and employee metadata if applicable.
 * `employee` is absent when no employee record is linked to this login.
 */
export const getAccountProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password").lean();
    if (!user) {
      return res.status(404).json({ success: false, message: "User account not found" });
    }

    const [branch, organization, employee] = await Promise.all([
      user.branchId ? Branch.findById(user.branchId).lean() : null,
      user.organizationId ? Organization.findById(user.organizationId).lean() : null,
      // The linked login only, never the name: a namesake's salary must not show
      Employee.findOne({ userId: user._id }).lean(),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          phone: user.phone || null,
          role: user.role,
          isActive: user.isActive,
          mustChangePassword: user.mustChangePassword === true,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
        branch: branch
          ? {
              id: branch._id,
              name: branch.name,
              address: branch.address,
              phone: branch.phone,
              city: branch.city,
            }
          : null,
        organization: organization
          ? {
              id: organization._id,
              name: organization.name,
              currency: organization.currency || { code: "PKR", symbol: "Rs." },
              subscriptionPlan: organization.subscriptionPlan,
              subscriptionStatus: organization.subscriptionStatus,
              maxBranches: organization.maxBranches,
              adjustmentApprovalLimit: organization.adjustmentApprovalLimit ?? 10000,
              discountLimitManager: organization.discountLimitManager ?? 10,
              discountLimitCashier: organization.discountLimitCashier ?? 5,
              shareCustomers: sharesCustomers(organization),
            }
          : null,
        ...(employee
          ? {
              employee: {
                id: employee._id,
                designation: employee.designation,
                phone: employee.phone,
                monthlySalary: employee.monthlySalary,
              },
            }
          : {}),
      },
    });
  } catch (error) {
    console.error("getAccountProfile error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch account profile" });
  }
};

/**
 * PUT /account/profile
 * Updates the user's first name, last name, email, and phone.
 * Synchronizes linked employee records and returns the updated user context.
 * Staff cannot change their own name (403 NAME_OWNER_ONLY, nothing is saved):
 * it is on every sale and day close they made. The same name again is fine.
 */
export const updateAccountProfile = async (req, res) => {
  try {
    const { error, value } = validateInput(updateProfileSchema, req.body);
    if (error) return failValidation(res, error);

    const { firstName, lastName, email, phone } = value;

    // Duplicate email verification across accounts
    const existing = await User.findOne({
      email: email.toLowerCase(),
      _id: { $ne: req.user.id },
    });
    if (existing) {
      const message = "This email address is already in use by another account.";
      return fail(res, 409, message, { code: "DUPLICATE", errors: { email: message } });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User account not found" });
    }

    const isStaff = STAFF_ROLES.includes(user.role);
    if (isStaff && (!sameName(user.firstName, firstName) || !sameName(user.lastName, lastName))) {
      return fail(res, 403, "Only the owner can change your name. Ask the owner to change it on the Team page.",
        { code: "NAME_OWNER_ONLY" });
    }
    if (!isStaff) {
      user.firstName = firstName;
      user.lastName = lastName;
    }
    user.email = email.toLowerCase();
    // Checked only when the phone changed (an old bad number never blocks other edits).
    const newPhone = resolvePhoneUpdate(user.phone, phone);
    if (newPhone !== undefined) user.phone = newPhone;
    await user.save();

    // Synchronize linked employee name and phone if one exists (the name on
    // the payroll is the owner's too, so a staff save only carries the phone)
    try {
      await Employee.updateMany(
        { userId: user._id },
        {
          ...(isStaff ? {} : { name: `${firstName} ${lastName}`.trim() }),
          ...(newPhone ? { phone: newPhone } : {}),
        }
      );
    } catch (empErr) {
      console.warn("updateAccountProfile: sync with employee record failed:", empErr.message);
    }

    const org = user.organizationId
      ? await Organization.findById(user.organizationId).lean()
      : null;
    const currency = org?.currency || { code: "PKR", symbol: "Rs." };

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      user: {
        id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        phone: user.phone,
        role: user.role,
        organizationId: user.organizationId,
        branchId: user.branchId,
        currency: currency,
      },
    });
  } catch (error) {
    if (error instanceof AppError) return sendError(res, error, "updateAccountProfile");
    console.error("updateAccountProfile error:", error);
    return res.status(500).json({ success: false, message: "Failed to update account profile" });
  }
};

/**
 * PUT /account/change-password
 * Safely changes the user's password after verifying their current password.
 * Ends every session of this person and returns a new token for this device.
 */
export const changePassword = async (req, res) => {
  try {
    const { error, value } = validateInput(changePasswordSchema, req.body);
    if (error) return failValidation(res, error);

    const { currentPassword, newPassword } = value;

    const user = await User.findById(req.user.id).select("+password");
    if (!user) {
      return res.status(404).json({ success: false, message: "User account not found" });
    }

    const wrongPassword = () => {
      const message = "Current password does not match. Please verify and try again.";
      return fail(res, 400, message, { code: "BUSINESS_RULE", errors: { currentPassword: message } });
    };
    if (!(await user.comparePassword(currentPassword))) return wrongPassword();

    // A temporary password was sent over WhatsApp, so keeping it is not allowed
    if (user.mustChangePassword && newPassword === currentPassword) {
      const message = "Please choose a new password that is different from the temporary one.";
      return fail(res, 400, message, { code: "BUSINESS_RULE", errors: { newPassword: message } });
    }

    // Only if the password is still the one checked above: of two changes at once
    // (or a change and a reset) one wins, and the other's current password is wrong.
    const changed = await User.findOneAndUpdate(
      { _id: user._id, password: user.password },
      {
        $set: { password: await hashPassword(newPassword), mustChangePassword: false },
        $inc: { tokenVersion: 1 },
      },
      { returnDocument: "after" }
    );
    if (!changed) return wrongPassword();

    res.set("Cache-Control", "no-store");
    return res.status(200).json({
      success: true,
      message: "Password changed successfully. You can now use your new password.",
      mustChangePassword: false,
      data: { token: createSessionToken(changed) },
    });
  } catch (error) {
    console.error("changePassword error:", error);
    return res.status(500).json({ success: false, message: "Failed to change password" });
  }
};

/**
 * PUT /account/organization
 * Admin-only endpoint to update organization details (name, currency code & symbol,
 * limits, shareCustomers). A setting that is not sent keeps its value.
 */
export const updateOrganizationSettings = async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "Only organization administrators can update organization settings.",
      });
    }

    if (!req.user.organizationId) {
      return res.status(400).json({
        success: false,
        message: "No organization associated with this account.",
      });
    }

    const { error, value } = validateInput(updateOrganizationSchema, req.body);
    if (error) return failValidation(res, error);

    const { name, currency, currencyCode, currencySymbol, adjustmentApprovalLimit,
      discountLimitManager, discountLimitCashier, shareCustomers } = value;
    const resolvedCurrency = {
      code: (currency?.code || currencyCode || "PKR").toUpperCase().trim(),
      symbol: (currency?.symbol || currencySymbol || "Rs.").trim(),
    };

    const updatedOrg = await Organization.findByIdAndUpdate(
      req.user.organizationId,
      {
        name: name.trim(),
        currency: resolvedCurrency,
        ...(adjustmentApprovalLimit !== undefined ? { adjustmentApprovalLimit } : {}),
        ...(discountLimitManager !== undefined ? { discountLimitManager } : {}),
        ...(discountLimitCashier !== undefined ? { discountLimitCashier } : {}),
        ...(shareCustomers !== undefined ? { shareCustomers } : {}),
      },
      { returnDocument: "after" }
    ).lean();

    if (!updatedOrg) {
      return res.status(404).json({ success: false, message: "Organization not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Organization settings updated successfully",
      organization: {
        id: updatedOrg._id,
        name: updatedOrg.name,
        currency: updatedOrg.currency,
        subscriptionPlan: updatedOrg.subscriptionPlan,
        subscriptionStatus: updatedOrg.subscriptionStatus,
        maxBranches: updatedOrg.maxBranches,
        adjustmentApprovalLimit: updatedOrg.adjustmentApprovalLimit ?? 10000,
        discountLimitManager: updatedOrg.discountLimitManager ?? 10,
        discountLimitCashier: updatedOrg.discountLimitCashier ?? 5,
        shareCustomers: sharesCustomers(updatedOrg),
      },
    });
  } catch (error) {
    console.error("updateOrganizationSettings error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update organization settings",
    });
  }
};

/**
 * GET /account/setup-status — owner only.
 * What the guided setup still needs, worked out from the data.
 */
export const getSetupStatus = async (req, res) => {
  try {
    const data = await setupService.getSetupStatus(req.user.organizationId);
    return res.status(200).json({ success: true, message: "Setup status fetched", data });
  } catch (err) {
    return sendError(res, err, "getSetupStatus");
  }
};

/**
 * PUT /account/setup-status/skip — owner only. Body: { step: "team" | "firstSale" }.
 * Returns the new setup status.
 */
export const skipSetupStep = async (req, res) => {
  try {
    const { error, value } = validateInput(skipSetupStepSchema, req.body);
    if (error) return failValidation(res, error);
    const data = await setupService.skipSetupStep(req.user.organizationId, value.step);
    return res.status(200).json({ success: true, message: "Step skipped", data });
  } catch (err) {
    return sendError(res, err, "skipSetupStep");
  }
};
