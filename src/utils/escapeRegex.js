// Escape user text so it can be used inside a RegExp / Mongo $regex and match
// literally. Without this, a search like "(" throws and ".*" matches everything.
export function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export default escapeRegex;
