import "dotenv/config";
import mongoose from "mongoose";
import { describeTarget } from "./backfillCategoryKeys.js";

/**
 * Shared start-up of the ledger scripts (ledger:check, ledger:repost-missing):
 * read the arguments, print the target, refuse a non-local database without
 * --allow-remote (like the seed and the backfills), connect.
 * Prints host and database name only, never credentials.
 *
 * Returns { organizationId, args, disconnect } or exits with code 1.
 */
export function readArg(argv, name) {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
}

export async function startScript({ argv = process.argv, env = process.env, label = "" } = {}) {
    const org = readArg(argv, "--org");
    if (!/^[0-9a-f]{24}$/i.test(org ?? "")) {
        console.error("--org needs a 24-character organization id. Nothing was changed.");
        process.exit(1);
    }
    const uri = env.MONGODB_URI || env.MONGO_URI;
    if (!uri) {
        console.error("Set MONGODB_URI to the database to use. Nothing was changed.");
        process.exit(1);
    }
    const { host, dbName, isLocal } = describeTarget(uri);
    console.log(`Target: ${host} / ${dbName}${label}  org ${org}`);
    if (!isLocal && !argv.includes("--allow-remote")) {
        console.error("Not run: the target is not on this computer. Add --allow-remote only if you are sure (and have a backup).");
        process.exit(1);
    }
    await mongoose.connect(uri);
    return { organizationId: org, argv, disconnect: () => mongoose.disconnect() };
}
