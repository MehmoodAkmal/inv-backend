import joi from "joi";
import Branch from "../Schemas/branch.js";
import { AppError, sendError } from "../utils/transaction.js";
import { objectId, resolveBranch } from "../utils/controllerHelpers.js";
import { buildCatalog } from "../services/posCatalogService.js";

const catalogQuerySchema = joi.object({
    branchId: objectId().optional(),
    since:    joi.date().iso().optional(),
});

// GET /pos/catalog?branchId&since — documented in routes/posRoutes.js
export const getCatalog = async (req, res) => {
    try {
        const { error, value } = catalogQuerySchema.validate(req.query);
        if (error) throw new AppError(400, error.message);

        const { organizationId } = req.user;
        const branchId = resolveBranch(req, value.branchId, "load the catalog of");
        const branch = await Branch.findOne({ _id: branchId, organizationId, isActive: true })
            .select("name address phone").lean();
        if (!branch) throw new AppError(400, "Branch not found or inactive");

        const data = await buildCatalog({ organizationId, branch, since: value.since ?? null });
        return res.status(200).json({ success: true, message: "Catalog fetched", data });
    } catch (err) {
        return sendError(res, err, "getCatalog");
    }
};
