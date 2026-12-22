import joi from "joi";

const objectId = () => joi.string().hex().length(24);

// YYYY-MM regex — validated here at the Joi layer so the controller
// never receives a malformed month string.
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;

export const recordSalaryPaymentSchema = joi.object({
    employeeId: objectId().required(),
    month:      joi.string().pattern(monthPattern).required()
                   .messages({ "string.pattern.base": "month must be in YYYY-MM format (e.g. 2026-08)" }),
    amount:     joi.number().min(0.01).required(),
    // Accepted for old clients but ignored: the server computes the status.
    status:     joi.string().valid("paid", "partial", "pending").optional(),
    // Paying above the monthly salary on purpose; needs a note.
    isBonus:    joi.boolean().optional(),
    note:       joi.string().max(300).trim().optional().allow("", null)
                   .when("isBonus", { is: true, then: joi.string().max(300).trim().min(1).required().invalid("", null)
                       .messages({ "any.required": "Write a note for the bonus", "string.empty": "Write a note for the bonus", "string.min": "Write a note for the bonus", "any.invalid": "Write a note for the bonus" }) }),
    // Money account this payout came from (null/absent = the branch's drawer).
    moneyAccountId: objectId().optional().allow(null, ""),
});

export const getSalaryPaymentsSchema = joi.object({
    branchId:   objectId().optional(),
    employeeId: objectId().optional(),
    month:      joi.string().pattern(monthPattern).optional(),
    page:       joi.number().integer().min(1).default(1),
    limit:      joi.number().integer().min(1).max(200).default(20),
});

export const reverseSalaryPaymentSchema = joi.object({
    paymentIndex: joi.number().integer().min(0).required(),
    reason:       joi.string().trim().min(3).max(300).required()
                      .messages({ "string.empty": "Write the reason", "string.min": "Write the reason (at least 3 letters)", "any.required": "Write the reason" }),
});
