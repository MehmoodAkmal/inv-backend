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
    saleDraft, returnDraft, stockInDraft, adjustmentDraft, transferSendDraft, transferReceiveDraft, transferCancelDraft,
    isFoundBatch, allocationValue,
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

// ── Step 2b: sale, return, stock in, adjustment, transfers ───────────────

const alloc = (quantity, costPrice, batchNumber = "B-1") => ({ batchId: oid(), batchNumber, quantity, costPrice });
/** Net debit in paisa of every line of one account and partition. */
const net = (lines, account, branchId) => lines
    .filter((l) => ref(l.account) === account && keyOf(l.branchId) === keyOf(branchId))
    .reduce((s, l) => s + toPaisa(l.debit) - toPaisa(l.credit), 0);
const saleDoc = (extra) => ({
    _id: oid(), branchId: B1, createdAt: AT, createdBy: oid(), discount: 0, amountPaid: 0, balanceDue: 0, ...extra,
});

describe("#1/#2 sale rule (section 6 a and b)", () => {
    test("a) cash sale at B1 paid to the drawer: 4 lines, balanced inside B1, no ho_account", () => {
        const sale = saleDoc({
            subtotal: 700, amountPaid: 700,
            items: [
                { quantity: 2, costPriceAtSale: 100, batchAllocations: [alloc(2, 100)] },
                { quantity: 1, costPriceAtSale: 250, batchAllocations: [alloc(1, 250)] },
            ],
        });
        const d = saleDraft({ sale, money: drawer1 });
        assert.equal(d.postingKey, `sale:${sale._id}`);
        assert.equal(d.sourceType, "sale");
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(lines.length, 4);
        assert.equal(find(lines, `drawer:${B1}`, B1).debit, 700);
        assert.equal(find(lines, "sales", B1).credit, 700);
        assert.equal(find(lines, "cogs", B1).debit, 450);
        assert.equal(find(lines, "inventory", B1).credit, 450);
    });

    test("a) paid into an HBL (Head office) account: ho_account Dr 700 at B1, Cr 700 at HO", () => {
        const sale = saleDoc({
            subtotal: 700, amountPaid: 700,
            items: [{ quantity: 2, costPriceAtSale: 100, batchAllocations: [alloc(2, 100)] }],
        });
        const d = saleDraft({ sale, money: hbl });
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).debit, 700);
        assert.equal(ho(lines, B1).debit, 700);
        assert.equal(ho(lines, null).credit, 700);
    });

    test("b) credit sale, discount 50, 400 paid to a B1 JazzCash, customer of B2: exact lines incl. the 0.01 stock difference", () => {
        const jazz = { moneyAccountId: oid(), branchId: B1 };
        const sale = saleDoc({
            subtotal: 1000, discount: 50, amountPaid: 400, balanceDue: 550,
            items: [
                // 2 @ 33.33 + 1 @ 33.34 = 100.00; costPriceAtSale 33.33 -> COGS round2(3 x 33.33) = 99.99
                { quantity: 3, costPriceAtSale: 33.33, batchAllocations: [alloc(2, 33.33), alloc(1, 33.34)] },
                { quantity: 4, costPriceAtSale: 75, batchAllocations: [alloc(4, 75)] },
            ],
        });
        const d = saleDraft({ sale, customer: { branchId: B2 }, money: jazz });
        assertBalanced(d);
        const { lines, total } = settle(d);
        assert.equal(find(lines, `acct:${jazz.moneyAccountId}`, B1).debit, 400);
        assert.equal(find(lines, "ar", B2).debit, 550);
        assert.equal(find(lines, "discounts_given", B1).debit, 50);
        assert.equal(find(lines, "sales", B1).credit, 1000);
        assert.equal(find(lines, "cogs", B1).debit, 399.99);
        assert.equal(find(lines, "inventory", B1).credit, 400);
        assert.equal(find(lines, "stock_differences", B1).debit, 0.01);
        assert.equal(ho(lines, B1).debit, 550);
        assert.equal(ho(lines, B2).credit, 550);
        assert.equal(lines.reduce((s, l) => s + toPaisa(l.debit), 0), 195000);
        assert.equal(total, 0);
    });

    test("a sold-short offline unit is in COGS but not in Inventory: the difference is a Stock differences credit", () => {
        // 5 sold, 3 on the shelf @ 100, 2 short costed @ 100 -> costPriceAtSale 100
        const sale = saleDoc({
            subtotal: 750, amountPaid: 750,
            items: [{ quantity: 5, shortQuantity: 2, costPriceAtSale: 100, batchAllocations: [alloc(3, 100)] }],
        });
        const d = saleDraft({ sale, money: drawer1 });
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "cogs", B1).debit, 500);
        assert.equal(find(lines, "inventory", B1).credit, 300);
        assert.equal(find(lines, "stock_differences", B1).credit, 200);
    });

    test("gap guard: units from a new GAPFILL- batch post Dr Inventory / Cr Stock differences", () => {
        const startedAt = new Date("2026-12-01T00:00:00Z");
        const made = `GAPFILL-${new Date("2026-12-03T08:59:00Z").getTime().toString(36).toUpperCase()}`;
        const sale = saleDoc({
            subtotal: 600, amountPaid: 600,
            items: [{ quantity: 4, costPriceAtSale: 100, batchAllocations: [alloc(1, 100, "B-1"), alloc(3, 100, made)] }],
        });
        const d = saleDraft({ sale, money: drawer1, ledger: { startedAt } });
        assertBalanced(d);
        const { lines } = settle(d);
        // Inventory: Cr 400 and Dr 300 found = net Cr 100 = the batch value that really left (1 unit).
        assert.equal(lines.filter((l) => l.account === "inventory").reduce((s, l) => s + l.credit - l.debit, 0), 100);
        assert.equal(lines.filter((l) => l.account === "stock_differences").reduce((s, l) => s + l.credit - l.debit, 0), 300);
    });

    test("isFoundBatch: only a numeric GAPFILL- stamp at or after go-live counts", () => {
        const startedAt = new Date("2026-12-01T00:00:00Z");
        const stamp = (iso) => `GAPFILL-${new Date(iso).getTime().toString(36).toUpperCase()}`;
        assert.equal(isFoundBatch(stamp("2026-12-02T00:00:00Z"), startedAt), true);
        assert.equal(isFoundBatch(stamp("2026-11-30T00:00:00Z"), startedAt), false); // made before go-live: already in the opening
        assert.equal(isFoundBatch("OPENING-SEED-1-1", startedAt), false);
        // An old gap batch (named OPENING-<stamp>) is already in the opening, even with a late stamp.
        assert.equal(isFoundBatch(`OPENING-${new Date("2026-12-02T00:00:00Z").getTime().toString(36).toUpperCase()}`, startedAt), false);
        // A typed name is not a valid stamp-after-go-live unless it is GAPFILL-: OPENING-ZZZZZZZZZ is never found.
        assert.equal(isFoundBatch("OPENING-ZZZZZZZZZ", startedAt), false);
        assert.equal(isFoundBatch("BATCH-ABC", startedAt), false);
        assert.equal(isFoundBatch(stamp("2026-11-30T00:00:00Z")), true); // no go-live given: the literal plan rule
        assert.deepEqual(allocationValue([alloc(2, 10, stamp("2026-12-02T00:00:00Z")), alloc(1, 5)], startedAt), { total: 25, found: 20 });
    });

    test("a credit balance with no customer is a rule error", () => {
        const sale = saleDoc({ subtotal: 100, balanceDue: 100, items: [{ quantity: 1, costPriceAtSale: 10, batchAllocations: [alloc(1, 10)] }] });
        assert.throws(() => saleDraft({ sale, money: null }), /missing customer/);
    });
});

