// General ledger step 2a: the pure posting rules (#4, #7, #8, #9, #14, #15)
// and the "ho_account" balancing, checked against the worked examples of
// plans/general-ledger-phase2.md section 6. No database needed.
process.env.LEDGER_STRICT = "1";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
    customerPaymentDraft, supplierPaymentDraft, supplierOpeningDraft, customerOpeningDraft,
    expenseDraft, salaryDraft, expenseAccountKey,
} from "../src/services/ledger/rules.js";
import { withHoAccountLines } from "../src/services/ledger/postingService.js";
import { EXPENSE_CATEGORIES } from "../src/Schemas/expense.js";
import { toPaisa } from "../src/Schemas/journalEntry.js";

const oid = () => new mongoose.Types.ObjectId();
const B1 = oid();
const B2 = oid();
const AT = new Date("2026-12-03T09:00:00Z");

const keyOf = (b) => (b ? String(b) : "head");
const ref = (a) => (typeof a === "string" ? a : a.moneyAccountId ? `acct:${a.moneyAccountId}` : `drawer:${a.drawerOf}`);

/** Draft -> balanced lines (ho_account added) and the totals per partition, in paisa. */
function settle(draft) {
    const lines = withHoAccountLines(draft.lines);
    const parts = new Map();
    let total = 0;
    for (const l of lines) {
        const net = toPaisa(l.debit) - toPaisa(l.credit);
        parts.set(keyOf(l.branchId), (parts.get(keyOf(l.branchId)) ?? 0) + net);
        total += net;
    }
    return { lines, parts, total };
}
const assertBalanced = (draft) => {
    const { parts, total } = settle(draft);
    assert.equal(total, 0, "total balances");
    for (const [k, net] of parts) assert.equal(net, 0, `partition ${k} balances`);
};
const find = (lines, account, branchId) => lines.find((l) => ref(l.account) === account && keyOf(l.branchId) === keyOf(branchId));
const ho = (lines, branchId) => lines.find((l) => l.account === "ho_account" && keyOf(l.branchId) === keyOf(branchId));

const drawer1 = { moneyAccountId: null, branchId: B1 };
const hbl = { moneyAccountId: oid(), branchId: null };

describe("#4 customer payment", () => {
    const entry = { _id: oid(), amount: 500, createdAt: AT, createdBy: oid() };

    test("same branch: Dr drawer, Cr AR, no ho_account line needed", () => {
        const d = customerPaymentDraft({ entry, customer: { branchId: B1 }, money: drawer1 });
        assert.equal(d.postingKey, `cpay:${entry._id}`);
        assert.equal(d.sourceType, "customer_payment");
        assert.equal(d.date, AT);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, `drawer:${B1}`, B1).debit, 500);
        assert.equal(find(lines, "ar", B1).credit, 500);
    });

    test("customer of the other branch: ho_account lines in both partitions net to zero", () => {
        const d = customerPaymentDraft({ entry, customer: { branchId: B2 }, money: drawer1 });
        const { lines } = settle(d);
        assertBalanced(d);
        assert.equal(ho(lines, B1).credit, 500); // B1: Dr 500 drawer -> HOacct Cr
        assert.equal(ho(lines, B2).debit, 500);  // B2: Cr 500 AR -> HOacct Dr
    });

    test("paid into a Head office bank: money line sits in the HO partition", () => {
        const d = customerPaymentDraft({ entry, customer: { branchId: B1 }, money: hbl });
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).debit, 500);
        assert.equal(ho(lines, null).credit, 500);
        assert.equal(ho(lines, B1).debit, 500);
    });

    test("a payment made at sale time (atSale) and a zero amount post nothing", () => {
        assert.equal(customerPaymentDraft({ entry: { ...entry, atSale: true }, customer: { branchId: B1 }, money: drawer1 }), null);
        assert.equal(customerPaymentDraft({ entry: { ...entry, amount: 0 }, customer: { branchId: B1 }, money: drawer1 }), null);
    });
});

describe("#7 supplier payment", () => {
    const entry = { _id: oid(), amount: 1500, createdAt: AT, createdBy: oid() };

    test("from HBL (Head office): Dr AP, Cr HBL, balanced without ho_account", () => {
        const d = supplierPaymentDraft({ entry, money: hbl });
        assert.equal(d.postingKey, `spay:${entry._id}`);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, "ap", null).debit, 1500);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).credit, 1500);
    });

    test("from a branch drawer: AP stays at Head office, so each partition gets an ho_account line", () => {
        const d = supplierPaymentDraft({ entry, money: drawer1 });
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(ho(lines, null).credit, 1500);
        assert.equal(ho(lines, B1).debit, 1500);
    });
});

