// QA fix D1 (items 33, 34): unknown routes answer JSON 404, and no source file
// uses the deprecated Mongoose `new: true` option.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { startApp, stopApp, seedOrg } from "./helpers.js";

let app;
before(async () => { app = await startApp(); });
after(async () => { await stopApp(); });

const contract = (res) => {
    assert.equal(res.status, 404);
    assert.match(res.headers["content-type"], /json/);
    assert.equal(res.body.success, false);
    assert.equal(res.body.code, "NOT_FOUND");
    assert.equal(typeof res.body.message, "string");
};

test("unknown GET and POST routes return the JSON 404 contract", async () => {
    contract(await request(app).get("/api/v1/inventory"));
    contract(await request(app).post("/api/v1/nope").send({ a: 1 }));
    contract(await request(app).delete("/api/whatever/deep/path"));
    contract(await request(app).put("/api/v1/items/xyz/zzz").send({}));
});

test("known routes are unaffected", async () => {
    for (const p of ["/", "/health", "/api/health"]) {
        const res = await request(app).get(p);
        assert.equal(res.status, 200);
        assert.equal(res.body.success, true);
    }
    const ctx = await seedOrg();
    const res = await ctx.api.get("/items");
    assert.equal(res.status, 200);
    const noAuth = await request(app).get("/api/v1/items");
    assert.equal(noAuth.status, 401);
});

test("OPTIONS preflight is still answered by CORS, not the 404", async () => {
    const res = await request(app)
        .options("/api/v1/items")
        .set("Origin", "http://localhost:5173")
        .set("Access-Control-Request-Method", "GET");
    assert.ok(res.status === 204 || res.status === 200 || res.status === 403, `status ${res.status}`);
    assert.notEqual(res.body?.code, "NOT_FOUND");
});

test("source has no deprecated `new: true` option", () => {
    const hits = [];
    const walk = (dir) => {
        for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, f.name);
            if (f.isDirectory()) walk(full);
            else if (f.name.endsWith(".js") && /\bnew\s*:\s*true\b/.test(fs.readFileSync(full, "utf8"))) hits.push(full);
        }
    };
    walk(path.resolve(import.meta.dirname, "../src"));
    assert.deepEqual(hits, []);
});