describe("#3 return rule (corrected discount split)", () => {
    const ret = (extra) => ({
        _id: oid(), branchId: B1, createdAt: AT, createdBy: oid(), ...extra,
    });

    test("credit return: Dr Sales returns gross, Cr Discounts given its share, Cr AR, Dr Inventory / Cr COGS", () => {
        const d = returnDraft({
            saleReturn: ret({ subtotal: 400, discountShare: 20, totalRefund: 380, creditApplied: 380, cashRefund: 0, totalCost: 250 }),
            customer: { branchId: B2 }, money: drawer1,
        });
        assert.equal(d.sourceType, "return");
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "sales_returns", B1).debit, 400);
        assert.equal(find(lines, "discounts_given", B1).credit, 20);
        assert.equal(find(lines, "ar", B2).credit, 380);
        assert.equal(find(lines, "inventory", B1).debit, 250);
        assert.equal(find(lines, "cogs", B1).credit, 250);
        assert.equal(ho(lines, B1).credit, 380);
        assert.equal(ho(lines, B2).debit, 380);
    });

    test("part credit, part cash refund from a bank", () => {
        const d = returnDraft({
            saleReturn: ret({ subtotal: 500, discountShare: 0, totalRefund: 500, creditApplied: 200, cashRefund: 300, totalCost: 300 }),
            customer: { branchId: B1 }, money: hbl,
        });
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "ar", B1).credit, 200);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).credit, 300);
        assert.equal(find(lines, "discounts_given", B1), undefined);
    });

    test("a clamped refund (totalRefund above subtotal) debits the residual to Discounts given", () => {
        const d = returnDraft({
            saleReturn: ret({ subtotal: 100, discountShare: 0, totalRefund: 105, creditApplied: 0, cashRefund: 105, totalCost: 40 }),
            money: drawer1,
        });
        assertBalanced(d);
        assert.equal(find(settle(d).lines, "discounts_given", B1).debit, 5);
    });
});

