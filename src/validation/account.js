import joi from "joi";
import { phoneOnUpdate } from "../utils/phone.js";
import { MIN_PASSWORD_LENGTH } from "../utils/password.js";

export const updateProfileSchema = joi.object({
  firstName: joi.string().min(2).max(50).trim().required(),
  lastName: joi.string().min(2).max(50).trim().required(),
  email: joi.string().email().lowercase().trim().required(),
  // Checked against the stored phone in the controller (only when it changed).
  phone: phoneOnUpdate({ max: 25 }),
});

export const changePasswordSchema = joi.object({
  currentPassword: joi.string().required().messages({
    "string.empty": "Current password is required",
    "any.required": "Current password is required",
  }),
  newPassword: joi.string().min(MIN_PASSWORD_LENGTH).max(128).required().messages({
    "string.min": `New password must be at least ${MIN_PASSWORD_LENGTH} characters long`,
    "string.empty": "New password is required",
    "any.required": "New password is required",
  }),
  confirmPassword: joi.string().valid(joi.ref("newPassword")).required().messages({
    "any.only": "Confirm password does not match new password",
    "string.empty": "Please confirm your new password",
    "any.required": "Confirm password is required",
  }),
});

export const updateOrganizationSchema = joi.object({
  name: joi.string().min(2).max(100).trim().required().messages({
    "string.min": "Organization name must be at least 2 characters",
    "string.empty": "Organization name is required",
    "any.required": "Organization name is required",
  }),
  currency: joi
    .object({
      code: joi.string().max(10).trim().uppercase().optional(),
      symbol: joi.string().max(10).trim().optional(),
    })
    .optional(),
  currencyCode: joi.string().max(10).trim().uppercase().optional(),
  currencySymbol: joi.string().max(10).trim().optional(),
  adjustmentApprovalLimit: joi.number().min(0).optional(),
  // Percent of the sale subtotal a manager / cashier may discount (0 = none).
  discountLimitManager: joi.number().min(0).max(100).optional(),
  discountLimitCashier: joi.number().min(0).max(100).optional(),
  // May a branch sell on credit to, and collect from, another branch's customers?
  shareCustomers: joi.boolean().optional(),
});

export const skipSetupStepSchema = joi.object({
  step: joi.string().valid("team", "firstSale").required().messages({
    "any.only": "Only the team and first sale steps can be skipped",
    "any.required": "Choose which step to skip",
  }),
});