describe("#8 / #9 opening balances", () => {
    test("supplier: Dr opening balance equity, Cr AP, both Head office; nothing when 0 or an advance", () => {
        const supplier = { _id: oid(), openingBalance: 4000, createdAt: AT };
        const d = supplierOpeningDraft({ supplier, userId: oid() });
        assert.equal(d.postingKey, `sopen:${supplier._id}`);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, "opening_balance_equity", null).debit, 4000);
        assert.equal(find(lines, "ap", null).credit, 4000);
        assert.equal(supplierOpeningDraft({ supplier: { ...supplier, openingBalance: 0 } }), null);
        assert.equal(supplierOpeningDraft({ supplier: { ...supplier, openingBalance: -50 } }), null);
    });

    test("customer: Dr AR (customer branch), Cr opening balance equity (HO) with ho_account lines", () => {
        const customer = { _id: oid(), branchId: B2, openingBalance: 2500.5, createdAt: AT };
        const d = customerOpeningDraft({ customer, userId: oid() });
        assert.equal(d.postingKey, `copen:${customer._id}`);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "ar", B2).debit, 2500.5);
        assert.equal(find(lines, "opening_balance_equity", null).credit, 2500.5);
        assert.equal(ho(lines, B2).credit, 2500.5);
        assert.equal(ho(lines, null).debit, 2500.5);
        assert.equal(customerOpeningDraft({ customer: { ...customer, openingBalance: 0 } }), null);
    });
});

describe("#14 expense (plan 6f)", () => {
    const expense = {
        _id: oid(), branchId: B1, category: "rent", amount: 10000, date: AT, createdAt: AT, createdBy: oid(),
    };

    test("from Drawer1: B1 Dr Rent, B1 Cr Drawer1, no ho_account line; key exp:<id>:<n>", () => {
        const d = expenseDraft({ expense, money: drawer1, version: 1 });
        assert.equal(d.postingKey, `exp:${expense._id}:1`);
        assert.equal(d.date, AT);
        assert.equal(d.sourceCreatedAt, AT);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, "expense:rent", B1).debit, 10000);
        assert.equal(find(lines, `drawer:${B1}`, B1).credit, 10000);
    });

    test("edited to 12,000 from HBL: B1 Dr Rent, HO Cr HBL, B1 ho_account Cr, HO ho_account Dr", () => {
        const d = expenseDraft({ expense: { ...expense, amount: 12000 }, money: hbl, version: 2 });
        assert.equal(d.postingKey, `exp:${expense._id}:2`);
        const { lines } = settle(d);
        assert.equal(find(lines, "expense:rent", B1).debit, 12000);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).credit, 12000);
        assert.equal(ho(lines, B1).credit, 12000);
        assert.equal(ho(lines, null).debit, 12000);
        assertBalanced(d);
    });

    test("every category maps to its own expense account, an unknown one to misc", () => {
        for (const category of EXPENSE_CATEGORIES) {
            const d = expenseDraft({ expense: { ...expense, category }, money: drawer1 });
            assert.equal(d.lines[0].account, `expense:${category}`);
            assertBalanced(d);
        }
        assert.equal(expenseAccountKey("something-new"), "expense:misc");
    });
});

describe("#15 salary", () => {
    const doc = (payments) => ({ _id: oid(), branchId: B1, month: "2026-12", payments });
    const entry = (extra = {}) => ({ amount: 700, paidAt: AT, branchId: B1, createdBy: oid(), ...extra });

    test("keyed by the index in payments[]; Dr Salaries at the employee's branch, Cr money", () => {
        const d0 = doc([entry(), entry({ amount: 300 })]);
        const first = salaryDraft({ doc: d0, index: 0, money: drawer1 });
        const second = salaryDraft({ doc: d0, index: 1, money: hbl });
        assert.equal(first.postingKey, `sal:${d0._id}:0`);
        assert.equal(second.postingKey, `sal:${d0._id}:1`);
        assert.equal(second.sourceId, d0._id);
        assert.equal(second.date, AT);
        const { lines } = settle(second);
        assert.equal(find(lines, "expense:salary", B1).debit, 300);
        assertBalanced(first);
        assertBalanced(second);
    });

    test("legacy entries and missing indexes are never posted", () => {
        const d0 = doc([entry({ legacy: true }), entry()]);
        assert.equal(salaryDraft({ doc: d0, index: 0, money: drawer1 }), null);
        assert.notEqual(salaryDraft({ doc: d0, index: 1, money: drawer1 }), null);
        assert.equal(salaryDraft({ doc: d0, index: 5, money: drawer1 }), null);
        assert.equal(salaryDraft({ doc: { _id: oid(), branchId: B1 }, index: 0, money: drawer1 }), null);
    });
});

