import crypto from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = crypto;

import express from "express";
import dbConnection from "./db/db.js";
import dotenv from "dotenv"
import prepareRoutes from "./api/api.js";
import { authentication } from "./middleware/authentication.js";
import { authorization } from "./middleware/authorization.js";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { serverTiming, timed } from "./middleware/serverTiming.js";
const app = express();
dotenv.config({ quiet: true });

// Vercel sits in front as one proxy hop. Trusting it gives req.ip the real
// client address, so the rate limit counts each user separately instead of
// putting everyone behind the proxy's single IP. Only the LAST address in
// x-forwarded-for (the one the proxy added) is used, so a client cannot choose
// its own: the sign-in limits (services/loginLimitService.js) rely on that.
if (process.env.VERCEL || process.env.TRUST_PROXY) {
  app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);
}

// CORS configuration driven by CORS_ORIGIN environment variable
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN
      .split(",")
      .map((origin) => origin.trim().replace(/\/+$/, ""))
      .filter(Boolean)
  : ["http://localhost:5173", "http://localhost:3000"];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (e.g. mobile apps, curl, Postman)
    if (!origin) return callback(null, true);
    const normalized = origin.replace(/\/+$/, "");
    if (allowedOrigins.includes("*") || allowedOrigins.includes(normalized)) {
      return callback(null, true);
    }
    return callback(new Error(`Not allowed by CORS: ${origin}`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-branch-id", "Idempotency-Key"],
  // Lets the frontend (another origin) read the timing in DevTools, and how
  // long to wait after a 429
  exposedHeaders: ["Server-Timing", "Retry-After"],
  // Browsers remember the preflight (OPTIONS) answer for 10 minutes, per
  // address, instead of about 5 seconds: repeat calls make one trip, not two.
  maxAge: 600,
};

app.use(serverTiming);
app.use(helmet());
app.use(cors(corsOptions));
// A stock count can save thousands of lines at once; every other body keeps the
// normal limit (100 KB). The parser below skips a body that is already read.
app.put("/api/v1/stock-counts/:id/lines", express.json({ limit: "1mb" }));
app.use(express.json());
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.RATE_LIMIT_MAX
    ? Number(process.env.RATE_LIMIT_MAX)
    : process.env.NODE_ENV === "production"
    ? 2000
    : 10000,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "You're sending too many requests. Please wait a moment and try again.",
  },
});
app.use(limiter);

// Database connection middleware for resilient serverless cold-starts
app.use(async (req, res, next) => {
  try {
    await timed(res, "db", dbConnection);
    next();
  } catch (err) {
    console.error("MongoDB connection middleware failed:", err.message);
    return res.status(500).json({ success: false, message: "Database connection failed" });
  }
});

prepareRoutes(app);

// Public health check routes
app.get(["/", "/health", "/api/health"], (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Inventory Management API is healthy and operational",
    timestamp: new Date().toISOString(),
  });
});

// Unknown route: same JSON error contract as every other failure (no HTML page).
app.use((req, res) => {
  return res.status(404).json({ success: false, message: "Route not found", code: "NOT_FOUND" });
});

app.use((err, req, res, next) => {
  if (err.message && err.message.startsWith("Not allowed by CORS")) {
    return res.status(403).json({ success: false, message: err.message });
  }
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, message: "The request could not be read. Please try again.", code: "INVALID_JSON" });
  }
  if (err.type === "entity.too.large") {
    return res.status(413).json({ success: false, message: "This is too much to send at once. Send it in smaller parts.", code: "TOO_LARGE" });
  }
  console.error(err.stack);
  return res.status(500).json({ success: false, message: "Something went wrong" });
});

// Run HTTP listener only outside Vercel serverless functions
if (process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  const PORT = process.env.PORT || 8000;
  app.listen(PORT, () => console.log(`app is listening on port ${PORT}`));
}

export default app;
