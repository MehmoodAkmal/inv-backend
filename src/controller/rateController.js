import { sendError } from "../utils/transaction.js";
import { failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { rateHistorySchema, saveRatesSchema } from "../validation/rate.js";
import * as rateService from "../services/rateService.js";

/** Today's rates (plans/daily-rates.md section 3). Owner only. */

// GET /rates
export const getRates = async (req, res) => {
    try {
        const data = await rateService.listRates({ organizationId: req.user.organizationId });
        return res.status(200).json({ success: true, message: "Rates fetched", data });
    } catch (err) {
        return sendError(res, err, "getRates");
    }
};

// PUT /rates
export const saveRates = async (req, res) => {
    try {
        const { error, value } = validateInput(saveRatesSchema, req.body ?? {});
        if (error) return failValidation(res, error);
        const { organizationId, id: userId } = req.user;
        const data = await rateService.saveRates({ organizationId, userId, rates: value.rates });
        return res.status(200).json({ success: true, message: data.saved ? "Rates saved" : "These rates were already saved", data });
    } catch (err) {
        return sendError(res, err, "saveRates");
    }
};

// GET /rates/history
export const getRateHistory = async (req, res) => {
    try {
        const { error, value } = validateInput(rateHistorySchema, req.query);
        if (error) return failValidation(res, error);
        const { rows, hasMore } = await rateService.rateHistory({ organizationId: req.user.organizationId, ...value });
        return res.status(200).json({ success: true, message: "Rate history fetched", data: rows, pagination: { hasMore } });
    } catch (err) {
        return sendError(res, err, "getRateHistory");
    }
};
