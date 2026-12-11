import joi from "joi";

// POST /admin/organizations — the super admin sets up a new client
export const createClientSchema = joi.object({
  businessName: joi.string().min(2).max(100).trim().required(),
  ownerFirstName: joi.string().min(2).max(50).trim().required(),
  ownerLastName: joi.string().min(2).max(50).trim().required(),
  ownerEmail: joi.string().email().lowercase().trim().required(),
  ownerPhone: joi.string().max(25).trim().allow("", null).optional(),
  currency: joi
    .object({
      code: joi.string().max(10).trim().uppercase().default("PKR"),
      symbol: joi.string().max(10).trim().default("Rs."),
    })
    .default({ code: "PKR", symbol: "Rs." }),
  subscriptionPlan: joi.string().valid("free", "basic", "pro").default("basic"),
  maxBranches: joi.number().integer().min(1).required(),
  subscriptionStatus: joi.string().valid("trial", "active", "expired", "cancelled").default("active"),
  paidUntil: joi.date().allow(null).optional(),
});

// PATCH /admin/organizations/:id/plan
export const updatePlanSchema = joi.object({
  subscriptionPlan: joi.string().valid("free", "basic", "pro").required(),
  maxBranches: joi.number().integer().min(1).required(),
  // Optional; null clears it
  paidUntil: joi.date().allow(null).optional(),
});
