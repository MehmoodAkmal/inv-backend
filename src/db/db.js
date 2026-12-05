import mongoose from "mongoose";
import { createSuperAdmin } from "./createSuperAdmin.js";

let isConnecting = null;
let superAdminChecked = false;

const envNumber = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// Index builds run on every cold start when autoIndex is on. Once indexes are
// in place (npm run migrate:indexes), set DB_AUTO_INDEX=false in production to
// skip that work.
const autoIndex = process.env.DB_AUTO_INDEX !== "false";

const connectOptions = {
  // A serverless instance handles few requests at once; a small pool opens faster
  maxPoolSize: envNumber("DB_MAX_POOL_SIZE", 10),
  minPoolSize: 0,
  // Fail fast instead of hanging the request for 30s when Atlas is unreachable
  serverSelectionTimeoutMS: envNumber("DB_SERVER_SELECTION_TIMEOUT_MS", 8000),
  // Let idle sockets close so frozen instances don't hold Atlas connections
  maxIdleTimeMS: envNumber("DB_MAX_IDLE_TIME_MS", 60000),
  autoIndex,
};

// Runs once per instance, in the background, so no request waits on it
const ensureSuperAdmin = () => {
  if (superAdminChecked) return;
  superAdminChecked = true;
  createSuperAdmin().catch((err) => {
    superAdminChecked = false;
    console.error("Super admin check failed:", err.message);
  });
};

const dbConnection = async () => {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
  if (isConnecting) {
    return isConnecting;
  }

  isConnecting = (async () => {
    try {
      await mongoose.connect(process.env.MONGODB_URI, connectOptions);
      console.log("Database Connected");
      ensureSuperAdmin();
      return mongoose.connection;
    } catch (error) {
      console.error("Database connection error:", error.message);
      throw error;
    } finally {
      isConnecting = null;
    }
  })();

  return isConnecting;
};

export default dbConnection;
