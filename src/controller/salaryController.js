import Employee from "../Schemas/employee.js";
import SalaryPayment from "../Schemas/salaryPayment.js";
import { recordSalaryPaymentSchema, getSalaryPaymentsSchema } from "../validation/salary.js";
import { fail, failValidation } from "../utils/controllerHelpers.js";
import { validateInput } from "../utils/validation.js";


// ── 1. recordSalaryPayment ─────────────────────────────────────────────────
// POST /salary — admin, manager
export const recordSalaryPayment = async (req, res) => {
    try {
        const { error, value } = validateInput(recordSalaryPaymentSchema, req.body);
        if (error) return failValidation(res, error);

        const { organizationId, role, id: userId } = req.user;
        const { employeeId, month, amount, status, note } = value;

        // Verify employee belongs to this org
        const employee = await Employee.findOne({ _id: employeeId, organizationId, isActive: true });
        if (!employee) {
            const msg = "Employee not found or does not belong to your organization";
            return fail(res, 400, msg, { code: "BUSINESS_RULE", errors: { employeeId: msg } });
        }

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
        const existing = await SalaryPayment.findOne({ organizationId, employeeId, month });

        let salaryPayment;
        const now = new Date();
        // One payout entry per request: when, from which branch, by whom.
        // The day close subtracts these from that branch's drawer on that day.
        const entry = { amount, paidAt: now, branchId, createdBy: userId, note: note || null };

        if (existing) {
            // Follow-up payment — accumulate the amount and update status/note.
            // Legacy record (made before payments[] existed): first turn its
            // total into one legacy entry, so payments[] still adds up to
            // amount. Only the first writer matches $exists:false; on a record
            // that already has payments[] this matches nothing.
            await SalaryPayment.updateOne(
                { _id: existing._id, payments: { $exists: false } },
                { $set: { payments: [{ amount: existing.amount, paidAt: existing.paidOn, legacy: true }] } }
            );

            // One atomic update: concurrent follow-ups can't lose each other's amount.
            const set = { status, paidOn: now };
            if (note) set.note = note; // same as before: note || existing note
            salaryPayment = await SalaryPayment.findOneAndUpdate(
                { _id: existing._id },
                { $inc: { amount }, $push: { payments: entry }, $set: set },
                { returnDocument: "after" }
            );
            if (!salaryPayment) throw new Error("Salary record disappeared during update");

            // Keep amount rounded to 2 decimals like before (float sums such as
            // 0.1 + 0.2). Compare-and-set: skipped if another payment got in first.
            const rounded = Math.round(salaryPayment.amount * 100) / 100;
            if (rounded !== salaryPayment.amount) {
                const fixed = await SalaryPayment.findOneAndUpdate(
                    { _id: existing._id, amount: salaryPayment.amount },
                    { $set: { amount: rounded } },
                    { returnDocument: "after" }
                );
                if (fixed) salaryPayment = fixed;
            }

            return res.status(200).json({
                success: true,
                message: "Salary payment updated successfully",
                data:    salaryPayment,
            });
        } else {
            // First payment for this employee this month — create a new record
            salaryPayment = await SalaryPayment.create({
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
            });

            return res.status(201).json({
                success: true,
                message: "Salary payment recorded successfully",
                data:    salaryPayment,
            });
        }
    } catch (err) {
        // Handle duplicate key race condition (two concurrent inserts for same employee+month)
        if (err.code === 11000) {
            const msg = "A salary payment for this employee and month already exists";
            return fail(res, 409, msg, { code: "DUPLICATE", errors: { month: msg } });
        }
        console.error("recordSalaryPayment error:", err);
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
                .sort({ month: -1, createdAt: -1 })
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
