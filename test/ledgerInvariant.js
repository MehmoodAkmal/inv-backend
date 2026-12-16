// Test helper (not a test file): the books of an organization must always
// agree with the business documents. Used by ledgerDayInLife.test.js; the
// same checks become services/ledger/consistency.js in step 2c.
import assert from "node:assert/strict";
import JournalEntry from "../src/Schemas/journalEntry.js";
import Account from "../src/Schemas/account.js";
import Customer from "../src/Schemas/customer.js";
import Supplier from "../src/Schemas/supplier.js";
import StockBatch from "../src/Schemas/stockBatch.js";
import StockTransfer from "../src/Schemas/stockTransfer.js";

const paisa = (v) => Math.round(v * 100);
const keyOf = (b) => (b ? String(b) : "head");

/**
 * Net debit (debit - credit, in paisa) per account systemKey (or account id
 * for accounts without one) and branch partition ("head" = Head office).
 * Reversal pairs are plain entries, so they net out by themselves.
 */
export async function ledgerState(organizationId) {
    const entries = await JournalEntry.find({ organizationId }).lean();
    const accounts = await Account.find({ organizationId }).select("systemKey").lean();
    const nameOf = new Map(accounts.map((a) => [String(a._id), a.systemKey ?? String(a._id)]));
    const byAccount = new Map(); // name -> Map(branchKey -> paisa)
    let debit = 0;
    let credit = 0;
    for (const e of entries) {
        for (const l of e.lines) {
            const name = nameOf.get(String(l.accountId));
            if (!byAccount.has(name)) byAccount.set(name, new Map());
            const m = byAccount.get(name);
            const k = keyOf(l.branchId);
            m.set(k, (m.get(k) ?? 0) + paisa(l.debit) - paisa(l.credit));
            debit += paisa(l.debit);
            credit += paisa(l.credit);
        }
    }
    const net = (name, branch) => byAccount.get(name)?.get(keyOf(branch)) ?? 0;
    const total = (name) => [...(byAccount.get(name)?.values() ?? [])].reduce((s, v) => s + v, 0);
    return { entries, byAccount, net, total, debit, credit };
}

/** Throws unless every entry balances in total and per branch partition. */
export function assertEntriesBalanced(entries) {
    const keys = new Set();
    for (const e of entries) {
        assert.ok(!keys.has(e.postingKey), `duplicate postingKey ${e.postingKey}`);
        keys.add(e.postingKey);
        const parts = new Map();
        let total = 0;
        for (const l of e.lines) {
            assert.ok((l.debit > 0) !== (l.credit > 0), `${e.postingKey}: a line has exactly one side`);
            const v = paisa(l.debit) - paisa(l.credit);
            parts.set(keyOf(l.branchId), (parts.get(keyOf(l.branchId)) ?? 0) + v);
            total += v;
        }
        assert.equal(total, 0, `${e.postingKey} balances in total`);
        for (const [k, v] of parts) assert.equal(v, 0, `${e.postingKey} balances in partition ${k}`);
    }
}

/**
 * All the invariants of the plan (section 11, ledger:check):
 *   - every entry balanced, in total and per branch; sum(debit) = sum(credit)
 *   - Head office account = 0 business-wide
 *   - Inventory per branch within `toleranceRs` of the batch value
 *   - AR per branch = the customers' balances; AP = the suppliers' balances
 *   - Stock in transit = the sent transfers
 * Returns the ledgerState for extra assertions.
 */
export async function assertLedgerInvariants(organizationId, { toleranceRs = 1, branchIds = [] } = {}) {
    const state = await ledgerState(organizationId);
    assert.ok(state.entries.length > 0, "the ledger has entries");
    assertEntriesBalanced(state.entries);
    assert.equal(state.debit, state.credit, "sum of debits = sum of credits");
    assert.equal(state.total("ho_account"), 0, "Head office account nets to 0");

    // Inventory vs batch value.
    const batches = await StockBatch.aggregate([
        { $match: { organizationId, remainingQuantity: { $gt: 0 } } },
        { $group: { _id: "$branchId", value: { $sum: { $multiply: ["$remainingQuantity", "$costPrice"] } } } },
    ]);
    const batchValue = new Map(batches.map((b) => [String(b._id), b.value]));
    const branches = new Set([...branchIds.map(String), ...batchValue.keys()]);
    for (const b of branches) {
        const ledger = state.net("inventory", b) / 100;
        const real = batchValue.get(b) ?? 0;
        assert.ok(Math.abs(ledger - real) <= toleranceRs, `Inventory of ${b}: ledger ${ledger} vs batches ${real}`);
    }
    assert.equal(state.net("inventory", null), 0, "no inventory at Head office");

    // AR per branch, AP at Head office.
    const customers = await Customer.find({ organizationId }).select("branchId currentBalance").lean();
    const arByBranch = new Map();
    for (const c of customers) arByBranch.set(keyOf(c.branchId), (arByBranch.get(keyOf(c.branchId)) ?? 0) + paisa(c.currentBalance));
    for (const k of new Set([...arByBranch.keys(), ...(state.byAccount.get("ar")?.keys() ?? [])])) {
        assert.equal(state.byAccount.get("ar")?.get(k) ?? 0, arByBranch.get(k) ?? 0, `AR of ${k} = customers`);
    }
    const suppliers = await Supplier.find({ organizationId }).select("currentBalance").lean();
    assert.equal(-state.net("ap", null), suppliers.reduce((s, x) => s + paisa(x.currentBalance), 0), "AP = suppliers");

    // Stock in transit = sent transfers.
    const sent = await StockTransfer.find({ organizationId, status: "sent" }).select("totalValue").lean();
    assert.equal(state.total("stock_in_transit"), sent.reduce((s, t) => s + paisa(t.totalValue), 0), "Transit = sent transfers");
    return state;
}
