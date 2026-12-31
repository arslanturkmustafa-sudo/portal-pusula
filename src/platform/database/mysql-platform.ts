import "server-only";
import { createHash } from "node:crypto";

import { createPool, type Pool } from "mysql2/promise";

import type { DatabaseProbeEnvironment } from "@/platform/config/readiness-env.schema";
import { registerMySqlPoolDatabase } from "@/platform/database/mysql-session-contract";

const PLATFORM_CONNECT_TIMEOUT_MS = 2_000;
const PLATFORM_IDLE_TIMEOUT_MS = 30_000;
const PLATFORM_QUEUE_LIMIT = 16;

const platformPools = new Map<string, Pool>();

/**
 * Each database has a separate, deliberately small server-only pool.
 * The advisory lock occupies one connection while bounded work uses the other.
 */
export function getPlatformDatabasePool(
  environment: DatabaseProbeEnvironment,
): Pool {
  const key = createHash("sha256").update(JSON.stringify(environment)).digest("hex");
  let platformPool = platformPools.get(key);
  if (!platformPool) {
    // Bound the number of persistent pools as well as connections per pool.
    if (platformPools.size >= 24) throw new Error("Database pool capacity reached.");
    platformPool = createPool({
      host: environment.DB_HOST,
      port: environment.DB_PORT,
      database: environment.DB_NAME,
      user: environment.DB_USER,
      password: environment.DB_PASSWORD,
      charset: "utf8mb4",
      timezone: "Z",
      connectionLimit: 2,
      maxIdle: 2,
      idleTimeout: PLATFORM_IDLE_TIMEOUT_MS,
      waitForConnections: true,
      queueLimit: PLATFORM_QUEUE_LIMIT,
      connectTimeout: PLATFORM_CONNECT_TIMEOUT_MS,
      enableKeepAlive: false,
      multipleStatements: false,
    });
    platformPools.set(key, platformPool);
  }
  registerMySqlPoolDatabase(platformPool, environment.DB_NAME);

  return platformPool;
}
