import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import Sale from "../Schemas/sale.js";
import Branch from "../Schemas/branch.js";
import { AppError, round2 } from "../utils/transaction.js";
import { incrementBalance } from "./saleService.js";
import { closedToday, logNowChange } from "./dayLockService.js";
import { resolveMoneyAccount } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { customerPaymentDraft } from "./ledger/rules.js";
import { branchMayUseCustomer, notShared } from "./customerSharingService.js";
import { assertFeature } from "../utils/features.js";
import { assertSameDetails, byKey, fingerprint, idKey, saveOnce, textKey } from "../utils/requestKey.js";

/**
 * Record a payment received from a customer. The balance check and the
 * decrement are one atomic operation, so two payments arriving together can
 * never take a balance below zero.
 *
 * branchId is the branch that got the money. The customer may belong to another
 * one, unless the shop switched sharing off (403 CUSTOMERS_NOT_SHARED).
 *
 * Made after today's close of the branch (pending or approved): still
 * saved, the entry gets afterDayClose: true and a DayCloseChange row
 * (cashEffect +amount). A replay returns before any of that, so it is never
 * flagged or logged twice. The same key with other details is a 409 (utils/requestKey.js).
 *
 * Returns { entry, currentBalance, customerBalanceAt, replayed }. The balance is
 * the one at customerBalanceAt: on a replay it is read again, not the old one.
 */
export async function recordPayment(input) {
    const { organizationId, idempotencyKey, viewer } = input;
    const hash = fingerprint({
        customerId: idKey(input.customerId), branchId: idKey(input.branchId), amount: round2(input.amount),
        referenceSaleId: idKey(input.referenceSaleId), note: textKey(input.note), moneyAccountId: idKey(input.moneyAccountId),
    });

    const find = async (session) => {
        const entry = await LedgerEntry.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
            .select("+clientRequestHash").session(session);
        if (!entry) return null;
        const { _id, amount, createdAt, createdBy, branchId, clientRequestHash } = entry;
        assertSameDetails({
            hash, viewer, label: "payment", saved: { _id, amount, createdAt, createdBy, branchId, hash: clientRequestHash },
        });
        const customerBalanceAt = new Date();
        const customer = await Customer.findById(entry.customerId).session(session).lean();
        return {
            entry, currentBalance: round2(customer?.currentBalance ?? entry.balanceAfter), customerBalanceAt, replayed: true,
        };
    };

    return saveOnce({
        key: idempotencyKey,
        indexed: true,
        find,
        before: () => {
            if (input.moneyAccountId) assertFeature(input.disabledFeatures, "moneyAccounts", "moneyAccountId");
        },
        run: (session) => recordPaymentInSession({ ...input, requestHash: hash }, session),
    });
}

async function recordPaymentInSession(input, session) {
    const {
        organizationId, userId, branchId, customerId, amount, referenceSaleId, note, idempotencyKey,
        moneyAccountId = null, requestHash, viewer,
    } = input;
    const paymentAmount = round2(amount);

    const branch = await Branch.findOne({ _id: branchId, organizationId }).session(session).lean();
    if (!branch) throw new AppError(400, "Branch not found");

    // Absent = the branch's drawer; online, so an invalid account is a 400.
    const money = await resolveMoneyAccount({ organizationId, branchId, accountId: moneyAccountId, session });

    const customer = await Customer.findOne({ _id: customerId, organizationId }).session(session).lean();
    if (!customer) throw new AppError(404, "Customer not found");
    if (!(await branchMayUseCustomer({ organizationId, customer, branchId, session }))) throw notShared();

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
        // Staff see another branch's balance only through /customers/:id/collect, which is logged.
        const hidden = !viewer?.anyBranch && String(customer.branchId) !== String(branchId);
        throw new AppError(
            400,
            hidden
                ? "This payment is more than the customer owes. Check the balance and try again."
                : `Payment exceeds outstanding balance (balance: ${round2(fresh?.currentBalance).toFixed(2)})`,
            { code: "BUSINESS_RULE", field: "amount" }
        );
    }

    const customerBalanceAt = new Date();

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
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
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

    return { entry, currentBalance: newBalance, customerBalanceAt };
}
