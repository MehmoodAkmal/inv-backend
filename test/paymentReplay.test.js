// Identical customer payments sent at the same moment (double tap, retry)
// must record one payment; the others get the original back, never a 400.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { startApp, stopApp, seedOrg } from "./helpers.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

test("parallel payments with the same Idempotency-Key record once and replay the rest", async () => {
    const ctx = await seedOrg();
    const customer = await mongoose.model("Customer").create({
        organizationId: ctx.org._id, branchId: ctx.branch._id, name: "Rafiq",
        openingBalance: 100, currentBalance: 100,
    });
    const body = { customerId: customer._id.toString(), branchId: ctx.branch._id.toString(), amount: 60 };
    const headers = { "Idempotency-Key": "pay-same-tap" };

    const results = await Promise.all(Array.from({ length: 5 }, () => ctx.api.post("/payments", body, headers)));
    for (const r of results) assert.ok([200, 201].includes(r.status), `${r.status} ${r.body.message}`);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(new Set(results.map((r) => r.body.data.entry._id)).size, 1);

    const fresh = await mongoose.model("Customer").findById(customer._id).lean();
    assert.equal(fresh.currentBalance, 40);
    assert.equal(await mongoose.model("LedgerEntry").countDocuments({ customerId: customer._id, type: "payment" }), 1);
});
