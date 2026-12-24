import mongoose from "mongoose";
import Branch from "../Schemas/branch.js";
import Customer from "../Schemas/customer.js";
import LedgerEntry from "../Schemas/ledgerEntry.js";
import { AppError, round2 } from "../utils/transaction.js";
import { assertSameDetails, byKey, fingerprint, idKey, OWNER_VIEWER, saveOnce, textKey } from "../utils/requestKey.js";
import { incrementBalance } from "./saleService.js";
import { AT_SALE_NOTE } from "./dayCloseService.js";
import { closedToday, lockBranchCash, logNowChange } from "./dayLockService.js";
import { moneyBranchOf } from "./moneyAccountService.js";
import { post } from "./ledger/postingService.js";
import { customerPaymentDraft } from "./ledger/rules.js";

/**
 * Undo a wrong customer payment (plans/phase-12-contract.md), owner only.
 *
 * One transaction: the payment is marked as undone (once), the customer owes
 * the amount again, a "payment_reversal" row dated now is added, and the books
 * get the swapped entry. The money leaves the same drawer or account it went
 * into, TODAY: the day and month of the payment keep their figures.
 *
 * The part paid at the sale itself is refused: it is inside the sale (its
 * paid amount, its entry in the books), so a sale return settles it. A later
 * payment that only names a sale (referenceSaleId) never changed that sale,
 * so it is undone like any other.
 */

const notFound = () => new AppError(404, "Payment not found");
const alreadyReversed = () => new AppError(409, "This payment was already undone", { code: "ALREADY_REVERSED" });

/** The payment row a credit sale writes for the part paid up front (older rows have no atSale). */
const isPaidAtSale = (e) => e.atSale === true
    || Boolean(e.referenceSaleId && e.note === AT_SALE_NOTE && !e.clientRequestId);

async function balanceOf(customerId, organizationId, session) {
    const customer = await Customer.findOne({ _id: customerId, organizationId }).select("currentBalance").session(session).lean();
    return round2(customer?.currentBalance ?? 0);
}

/** Returns { reversal, payment, currentBalance, replayed }. */
export async function reversePayment(input) {
    const { organizationId, entryId, idempotencyKey } = input;
    if (!mongoose.isValidObjectId(entryId)) throw notFound();
    const hash = fingerprint({ undoPayment: idKey(entryId), reason: textKey(input.reason) });

    return saveOnce({
        key: idempotencyKey,
        indexed: true, // the key index of customer entries, shared with POST /payments
        find: async (session) => {
            const saved = await LedgerEntry.findOne({ organizationId, clientRequestId: byKey(idempotencyKey) })
                .select("+clientRequestHash").session(session).lean();
            if (!saved) return null;
            const { clientRequestHash, ...reversal } = saved;
            // An old payment without a fingerprint must not pass as this undo.
            const savedHash = reversal.type === "payment_reversal" ? clientRequestHash : "another record";
            assertSameDetails({ hash, viewer: OWNER_VIEWER, label: "payment", saved: { ...reversal, hash: savedHash } });
            return {
                reversal,
                payment: await LedgerEntry.findOne({ _id: reversal.reversesEntryId, organizationId }).session(session).lean(),
                currentBalance: await balanceOf(reversal.customerId, organizationId, session),
                replayed: true,
            };
        },
        run: (session) => reverseInSession({ ...input, requestHash: hash }, session),
    });
}

async function reverseInSession({ organizationId, userId, entryId, reason, idempotencyKey, requestHash }, session) {
    const payment = await LedgerEntry.findOne({ _id: entryId, organizationId }).session(session).lean();
    if (!payment) throw notFound();
    if (payment.type !== "payment") {
        throw new AppError(400, "Only a customer payment can be undone here", { code: "NOT_A_PAYMENT" });
    }
    if (isPaidAtSale(payment)) {
        throw new AppError(400, "This money was paid as part of a sale. Use a sale return instead.", { code: "PAID_AT_SALE" });
    }
    if (payment.reversedAt) throw alreadyReversed();

    const { branchId, customerId, amount, moneyAccountId = null } = payment;
    const branch = await Branch.findOne({ _id: branchId, organizationId }).select("isActive").session(session).lean();
    // Nobody can close the day of a closed branch, so cash taken out there would never be counted.
    if (!moneyAccountId && branch?.isActive === false) {
        throw new AppError(400, "This cash was taken in a branch that is closed now. Open the branch again first.", { code: "BRANCH_CLOSED" });
    }

    await lockBranchCash({ organizationId, branchId, session });
    const now = new Date(); // one moment for the row, the mark and "today"
    const reversalId = new mongoose.Types.ObjectId();

    const marked = await LedgerEntry.updateOne(
        { _id: payment._id, organizationId, type: "payment", reversedAt: { $exists: false } },
        { $set: { reversedAt: now, reversedBy: userId, reversalReason: reason, reversalEntryId: reversalId } },
        { markReversed: true, timestamps: false, session },
    );
    if (marked.matchedCount !== 1) throw alreadyReversed();

    const currentBalance = await incrementBalance(customerId, organizationId, amount, session);
    if (currentBalance === null) throw new AppError(404, "Customer not found");

    const closed = await closedToday({ organizationId, branchId, session, now });
    await LedgerEntry.create([{
        _id: reversalId,
        organizationId, branchId, customerId,
        type: "payment_reversal",
        amount,
        balanceAfter: currentBalance,
        reversesEntryId: payment._id,
        referenceSaleId: payment.referenceSaleId ?? null,
        note: reason,
        createdBy: userId,
        createdAt: now,
        ...(moneyAccountId ? { moneyAccountId } : {}),
        ...(idempotencyKey ? { clientRequestId: idempotencyKey, clientRequestHash: requestHash } : {}),
        ...(closed ? { afterDayClose: true } : {}),
    }], { session });

    if (closed) {
        await logNowChange(closed, {
            organizationId, branchId, kind: "payment_reversal", refId: reversalId,
            amount, cashEffect: moneyAccountId ? 0 : -amount, userId,
        }, session);
    }

    const reversal = await LedgerEntry.findOne({ _id: reversalId }).session(session).lean();
    await post(session, organizationId, async () => customerPaymentDraft({
        entry: reversal,
        customer: await Customer.findOne({ _id: customerId, organizationId }).select("branchId").session(session).lean(),
        // The same account, even if it is turned off now.
        money: {
            moneyAccountId,
            branchId: await moneyBranchOf({ organizationId, branchId, accountId: moneyAccountId, session }),
        },
    }));

    return {
        reversal,
        payment: await LedgerEntry.findOne({ _id: payment._id }).session(session).lean(),
        currentBalance,
    };
}
