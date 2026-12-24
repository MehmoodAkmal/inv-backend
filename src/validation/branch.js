import joi from "joi";
import { BRANCH_PHONE, phone, phoneOnUpdate } from "../utils/phone.js";

export const createBranchSchema = joi.object({
    name: joi.string().trim().min(2).max(100).required(),
    address: joi.string().max(300).allow("").optional(),
    phone: phone({ max: 20, accept: BRANCH_PHONE }),
});

export const updateBranchSchema = joi.object({
    name: joi.string().trim().min(2).max(100).optional(),
    address: joi.string().max(300).allow("").optional(),
    // Checked against the stored phone in the controller (only when it changed).
    phone: phoneOnUpdate({ max: 20 }),
}).min(1); // at least one field must be present
