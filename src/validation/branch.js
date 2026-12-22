import joi from "joi";

export const createBranchSchema = joi.object({
    name: joi.string().trim().min(2).max(100).required(),
    address: joi.string().max(300).allow("").optional(),
});

export const updateBranchSchema = joi.object({
    name: joi.string().trim().min(2).max(100).optional(),
    address: joi.string().max(300).allow("").optional(),
}).min(1); // at least one field must be present
