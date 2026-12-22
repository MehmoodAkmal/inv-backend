import joi from "joi";

const objectId = () => joi.string().hex().length(24);

/**
 * POST /ledger/start body. `amounts` are the opening amounts the owner types
 * for money accounts (drawers, banks, wallets, Cash with owner). Each amount
 * is required (null, blank or missing is refused, never 0), and the service
 * refuses a start that leaves out an account the proposal left blank. Amounts cannot be negative (owner decision: no
 * overdraft yet). `confirm` must be the literal true.
 */
export const startLedgerSchema = joi.object({
    confirm: joi.boolean().valid(true).required()
        .messages({ "any.only": "Please confirm that you understand the ledger cannot be undone", "any.required": "Please confirm that you understand the ledger cannot be undone" }),
    amounts: joi.array().items(joi.object({
        accountId: objectId().required(),
        amount: joi.number().min(0).max(1e12).required()
            .messages({
                "number.min": "Opening amounts cannot be negative",
                "number.base": "Type an amount for this account (0 if there is none)",
                "any.required": "Type an amount for this account (0 if there is none)",
            }),
    })).max(500).default([]),
    proposalHash: joi.string().trim().min(8).max(64).required(),
});
