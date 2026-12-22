import joi from "joi";
import { phone } from "../utils/phone.js";
import {
  DEFAULT_GRACE_DAYS, MAX_GRACE_DAYS, MIN_GRACE_DAYS, SUBSCRIPTION_TYPES,
} from "../utils/subscription.js";
import { FEATURE_KEYS } from "../utils/features.js";

export const RENEW_MONTHS = Object.freeze([1, 3, 6, 12]);

const graceDays = joi.number().integer().min(MIN_GRACE_DAYS).max(MAX_GRACE_DAYS);

// null = every feature. Checked as a whole so the error sits on "features".
const features = joi.array().items(joi.string()).allow(null)
  .custom((value, helpers) => {
    const unknown = value.filter((key) => !FEATURE_KEYS.includes(key));
    return unknown.length ? helpers.message({ custom: `Unknown feature: ${unknown.join(", ")}` }) : value;
  });

// PUT /admin/organizations/:id/features
export const updateFeaturesSchema = joi.object({ features: features.required() });

// POST /admin/organizations — the super admin sets up a new client
export const createClientSchema = joi.object({
  businessName: joi.string().min(2).max(100).trim().required(),
  ownerFirstName: joi.string().min(2).max(50).trim().required(),
  ownerLastName: joi.string().min(2).max(50).trim().required(),
  ownerEmail: joi.string().email().lowercase().trim().required(),
  ownerPhone: phone({ max: 25 }),
  currency: joi
    .object({
      code: joi.string().max(10).trim().uppercase().default("PKR"),
      symbol: joi.string().max(10).trim().default("Rs."),
    })
    .default({ code: "PKR", symbol: "Rs." }),
  subscriptionPlan: joi.string().valid("free", "basic", "pro").default("basic"),
  maxBranches: joi.number().integer().min(1).required(),
  features: features.optional(),
  // LEGACY, not used for access: still accepted from older clients, ignored
  subscriptionStatus: joi.any().strip(),
  subscriptionType: joi.string().valid(...SUBSCRIPTION_TYPES).required(),
  // Dates: "YYYY-MM-DD" (read as a Karachi day) or an ISO date-time
  subscriptionStart: joi.date().allow(null).optional(),
  // paid: required. trial: optional (the server uses start + TRIAL_DAYS).
  // unlimited: ignored (stored as null).
  paidUntil: joi.when("subscriptionType", {
    switch: [
      { is: "paid", then: joi.date().required() },
      { is: "trial", then: joi.date().allow(null).optional() },
    ],
    otherwise: joi.any().strip(),
  }),
  graceDays: graceDays.default(DEFAULT_GRACE_DAYS),
});

// PATCH /admin/organizations/:id/plan — every field optional. Date rules
// depend on the resulting type (see superAdminController.updateOrganizationPlan).
export const updatePlanSchema = joi.object({
  subscriptionPlan: joi.string().valid("free", "basic", "pro").optional(),
  maxBranches: joi.number().integer().min(1).optional(),
  subscriptionType: joi.string().valid(...SUBSCRIPTION_TYPES).optional(),
  subscriptionStart: joi.date().allow(null).optional(),
  // null clears it (only valid when the type ends up "unlimited")
  paidUntil: joi.date().allow(null).optional(),
  graceDays: graceDays.optional(),
  // Needed to save a paid-until day in the past (can block the client at once)
  confirmPastDate: joi.boolean().default(false),
});

// POST /admin/organizations/:id/renew
export const renewSchema = joi.object({
  months: joi.number().valid(...RENEW_MONTHS).required(),
  // The paid-until day the Super Admin saw ("YYYY-MM-DD", null = none):
  // a different stored day means someone changed it meanwhile → 409
  expectedPaidUntil: joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(null).required()
    .messages({ "string.pattern.base": '"expectedPaidUntil" must be a date (YYYY-MM-DD)' }),
});
