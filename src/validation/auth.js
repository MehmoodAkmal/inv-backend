import joi from "joi";
import { MIN_PASSWORD_LENGTH } from "../utils/password.js";

export const loginSchema = joi.object({
  // Stored emails are lowercase; owners often type theirs with capitals
  email: joi.string().email().lowercase().trim().required(),
  // Not MIN_PASSWORD_LENGTH: people with an older, shorter password must get in
  password: joi.string().min(6).required()
});

export const signupSchema = joi.object({
  firstName: joi.string().min(2).max(50).required(),
  lastName: joi.string().min(2).max(50).required(),
  email: joi.string().email().required(),
  password: joi.string().min(MIN_PASSWORD_LENGTH).max(128).required(),
  organizationName: joi.string().min(2).max(100).required(),
  currency: joi.object({
    code: joi.string().max(10).optional(),
    symbol: joi.string().max(10).optional(),
  }).optional(),
  currencyCode: joi.string().max(10).optional(),
  currencySymbol: joi.string().max(10).optional(),
});

export const createStaffSchema = joi.object({
  firstName: joi.string().min(2).max(50).required(),
  lastName: joi.string().min(2).max(50).required(),
  email: joi.string().email().required(),
  password: joi.string().min(MIN_PASSWORD_LENGTH).max(128).required(),
  role: joi.string().valid("manager", "cashier").required(),
  branchId: joi.string().hex().length(24).required(),
});

export const updateStaffSchema = joi.object({
  firstName: joi.string().min(2).max(50).optional(),
  lastName: joi.string().min(2).max(50).optional(),
  branchId: joi.string().hex().length(24).optional(),
  isActive: joi.boolean().optional(),
}).min(1); // at least one field must be present
