import Employee from "../Schemas/employee.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import { recordSalaryPaymentSchema, getSalaryPaymentsSchema, reverseSalaryPaymentSchema } from "../validation/salary.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";
import { assertFeature } from "../utils/features.js";
import { AppError, getIdempotencyKey, round2, runInTransaction, sendError } from "../utils/transaction.js";
import { assertSameDetails, fingerprint, idKey, maySee, saveOnce, textKey, viewerOf } from "../utils/requestKey.js";
import { closedToday, logNowChange } from "../services/dayLockService.js";
import { resolveMoneyAccount } from "../services/moneyAccountService.js";
import { post } from "../services/ledger/postingService.js";
import { salaryDraft } from "../services/ledger/rules.js";
import { assertNotOverpaid, assertNotOwnSalary, reversePayout, salaryStatus } from "../services/salaryService.js";

const employeeNotFound = () => new AppError(400, "Employee not found or does not belong to your organization",
    { code: "BUSINESS_RULE", field: "employeeId" });

// ── 1. recordSalaryPayment ─────────────────────────────────────────────────
// POST /salary — admin, manager. Idempotency-Key optional: one payout per key.
export const recordSalaryPayment = async (req, res) => {
    try {
        const { error, value } = validateInput(recordSalaryPaymentSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;
        // `status` from an old client is ignored: the server computes it.
        const { employeeId, month, amount, note, moneyAccountId, isBonus } = value;

        // Verify employee belongs to this org
        const employee = await Employee.findOne({ _id: employeeId, organizationId });
        if (!employee) throw employeeNotFound();

        assertNotOwnSalary({
            isOwner: role === "admin", userId, employee,
            message: "You can't record your own salary. Ask the owner to record it.",
        });

        // Manager and cashier can only pay employees from their own branch
        if (role !== "admin") {
            const locked = req.allowedBranchId?.toString();
            if (!locked || employee.branchId?.toString() !== locked) {
                return fail(res, 403, "You can only record salary payments for employees in your branch");
            }
        }

        const branchId = employee.branchId;

        // ── Upsert logic ───────────────────────────────────────────────────
        // One record per employee per month. If a partial payment was recorded
        // earlier this month, add to the existing amount rather than duplicating.
        // All in one transaction with the day lock check and its log row: a
        // failure (e.g. the duplicate-month race below) leaves nothing behind.
        //
        // Paid after today's close of the employee's branch (pending or
        // approved): still saved, the payout entry gets afterDayClose: true
        // and a DayCloseChange row (kind "salary", cashEffect −amount).
        // Idempotency-Key: payouts live inside the month's document, so the key
        // is looked up in every month of the shop, inside the transaction. Two
        // requests for the same month write the same document: the second one
        // is run again by the driver and then finds the first payout.
        const key = getIdempotencyKey(req);
        const viewer = viewerOf(req, "salary", "view");
        const hash = fingerprint({
            employeeId: idKey(employeeId), month, amount: round2(amount), note: textKey(note),
            isBonus: Boolean(isBonus), moneyAccountId: idKey(moneyAccountId),
        });
        const find = async (session) => {
            const doc = await SalaryPayment.findOne({ organizationId, "payments.clientRequestId": key })
                .select("+payments.clientRequestHash").session(session);
            if (!doc) return null;
            const payout = doc.payments.find((p) => p.clientRequestId === key);
            const made = { createdBy: payout.createdBy, branchId: payout.branchId };
            assertSameDetails({
                hash, viewer, label: "salary payment",
                saved: { _id: doc._id, amount: payout.amount, createdAt: payout.paidAt, ...made, hash: payout.clientRequestHash },
            });
            return { salaryPayment: maySee(viewer, made) ? doc : { _id: doc._id }, replayed: true };
        };

        const { salaryPayment, created, replayed } = await saveOnce({
            key,
            find,
            before: () => {
                if (moneyAccountId) assertFeature(req.disabledFeatures, "moneyAccounts", "moneyAccountId");
                // After the replay lookup: a repeat still answers when the
                // employee was switched off in between.
                if (!employee.isActive) throw employeeNotFound();
            },
            run: async (session) => {
                const existing = await SalaryPayment.findOne({ organizationId, employeeId, month }, null, { session });
                // Over the agreed salary needs the Bonus tick; the status is computed here.
                assertNotOverpaid({ monthlySalary: employee.monthlySalary, existingTotal: existing?.amount ?? 0, amount, isBonus });
                const status = salaryStatus(employee.monthlySalary, round2((existing?.amount ?? 0) + amount));

                const now = new Date();
                // Absent = the employee's branch drawer; an invalid account is a 400.
                const money = await resolveMoneyAccount({
                    organizationId, branchId, accountId: moneyAccountId || null, session,
                });
                const closed = await closedToday({ organizationId, branchId, session, now });
                // One payout entry per request: when, from which branch, by whom.
                // The day close subtracts these from that branch's drawer on that day.
                const entry = {
                    amount, paidAt: now, branchId, createdBy: userId, note: note || null,
                    ...(isBonus ? { kind: "bonus" } : {}),
                    ...(money.moneyAccountId ? { moneyAccountId: money.moneyAccountId } : {}),
                    ...(key ? { clientRequestId: key, clientRequestHash: hash } : {}),
                    ...(closed ? { afterDayClose: true } : {}),
                };

                let doc;
                if (existing) {
                    // Follow-up payment — accumulate the amount and update status/note.
                    // Legacy record (made before payments[] existed): first turn its
                    // total into one legacy entry, so payments[] still adds up to
                    // amount. Only the first writer matches $exists:false; on a record
                    // that already has payments[] this matches nothing.
                    await SalaryPayment.updateOne(
                        { _id: existing._id, payments: { $exists: false } },
                        { $set: { payments: [{ amount: existing.amount, paidAt: existing.paidOn, legacy: true }] } },
                        { session }
                    );

                    // One atomic update: concurrent follow-ups can't lose each other's amount.
                    const set = { status, paidOn: now };
                    if (note) set.note = note; // same as before: note || existing note
                    doc = await SalaryPayment.findOneAndUpdate(
                        { _id: existing._id },
                        { $inc: { amount }, $push: { payments: entry }, $set: set },
                        { returnDocument: "after", session }
                    );
                    if (!doc) throw new Error("Salary record disappeared during update");

                    // Keep amount rounded to 2 decimals like before (float sums such as
                    // 0.1 + 0.2). Compare-and-set: skipped if another payment got in first.
                    const rounded = Math.round(doc.amount * 100) / 100;
                    if (rounded !== doc.amount) {
                        const fixed = await SalaryPayment.findOneAndUpdate(
                            { _id: existing._id, amount: doc.amount },
                            { $set: { amount: rounded } },
                            { returnDocument: "after", session }
                        );
                        if (fixed) doc = fixed;
                    }
                } else {
                    // First payment for this employee this month — create a new record
                    [doc] = await SalaryPayment.create([{
                        organizationId,
                        branchId,
                        employeeId,
                        month,
                        amount,
                        paidOn:    now,
                        status,
                        note:      note || null,
                        createdBy: userId,
                        payments:  [entry],
                    }], { session });
                }

                if (closed) {
                    await logNowChange(closed, {
                        organizationId, branchId, kind: "salary", refId: doc._id,
                        amount, cashEffect: money.moneyAccountId ? 0 : round2(-amount), userId,
                    }, session);
                }
                // General ledger #15: this payout is the last entry of payments[]
                // (append-only, so its index is a stable key). Legacy entries never post.
                await post(session, organizationId, () => salaryDraft({ doc, index: doc.payments.length - 1, money }));
                return { salaryPayment: doc, created: !existing };
            },
        });

        return res.status(created ? 201 : 200).json({
            success: true,
            message: replayed ? "Salary payment already recorded"
                : created ? "Salary payment recorded successfully" : "Salary payment updated successfully",
            data:    salaryPayment,
            ...(replayed ? { replayed: true } : {}),
        });
    } catch (err) {
        // Handle duplicate key race condition (two concurrent inserts for same employee+month)
        if (err.code === 11000) {
            const msg = "A salary payment for this employee and month already exists";
            return fail(res, 409, msg, { code: "DUPLICATE", errors: { month: msg } });
        }
        if (err instanceof AppError) return sendError(res, err, "recordSalaryPayment");
        console.error("recordSalaryPayment error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 1b. reverseSalaryPayment ───────────────────────────────────────────────
// POST /salary/:id/reverse { paymentIndex, reason } — same permission and branch
// scope as recording. Idempotent by nature: the second attempt is refused (409).
export const reverseSalaryPayment = async (req, res) => {
    try {
        const { error, value } = validateInput(reverseSalaryPaymentSchema, req.body);
        if (error) return failValidation(res, error);
        const { organizationId, role, id: userId } = req.user;
        if (!/^[a-f0-9]{24}$/i.test(String(req.params.id))) return fail(res, 404, "Salary record not found");

        let branchLock = null;
        if (role !== "admin") {
            branchLock = req.allowedBranchId?.toString();
            if (!branchLock) return fail(res, 403, "You can only correct salary payments of your branch");
        }

        const result = await runInTransaction((session) => reversePayout({
            organizationId, salaryId: req.params.id, paymentIndex: value.paymentIndex,
            reason: value.reason, userId, branchLock, session,
        }));
        return res.status(200).json({
            success: true,
            message: "Salary payment reversed",
            data: result.doc,
            reversal: { index: result.reversalIndex, amount: result.amount, afterDayClose: result.afterDayClose },
        });
    } catch (err) {
        if (err instanceof AppError) return sendError(res, err, "reverseSalaryPayment");
        console.error("reverseSalaryPayment error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};

// ── 2. getSalaryPayments ───────────────────────────────────────────────────
// GET /salary — admin, manager
export const getSalaryPayments = async (req, res) => {
    try {
        const { organizationId, role } = req.user;

        const { error, value } = getSalaryPaymentsSchema.validate(req.query);
        if (error) return fail(res, 400, error.message);

        const { month, employeeId, page, limit } = value;
        const skip = (page - 1) * limit;

        const filter = { organizationId };

        // Branch scoping — manager and cashier are always locked to their own
        // branch (a branchId in the query is ignored for them)
        if (role !== "admin") {
            const locked = req.allowedBranchId;
            if (!locked) return fail(res, 400, "No branch assigned to your account");
            filter.branchId = locked;
        } else if (value.branchId) {
            // Admin can optionally filter by a specific branch
            filter.branchId = value.branchId;
        }

        if (month)      filter.month      = month;
        if (employeeId) filter.employeeId = employeeId;

        const [payments, total] = await Promise.all([
            SalaryPayment.find(filter)
                .populate("employeeId", "name designation monthlySalary branchId")
                .populate("branchId", "name")
                .populate("createdBy",  "firstName lastName")
                .sort({ month: -1, createdAt: -1, _id: -1 }) // _id: no row twice or missing when loading page by page
                .skip(skip)
                .limit(limit)
                .lean(),
            SalaryPayment.countDocuments(filter),
        ]);

        return res.status(200).json({
            success: true,
            message: "Salary payments fetched successfully",
            data:    payments,
            pagination: {
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        console.error("getSalaryPayments error:", err);
        return fail(res, 500, "An unexpected error occurred");
    }
};
