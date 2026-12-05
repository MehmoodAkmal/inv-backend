/**
 * Adds a Server-Timing header so request time can be read in the browser's
 * DevTools (Network → Timing): `db` is time spent getting a database
 * connection (large on a cold start), `total` is the whole request inside the
 * function. Network time to and from Vercel is not included.
 */
export const serverTiming = (req, res, next) => {
    const start = process.hrtime.bigint();
    res.locals.timing = {};
    const writeHead = res.writeHead;
    res.writeHead = function (...args) {
        if (!res.headersSent) {
            const total = Number(process.hrtime.bigint() - start) / 1e6;
            const parts = Object.entries(res.locals.timing).map(
                ([name, ms]) => `${name};dur=${ms.toFixed(1)}`
            );
            parts.push(`total;dur=${total.toFixed(1)}`);
            res.setHeader("Server-Timing", parts.join(", "));
        }
        return writeHead.apply(this, args);
    };
    next();
};

/** Time an async step and record it under `name` in the Server-Timing header. */
export const timed = async (res, name, fn) => {
    const start = process.hrtime.bigint();
    try {
        return await fn();
    } finally {
        res.locals.timing[name] = Number(process.hrtime.bigint() - start) / 1e6;
    }
};
