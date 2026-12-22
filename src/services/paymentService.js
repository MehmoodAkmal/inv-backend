import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Sale from "../Schemas/sale.js";
import Branch from "../Schemas/branch.js";
import { AppError, runInTransaction, round2 } from "../utils/transaction.js";
import { incrementBalance } from "./saleService.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { resolveMoneyAccount } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { customerPaymentDraft } from "./ledger/rules.js";
import { assertFeature } from "../utils/features.js";

/**
 * Record a payment received from a customer. The balance check and the
 * decrement are one atomic operation, so two payments arriving together can
 * never take a balance below zero.
 *
 * Made after today's close of the branch (pending or approved): still
 * saved, the entry gets afterDayClose: true and a DayCloseChange row
 * (cashEffect +amount). A replay returns before any of that, so it is never
 * flagged or logged twice.
 *
 * Returns { entry, currentBalance, replayed }.
 */
export async function recordPayment(input) {
    const { organizationId, idempotencyKey } = input;

    const replay = async () => {
        const entry = await LedgerEntry.findOne({ organizationId, clientRequestId: idempotencyKey });
        if (!entry) return null;
        const customer = await Customer.findById(entry.customerId).lean();
        return { entry, currentBalance: round2(customer?.currentBalance ?? entry.balanceAfter), replayed: true };
    };

    if (idempotencyKey) {
        const existing = await replay();
        if (existing) return existing;
    }
    if (input.moneyAccountId) assertFeature(input.disabledFeatures, "moneyAccounts", "moneyAccountId");

    try {
        const result = await runInTransaction((session) => recordPaymentInSession(input, session));
        return { ...result, replayed: false };
    } catch (err) {
        // Whatever the failure, a request with a key may have lost a race to an
        // identical one (the loser can fail the balance check before reaching
        // the duplicate key), so answer with the original when it exists.
        if (idempotencyKey) {
            const existing = await replay();
            if (existing) return existing;
        }
        throw err;
    }
}

async function recordPaymentInSession(input, session) {
    const {
        organizationId, userId, branchId, customerId, amount, referenceSaleId, note, idempotencyKey,
        moneyAccountId = null,
    } = input;
    const paymentAmount = round2(amount);

    const branch = await Branch.findOne({ _id: branchId, organizationId }).session(session).lean();
    if (!branch) throw new AppError(400, "Branch not found");

    // Absent = the branch's drawer; online, so an invalid account is a 400.
    const money = await resolveMoneyAccount({ organizationId, branchId, accountId: moneyAccountId, session });

    const customer = await Customer.findOne({ _id: customerId, organizationId }).session(session).lean();
    if (!customer) throw new AppError(404, "Customer not found");

    if (referenceSaleId) {
        const sale = await Sale.findOne({ _id: referenceSaleId, customerId, organizationId })
            .session(session).lean();
        if (!sale) throw new AppError(400, "Invalid sale reference");
    }

    // Only succeeds if the balance still covers the payment at this moment.
    // (0.001 tolerance absorbs float noise in older, unrounded balances.)
    const newBalance = await incrementBalance(
        customerId, organizationId, -paymentAmount, session,
        { currentBalance: { $gte: paymentAmount - 0.001 } }
    );
    if (newBalance === null) {
        const fresh = await Customer.findById(customerId).session(session).lean();
        throw new AppError(
            400,
            `Payment exceeds outstanding balance (balance: ${round2(fresh?.currentBalance).toFixed(2)})`,
            { code: "BUSINESS_RULE", field: "amount" }
        );
    }

    const closed = await closedToday({ organizationId, branchId, session });

    const [entry] = await LedgerEntry.create([{
        organizationId,
        branchId,
        customerId,
        type: "payment",
        amount: paymentAmount,
        balanceAfter: newBalance,
        referenceSaleId: referenceSaleId || null,
        note: note || null,
        createdBy: userId,
        ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    }], { session });

    if (closed) {
        // cashEffect is the effect on the drawer: 0 when paid into another account.
        await logNowChange(closed, {
            organizationId, branchId, kind: "customer_payment", refId: entry._id,
            amount: paymentAmount, cashEffect: money.moneyAccountId ? 0 : paymentAmount, userId,
        }, session);
    }

    // General ledger #4: Dr money, Cr customer dues. Same transaction.
    await post(session, organizationId, () => customerPaymentDraft({ entry, customer, money }));

    return { entry, currentBalance: newBalance };
}