describe("#5/#6 stock in (section 6 d)", () => {
    const batch = (extra) => ({ _id: oid(), branchId: B1, createdAt: AT, createdBy: oid(), initialQuantity: 100, costPrice: 40, ...extra });

    test("d) supplier, 4,000, 1,500 paid from an HBL (Head office) account: both HO AP lines, ho_account Dr 4,000 at HO", () => {
        const d = stockInDraft({ batch: batch(), supplier: { _id: oid() }, paid: 1500, money: hbl });
        assert.equal(d.postingKey, `stockin:${d.sourceId}`);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "inventory", B1).debit, 4000);
        assert.deepEqual(lines.filter((l) => l.account === "ap").map((l) => [l.debit, l.credit]).sort(), [[0, 4000], [1500, 0]]);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).credit, 1500);
        assert.equal(ho(lines, null).debit, 4000);
        assert.equal(ho(lines, B1).credit, 4000);
        assert.equal(lines.reduce((s, l) => s + toPaisa(l.debit), 0), 950000);
    });

    test("supplier, unpaid: Dr Inventory / Cr AP; paid from the drawer when paid and no account", () => {
        const unpaid = settle(stockInDraft({ batch: batch(), supplier: {}, paid: 0, money: null })).lines;
        assert.equal(unpaid.filter((l) => l.account === "ap").length, 1);
        const paid = stockInDraft({ batch: batch(), supplier: {}, paid: 1000, money: { moneyAccountId: null, branchId: B1 } });
        assertBalanced(paid);
        assert.equal(find(settle(paid).lines, `drawer:${B1}`, B1).credit, 1000);
    });

    test("no supplier: Cr Owner capital (HO) with no account or the drawer; Cr the account when a bank/wallet", () => {
        for (const money of [null, { moneyAccountId: null, branchId: B1 }]) {
            const d = stockInDraft({ batch: batch(), supplier: null, money });
            assertBalanced(d);
            assert.equal(find(settle(d).lines, "owner_capital", null).credit, 4000);
        }
        const bank = stockInDraft({ batch: batch(), supplier: null, money: hbl });
        assertBalanced(bank);
        const { lines } = settle(bank);
        assert.equal(find(lines, `acct:${hbl.moneyAccountId}`, null).credit, 4000);
        assert.equal(find(lines, "owner_capital", null), undefined);
    });

    test("zero value posts nothing", () => {
        assert.equal(stockInDraft({ batch: batch({ costPrice: 0 }), supplier: null }), null);
    });
});

describe("#10 adjustment", () => {
    const adj = (extra) => ({
        _id: oid(), branchId: B1, appliedAt: AT, createdBy: oid(), reason: "damaged", ...extra,
    });

    test("removal: Dr Stock differences / Cr Inventory; addition: the reverse", () => {
        const out = adjustmentDraft({ adj: adj({ quantityChange: -3, costValue: 300, batchAllocations: [alloc(3, 100)] }) });
        assert.equal(out.postingKey, `adj:${out.sourceId}`);
        assertBalanced(out);
        let { lines } = settle(out);
        assert.equal(find(lines, "stock_differences", B1).debit, 300);
        assert.equal(find(lines, "inventory", B1).credit, 300);
        const inn = adjustmentDraft({ adj: adj({ quantityChange: 2, costValue: 200 }) });
        assertBalanced(inn);
        ({ lines } = settle(inn));
        assert.equal(find(lines, "inventory", B1).debit, 200);
        assert.equal(find(lines, "stock_differences", B1).credit, 200);
    });

    test("a removal from a found (gap) batch nets to zero stock difference", () => {
        const made = `GAPFILL-${Date.now().toString(36).toUpperCase()}`;
        const d = adjustmentDraft({
            adj: adj({ quantityChange: -2, costValue: 200, batchAllocations: [alloc(2, 100, made)] }),
            ledger: { startedAt: new Date(Date.now() - 1000) },
        });
        assertBalanced(d);
        const { lines } = settle(d);
        const sd = lines.filter((l) => l.account === "stock_differences").reduce((s, l) => s + l.debit - l.credit, 0);
        const inv = lines.filter((l) => l.account === "inventory").reduce((s, l) => s + l.debit - l.credit, 0);
        assert.equal(sd, 0);
        assert.equal(inv, 0);
    });
});

