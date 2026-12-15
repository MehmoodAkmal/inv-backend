import mongoose from "mongoose";
import { categoryNameKey } from "../utils/categoryName.js";

const categorySchema = new mongoose.Schema({
    organizationId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
    },
    name: {
        type: String,
        required: true,
        trim: true,
    },
    // Duplicate key: name trimmed, spaces collapsed, lower-cased (see
    // utils/categoryName.js). Set by the hooks below. Not required: old rows
    // get it from `npm run backfill:category-keys`, and a row that lost a
    // backfill collision keeps no key until it is renamed.
    nameKey: {
        type: String,
    },
    isActive: {
        type: Boolean,
        default: true, // soft-delete flag instead of hard delete
    },
}, { timestamps: true });

// save(), create() and insertMany() all validate each document first, so
// this sets nameKey for every new or renamed category.
categorySchema.pre("validate", function setNameKey() {
    if (this.isNew || this.isModified("name") || this.nameKey == null) {
        this.nameKey = categoryNameKey(this.name);
    }
});

// Safety net for renames through update queries: keep nameKey in step with
// name when the caller did not set it explicitly.
function syncNameKeyOnUpdate() {
    const update = this.getUpdate();
    if (!update || Array.isArray(update)) return;
    const set = update.$set ?? {};
    const name = set.name ?? update.name;
    if (typeof name !== "string") return;
    if ("nameKey" in set || "nameKey" in update) return;
    const key = categoryNameKey(name);
    if (key) update.$set = { ...set, nameKey: key };
    else update.$unset = { ...(update.$unset ?? {}), nameKey: "" }; // never store null
    this.setUpdate(update);
}
categorySchema.pre("findOneAndUpdate", syncNameKeyOnUpdate);
categorySchema.pre("updateOne", syncNameKeyOnUpdate);

// One category per name per organization, ignoring case and extra spaces.
// Different orgs can each have "Seeds". Partial: rows without a nameKey
// (not yet backfilled, or the losing side of an old collision) are skipped,
// so nameKey is always either a string or absent (never null).
// Serves the duplicate lookup { organizationId, nameKey } / { nameKey: { $in } }.
// $exists (not $type: "string") on purpose: the query planner only uses a
// partial index when the query implies its filter, and a plain equality or
// $in on nameKey implies $exists but not $type (checked with explain()).
// Replaces the old case-sensitive { organizationId, name } unique index.
categorySchema.index(
    { organizationId: 1, nameKey: 1 },
    { unique: true, partialFilterExpression: { nameKey: { $exists: true } } },
);

// GET /categories: { organizationId[, isActive] }. The partial index above
// can't serve a filter without nameKey, so this small index avoids a
// collection scan; the per-org sort by { nameKey, name } is done in memory.
categorySchema.index({ organizationId: 1 });

const Category = mongoose.model("Category", categorySchema);
export default Category;
