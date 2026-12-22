// QA fix A6 (item 14): sale rows carry leftOnCreditAtSale; balanceDue stays.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp, stopApp, seedOrg, createItem, stockIn } from "./helpers.js";
import { id, line, cash } from "./reportFixtures.js";

before(async () => { await startApp(); });
after(async () => { await stopApp(); });

test("sales list and detail show what was left on credit at sale, unchanged by later payments", async () => {
    const ctx = await seedOrg();
    const A = await createItem(ctx, { costPrice: 500, sellingPrice: 1100 });
    await stockIn(ctx, A._id, 20, 500);
    const c = (await ctx.api.post("/customers", { branchId: id(ctx.branch), name: "Aslam", phone: "0300-1234567" })).body.data;
    const credit = (await ctx.api.post("/sales", {
        branchId: id(ctx.branch), paymentType: "credit", customerId: c._id,
        items: [line(A._id, 1, 1100)], amountPaid: 100,
    })).body.data;
    await ctx.api.post("/sales", cash(ctx.branch, [line(A._id, 1, 1100)]));
    // A later payment goes to the customer ledger, not to the sale.
    const pay = await ctx.api.post("/payments", { customerId: c._id, branchId: id(ctx.branch), amount: 400 });
    assert.equal(pay.status, 201);

    const list = (await ctx.api.get("/sales")).body.data;
    const row = list.find((s) => s._id === credit._id);
    const cashRow = list.find((s) => s.paymentType === "cash");
    assert.equal(row.leftOnCreditAtSale, 1000);
    assert.equal(row.balanceDue, 1000); // old field kept
    assert.equal(cashRow.leftOnCreditAtSale, 0);

    const one = (await ctx.api.get(`/sales/${credit._id}`)).body.data;
    assert.equal(one.leftOnCreditAtSale, 1000);
});
