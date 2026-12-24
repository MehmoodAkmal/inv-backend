/**
 * Tiny in-memory TTL cache, one per process.
 *
 * On Vercel a warm function instance serves many requests, so caching hot,
 * rarely-changing lookups (organization status, resolved permissions) saves
 * one or two Atlas round trips per request. Writes made through Mongoose clear
 * the cache in the same instance (see the schema hooks); other instances pick
 * up the change once the TTL runs out.
 */
export const createTtlCache = (ttlMs) => {
    const store = new Map();
    return {
        get(key) {
            const hit = store.get(key);
            if (!hit) return undefined;
            if (hit.expires <= Date.now()) {
                store.delete(key);
                return undefined;
            }
            return hit.value;
        },
        set(key, value) {
            // Keep memory bounded on long-lived instances
            if (store.size > 5000) store.clear();
            store.set(key, { value, expires: Date.now() + ttlMs });
        },
        clear() {
            store.clear();
        },
    };
};

const ttl = (name, fallback) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// Suspension takes effect within this window on other instances
export const orgStatusCache = createTtlCache(ttl("ORG_CACHE_TTL_MS", 60_000));
// Permission edits take effect within this window on other instances
export const permissionCache = createTtlCache(ttl("PERMISSION_CACHE_TTL_MS", 30_000));
// A password, branch or on/off change ends old sessions within this window on other instances
export const userTokenCache = createTtlCache(ttl("USER_CACHE_TTL_MS", 60_000));

/** Clear `cache` after any Mongoose write on `schema`. */
export const clearCacheOnWrite = (schema, cache) => {
    const clear = () => cache.clear();
    schema.post("save", clear);
    schema.post(["findOneAndUpdate", "updateOne", "updateMany", "findOneAndDelete", "deleteOne", "deleteMany", "replaceOne"], clear);
    schema.post("insertMany", clear);
};