describe("#11-#13 transfers (section 6 c)", () => {
    const transfer = (extra = {}) => ({
        _id: oid(), transferNumber: "TRF-1", fromBranchId: B1, toBranchId: B2, sentAt: AT, receivedAt: AT, cancelledAt: AT,
        totalValue: 500,
        items: [{ quantity: 10, costValue: 500, receivedQuantity: 9, batchAllocations: [alloc(10, 50)] }],
        ...extra,
    });

    test("send: Dr Stock in transit / Cr Inventory 500 at the sending branch (no ho_account)", () => {
        const d = transferSendDraft({ transfer: transfer() });
        assert.equal(d.postingKey, `trf-send:${d.sourceId}`);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, "stock_in_transit", B1).debit, 500);
        assert.equal(find(lines, "inventory", B1).credit, 500);
    });

    test("receive 9 of 10: exactly the worked example (SD 50, Inventory 450 at B2, ho_account 450)", () => {
        const d = transferReceiveDraft({ transfer: transfer() });
        assert.equal(d.postingKey, `trf-recv:${d.sourceId}`);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(find(lines, "stock_in_transit", B1).credit, 500);
        assert.equal(find(lines, "stock_differences", B1).debit, 50);
        assert.equal(ho(lines, B1).debit, 450);
        assert.equal(find(lines, "inventory", B2).debit, 450);
        assert.equal(ho(lines, B2).credit, 450);
    });

    test("receive everything: no stock difference; a lot split takes the oldest lots first", () => {
        const t = transfer({ items: [{ quantity: 4, costValue: 200, receivedQuantity: 4, batchAllocations: [alloc(1, 20), alloc(3, 60)] }], totalValue: 200 });
        const { lines } = settle(transferReceiveDraft({ transfer: t }));
        assert.equal(find(lines, "stock_differences", B1), undefined);
        assert.equal(find(lines, "inventory", B2).debit, 200);
        // short by 1 unit: the newest lot (60) is the one missing
        const t2 = transfer({ items: [{ quantity: 4, costValue: 200, receivedQuantity: 3, batchAllocations: [alloc(1, 20), alloc(3, 60)] }], totalValue: 200 });
        const l2 = settle(transferReceiveDraft({ transfer: t2 })).lines;
        assert.equal(find(l2, "inventory", B2).debit, 140);
        assert.equal(find(l2, "stock_differences", B1).debit, 60);
    });

    test("cancel: Dr Inventory / Cr Stock in transit, both 500 at the sending branch", () => {
        const d = transferCancelDraft({ transfer: transfer() });
        assert.equal(d.postingKey, `trf-cancel:${d.sourceId}`);
        assertBalanced(d);
        const { lines } = settle(d);
        assert.equal(lines.length, 2);
        assert.equal(find(lines, "inventory", B1).debit, 500);
        assert.equal(find(lines, "stock_in_transit", B1).credit, 500);
    });

    test("a send from a found (gap) batch keeps Inventory equal to batch value", () => {
        const made = `GAPFILL-${Date.now().toString(36).toUpperCase()}`;
        const t = transfer({ items: [{ quantity: 10, costValue: 500, batchAllocations: [alloc(10, 50, made)] }] });
        const d = transferSendDraft({ transfer: t, ledger: { startedAt: new Date(Date.now() - 1000) } });
        assertBalanced(d);
        const { lines } = settle(d);
        // Everything sent was found stock: Inventory nets to 0, the transit debit meets a Stock differences credit.
        assert.equal(net(lines, "inventory", B1), 0);
        assert.equal(net(lines, "stock_in_transit", B1), 50000);
    });
});