describe("ho_account lines: the plan's numeric examples", () => {
    const L = (account, branchId, debit, credit) => ({ account, branchId, debit, credit });

    test("6b credit sale: B1 ho_account Dr 550, B2 ho_account Cr 550, total 1,950", () => {
        const lines = withHoAccountLines([
            L("jazz", B1, 400, 0), L("ar", B2, 550, 0), L("discounts_given", B1, 50, 0), L("sales", B1, 0, 1000),
            L("cogs", B1, 399.99, 0), L("inventory", B1, 0, 400), L("stock_differences", B1, 0.01, 0),
        ]);
        const h1 = ho(lines, B1); const h2 = ho(lines, B2);
        assert.equal(h1.debit, 550);
        assert.equal(h2.credit, 550);
        const dr = lines.reduce((s, l) => s + toPaisa(l.debit), 0);
        const cr = lines.reduce((s, l) => s + toPaisa(l.credit), 0);
        assert.equal(dr, 195000);
        assert.equal(cr, 195000);
    });

    test("6d stock in paid partly from HBL: HO partition ho_account Dr 4,000, B1 Cr 4,000", () => {
        const lines = withHoAccountLines([
            L("inventory", B1, 4000, 0), L("ap", null, 0, 4000), L("ap", null, 1500, 0), L("hbl", null, 0, 1500),
        ]);
        assert.equal(ho(lines, null).debit, 4000);
        assert.equal(ho(lines, B1).credit, 4000);
        assert.equal(lines.reduce((s, l) => s + toPaisa(l.debit), 0), 950000);
    });

    test("6c transfer receive with a shortfall", () => {
        const lines = withHoAccountLines([
            L("stock_in_transit", B1, 0, 500), L("stock_differences", B1, 50, 0), L("inventory", B2, 450, 0),
        ]);
        assert.equal(ho(lines, B1).debit, 450);
        assert.equal(ho(lines, B2).credit, 450);
    });

    test("6e day close handover", () => {
        const lines = withHoAccountLines([
            L("cash_short_over", B1, 250, 0), L("drawer1", B1, 0, 250),
            L("cash_with_owner", null, 13150, 0), L("drawer1", B1, 0, 13150),
        ]);
        assert.equal(ho(lines, B1).debit, 13150);
        assert.equal(ho(lines, null).credit, 13150);
    });

    test("a balanced single-partition entry gets no ho_account line; zero lines are dropped", () => {
        const lines = withHoAccountLines([L("a", B1, 700, 0), L("b", B1, 0, 700), L("c", B2, 0, 0)]);
        assert.equal(lines.length, 2);
    });

    test("a line with both sides, a negative amount or no account is a rule error", () => {
        assert.throws(() => withHoAccountLines([L("a", B1, 5, 5)]), /LedgerRuleError|debit or a credit/);
        assert.throws(() => withHoAccountLines([L("a", B1, -5, 0)]), /bad amount/);
        assert.throws(() => withHoAccountLines([{ branchId: B1, debit: 5, credit: 0 }]), /no account/);
    });

    test("property: for random balanced drafts every partition and the total balance, and ho_account nets to 0", () => {
        const branches = [null, B1, B2, oid()];
        let seed = 12345;
        const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
        for (let run = 0; run < 300; run++) {
            const n = 2 + Math.floor(rnd() * 8);
            const raw = [];
            let drPaisa = 0;
            for (let i = 0; i < n; i++) {
                const p = 1 + Math.floor(rnd() * 500000);
                drPaisa += p;
                raw.push({ account: `a${i}`, branchId: branches[Math.floor(rnd() * 4)], debit: p / 100, credit: 0 });
            }
            // Split the same total over random credit lines.
            let left = drPaisa;
            while (left > 0) {
                const p = Math.min(left, 1 + Math.floor(rnd() * 400000));
                left -= p;
                raw.push({ account: `c${left}`, branchId: branches[Math.floor(rnd() * 4)], debit: 0, credit: p / 100 });
            }
            const lines = withHoAccountLines(raw);
            const parts = new Map();
            let total = 0;
            let hoNet = 0;
            for (const l of lines) {
                const net = toPaisa(l.debit) - toPaisa(l.credit);
                assert.notEqual(net, null);
                parts.set(keyOf(l.branchId), (parts.get(keyOf(l.branchId)) ?? 0) + net);
                total += net;
                if (l.account === "ho_account") hoNet += net;
            }
            assert.equal(total, 0);
            for (const net of parts.values()) assert.equal(net, 0);
            assert.equal(hoNet, 0);
        }
    });
});

test("a draft that does not balance as a whole is a rule error (ho_account never hides it)", () => {
    assert.throws(
        () => withHoAccountLines([
            { account: "a", branchId: B1, debit: 5, credit: 0 },
            { account: "b", branchId: B1, debit: 0, credit: 3 },
        ]),
        /do not balance/,
    );
});
