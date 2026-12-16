// Shared test setup: an in-memory MongoDB replica set (needed for
// transactions) and a fresh organization per test file.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";

let replSet;
let app;

export async function startApp() {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });

    // Set before importing the app: dotenv never overrides existing values,
    // so the real .env (and its database) is never touched by tests.
    process.env.NODE_ENV = "test";
    process.env.MONGODB_URI = replSet.getUri();
    process.env.ACCESS_SECRET = "test-secret-not-for-production";
    process.env.SUPER_FIRST_NAME = "Super";
    process.env.SUPER_LAST_NAME = "Admin";
    process.env.SUPER_EMAIL = "super@test.local";
    process.env.SUPER_PASS = "test-password";
    process.env.RATE_LIMIT_MAX = "100000";

    ({ default: app } = await import("../src/app.js"));
    const { default: dbConnection } = await import("../src/db/db.js");
    await dbConnection();

    // Build every index (unique keys included) before tests race each other.
    await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));
    return app;
}

export async function stopApp() {
    await mongoose.disconnect();
    await replSet?.stop();
}

let counter = 0;

/** A new organization with an admin, one branch and one category. */
export async function seedOrg() {
    const Organization = mongoose.model("Organization");
    const User = mongoose.model("User");
    const Branch = mongoose.model("Branch");
    const Category = mongoose.model("Category");

    counter += 1;
    const org = await Organization.create({ name: `Test Traders ${counter}` });
    const admin = await User.create({
        firstName: "Owner", lastName: "Test",
        email: `owner${counter}@test.local`,
        password: "password123",
        role: "admin",
        organizationId: org._id,
    });
    const branch = await Branch.create({ organizationId: org._id, name: "Main Branch" });
    const category = await Category.create({ organizationId: org._id, name: "General" });

    const token = jwt.sign(
        { id: admin._id, role: "admin", organizationId: org._id, branchId: null },
        process.env.ACCESS_SECRET,
        { expiresIn: "1h" }
    );

    const api = makeApi(token);

    return { org, admin, branch, category, token, api };
}

function makeApi(token) {
    return {
        post: (path, body, headers = {}) =>
            request(app).post(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).set(headers).send(body),
        put: (path, body, headers = {}) =>
            request(app).put(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).set(headers).send(body),
        get: (path) =>
            request(app).get(`/api/v1${path}`).set("Authorization", `Bearer ${token}`),
        delete: (path, body, headers = {}) =>
            request(app).delete(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).set(headers).send(body),
    };
}

/** Another branch in the organization (created directly, ignoring the plan limit). */
export async function addBranch(ctx, name = "Second Branch") {
    return mongoose.model("Branch").create({ organizationId: ctx.org._id, name });
}

/** A manager or cashier of `branchId`, with an api client using their token. */
export async function staffUser(ctx, role, branchId) {
    counter += 1;
    const user = await mongoose.model("User").create({
        firstName: role, lastName: "Test",
        email: `${role}${counter}@test.local`,
        password: "password123",
        role,
        organizationId: ctx.org._id,
        branchId,
    });
    const token = jwt.sign(
        { id: user._id, role, organizationId: ctx.org._id, branchId },
        process.env.ACCESS_SECRET,
        { expiresIn: "1h" }
    );
    return { user, token, api: makeApi(token) };
}

/** Create an item through the API and return it. */
export async function createItem(ctx, overrides = {}) {
    counter += 1;
    const res = await ctx.api.post("/items", {
        categoryId: ctx.category._id.toString(),
        name: `Item ${counter}`,
        costPrice: 100,
        sellingPrice: 150,
        ...overrides,
    });
    if (res.status !== 201) throw new Error(`createItem failed: ${res.status} ${res.body.message}`);
    return res.body.data;
}

/** Stock in through the API. */
export async function stockIn(ctx, itemId, quantity, costPrice, branchId = ctx.branch._id) {
    const res = await ctx.api.post("/stock/add", {
        itemId, branchId: branchId.toString(), quantity,
        ...(costPrice !== undefined ? { costPrice } : {}),
    });
    if (res.status !== 201) throw new Error(`stockIn failed: ${res.status} ${res.body.message}`);
    return res.body.data;
}

/** Cash sale body for one line. */
export function cashSale(ctx, itemId, quantity, price = 150) {
    return {
        branchId: ctx.branch._id.toString(),
        paymentType: "cash",
        items: [{ itemId, quantity, sellingPrice: price }],
        amountPaid: quantity * price,
    };
}
