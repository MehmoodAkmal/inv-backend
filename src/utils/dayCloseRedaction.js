// QA fix E2 (item 38): Close the day must not show a cashier what the shop paid
// to suppliers or in salaries. For a user without suppliers.view or
// salary.view the two amounts are folded into breakdown.otherPaidOut (and
// detail.otherPaidOutCount) and the separate fields are removed. expectedCash,
// the stored DayClose and the owner / manager responses are not touched.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

/** The late-change kinds that would name a supplier or a salary. */
const HIDDEN_CHANGE_KINDS = new Set(["supplier_payment", "stock_in_payment", "salary"]);

/** True when this request's user may see supplier and salary money. */
export function canSeeSupplierAndSalary(req) {
    const role = req.user?.role;
    if (role === "admin" || role === "superAdmin") return true;
    const p = req.permissions;
    return p?.suppliers?.view === true && p?.salary?.view === true;
}

function foldBreakdown(b) {
    if (!b || typeof b !== "object") return b;
    const { supplierPayments, salaryPayments, notInDrawer, ...rest } = b;
    const out = { ...rest };
    if (has(b, "supplierPayments") || has(b, "salaryPayments")) {
        out.otherPaidOut = round2((supplierPayments ?? 0) + (salaryPayments ?? 0));
    }
    if (notInDrawer && typeof notInDrawer === "object") {
        const { supplierPayments: sp, salary: sa, ...nd } = notInDrawer;
        out.notInDrawer = { ...nd };
        if (has(notInDrawer, "supplierPayments") || has(notInDrawer, "salary")) {
            out.notInDrawer.otherPaidOut = round2((sp ?? 0) + (sa ?? 0));
        }
    }
    return out;
}

function foldDetail(d) {
    if (!d || typeof d !== "object") return d;
    const { supplierPaymentCount, salaryPaymentCount, ...rest } = d;
    const out = { ...rest };
    if (has(d, "supplierPaymentCount") || has(d, "salaryPaymentCount")) {
        out.otherPaidOutCount = (supplierPaymentCount ?? 0) + (salaryPaymentCount ?? 0);
    }
    return out;
}

function foldLateChanges(lc) {
    if (!lc || !Array.isArray(lc.items)) return lc;
    return {
        ...lc,
        items: lc.items.map((it) => (HIDDEN_CHANGE_KINDS.has(it.kind)
            ? { ...it, kind: "other_paid_out", before: null, after: null }
            : it)),
    };
}

/** One expected-cash result, close record, attempt or month row, redacted (a copy). */
export function redactDayData(data) {
    if (!data || typeof data !== "object") return data;
    const out = { ...data };
    if (has(data, "breakdown")) out.breakdown = foldBreakdown(data.breakdown);
    if (has(data, "detail")) out.detail = foldDetail(data.detail);
    if (Array.isArray(data.attempts)) out.attempts = data.attempts.map(redactDayData);
    if (has(data, "lateChanges")) out.lateChanges = foldLateChanges(data.lateChanges);
    return out;
}

/**
 * redactMoneyOut(data, req): works on an expected-cash result, a close record,
 * the month view ({closes}), the pending list ({closes}) and an approve /
 * reject result. Returns the same data untouched for users who may see it.
 */
export function redactMoneyOut(data, req) {
    if (canSeeSupplierAndSalary(req)) return data;
    if (!data || typeof data !== "object") return data;
    const out = redactDayData(data);
    if (Array.isArray(data.closes)) out.closes = data.closes.map(redactDayData);
    return out;
}
