import mongoose from "mongoose";
import Category from "../Schemas/category.js";
import { createCategorySchema, updateCategorySchema, bulkCreateCategoriesSchema } from "../validation/category.js";
import { validateInput } from "../utils/validation.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { sendError } from "../utils/transaction.js";
import { categoryNameKey, normalizeCategoryName } from "../utils/categoryName.js";
import {
    assertNameFree,
    createMany,
    duplicateErrorAfterRace,
} from "../services/categoryService.js";

// POST /categories
// 409 { code: DUPLICATE, errors: { name }, reason: exists | exists_inactive } for a taken name.
export const createCategory = async (req, res) => {
    try {
        const { error, value } = validateInput(createCategorySchema, req.body);
        if (error) return failValidation(res, error);

        const organizationId = req.user.organizationId;
        const name = normalizeCategoryName(value.name);
        await assertNameFree(organizationId, name);

        let category;
        try {
            category = await Category.create({ organizationId, name });
        } catch (err) {
            // Backstop: another request saved the same name after our check.
            if (err.code === 11000) throw await duplicateErrorAfterRace(organizationId, name);
            throw err;
        }

        return res.status(201).json({
            success: true,
            message: "Category created successfully",
            data: category,
        });
    } catch (error) {
        return sendError(res, error, "createCategory");
    }
};

// POST /categories/bulk  { names: [..] }
// 201 if at least one was created, 200 if every name was skipped:
//   data: { created: [category], skipped: [{ name, existingName?, reason }] }
export const createCategoriesBulk = async (req, res) => {
    try {
        const { error, value } = validateInput(bulkCreateCategoriesSchema, req.body);
        if (error) return failValidation(res, error);

        const { created, skipped } = await createMany(req.user.organizationId, value.names);
        const n = created.length;
        return res.status(n > 0 ? 201 : 200).json({
            success: true,
            message: n > 0
                ? `${n} ${n === 1 ? "category" : "categories"} created`
                : "No new categories were created",
            data: { created, skipped },
        });
    } catch (error) {
        return sendError(res, error, "createCategoriesBulk");
    }
};

// GET /categories — admin + manager
// ?includeInactive=true  shows soft-deleted categories too
export const getCategories = async (req, res) => {
    try {
        const organizationId = req.user.organizationId;
        const filter = { organizationId };

        if (req.query.includeInactive !== "true") {
            filter.isActive = true;
        }

        const categories = await Category.find(filter).sort({ nameKey: 1, name: 1 });

        const formattedCategories = categories.map((cat) => {
            const doc = cat.toObject ? cat.toObject() : { ...cat };
            if (doc.name) {
                doc.name = normalizeCategoryName(doc.name);
            }
            return doc;
        });

        return res.status(200).json({
            success: true,
            message: "Categories fetched successfully",
            data: formattedCategories,
        });
    } catch (error) {
        console.error("getCategories error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};

// PUT /categories/:id
// Renaming to another category's name: 409 like create. Changing only the case
// or spacing of the same category's own name is allowed.
export const updateCategory = async (req, res) => {
    const organizationId = req.user.organizationId;
    const { id } = req.params;
    let name;
    try {
        const { error, value } = validateInput(updateCategorySchema, req.body);
        if (error) return failValidation(res, error);

        if (!mongoose.isValidObjectId(id)) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        // Ownership check: 404 regardless of cross-org existence
        const category = await Category.findOne({ _id: id, organizationId }, { _id: 1 }).lean();
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        const updatePayload = { ...value };
        if (updatePayload.name !== undefined) {
            name = normalizeCategoryName(updatePayload.name);
            updatePayload.name = name;
            updatePayload.nameKey = categoryNameKey(name);
            await assertNameFree(organizationId, name, { excludeId: id });
        }

        const updated = await Category.findOneAndUpdate(
            { _id: id, organizationId },
            { $set: updatePayload },
            { returnDocument: "after", runValidators: true }
        );
        if (!updated) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        return res.status(200).json({
            success: true,
            message: "Category updated successfully",
            data: updated,
        });
    } catch (error) {
        if (error.code === 11000) {
            // Backstop: another request took this name after our check.
            return sendError(res, await duplicateErrorAfterRace(organizationId, name, { excludeId: id }), "updateCategory");
        }
        return sendError(res, error, "updateCategory");
    }
};

// DELETE /categories/:id — admin only (soft delete)
export const deactivateCategory = async (req, res) => {
    try {
        const { id } = req.params;
        const organizationId = req.user.organizationId;

        const category = await Category.findOne({ _id: id, organizationId });
        if (!category) {
            return res.status(404).json({ success: false, message: "Category not found" });
        }

        if (!category.isActive) {
            return res.status(400).json({ success: false, message: "Category is already inactive" });
        }

        await Category.findByIdAndUpdate(id, { $set: { isActive: false } });

        return res.status(200).json({
            success: true,
            message: "Category deactivated successfully",
            data: null,
        });
    } catch (error) {
        console.error("deactivateCategory error:", error);
        return res.status(500).json({ success: false, message: "An unexpected error occurred" });
    }
};
