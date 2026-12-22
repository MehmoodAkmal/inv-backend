import joi from "joi";
import { phone, phoneOnUpdate } from "../utils/phone.js";

const objectId = () => joi.string().hex().length(24);

export const createCustomerSchema = joi.object({
    branchId: objectId().optional().allow("", null),
    name:     joi.string().min(2).max(100).trim().required(),
    phone:    phone({ max: 20 }),
    address:  joi.string().max(200).trim().optional().allow("", null),
    openingBalance: joi.number().min(0).default(0),
    // Retry after a "same name" warning (a different person with the same name).
    confirmDuplicate: joi.boolean().optional(),
});

export const reactivateCustomerSchema = joi.object({
    confirmDuplicate: joi.boolean().optional(),
});

export const updateCustomerSchema = joi.object({
    name:     joi.string().min(2).max(100).trim().optional(),
    // Checked against the stored phone in the controller (only when it changed).
    phone:    phoneOnUpdate({ max: 20 }),
    address:  joi.string().max(200).trim().optional().allow("", null),
    // Ignored (kept so older clients do not fail): use POST /customers/:id/reactivate.
    isActive: joi.boolean().optional(),
    confirmDuplicate: joi.boolean().optional(),
}).min(1);
