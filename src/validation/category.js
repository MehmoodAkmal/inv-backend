import joi from "joi";

export const NO_COMMA_MESSAGE = "A category name can't contain a comma";
export const MAX_BULK_NAMES = 20;

// No "," or "،" (Arabic/Urdu comma): commas separate names in the bulk add box.
const categoryName = () => joi.string().min(2).max(100).trim()
    .pattern(/^[^,،]*$/)
    .messages({ "string.pattern.base": NO_COMMA_MESSAGE });

export const createCategorySchema = joi.object({
    name: categoryName().required(),
});

export const updateCategorySchema = joi.object({
    name: categoryName().optional(),
    isActive: joi.boolean().optional(),
}).min(1); // at least one field required

// POST /categories/bulk: errors land on errors["names.N"] (one name) or errors.names (the list).
export const bulkCreateCategoriesSchema = joi.object({
    names: joi.array().items(categoryName()).min(1).max(MAX_BULK_NAMES).required(),
});
