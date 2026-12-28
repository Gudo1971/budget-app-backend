import { Pool, PoolConfig } from "pg";

function sanitizeDatabaseUrl(url?: string) {
  if (!url) return url;

  // Keep SSL behavior controlled by the explicit `ssl` object below.
  const cleaned = url
    .replace(/([?&])sslmode=[^&]*/gi, "$1")
    .replace(/([?&])uselibpqcompat=[^&]*/gi, "$1")
    .replace(/[?&]$/, "")
    .replace("?&", "?");

  return cleaned;
}

// ✅ Future-proof: Configureerbare connection pool
const poolConfig: PoolConfig & { family?: number } = {
  connectionString: sanitizeDatabaseUrl(process.env.DATABASE_URL),

  // Force IPv4 DNS resolution to avoid ENETUNREACH on hosts without IPv6 egress.
  family: 4,

  // Connection pool settings voor production
  max: 5,
  min: 2,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,

  // ⭐ BELANGRIJK: Supabase + Windows + Node fix
  ssl:
    process.env.DATABASE_SSL?.toLowerCase() === "false"
      ? false
      : {
          rejectUnauthorized: false,
        },

  allowExitOnIdle: false,
};

export const pool = new Pool(poolConfig);

// ✅ Future-proof: Graceful shutdown
process.on("SIGINT", async () => {
  console.log("Closing database pool...");
  await pool.end();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("Closing database pool...");
  await pool.end();
  process.exit(0);
});

// ✅ Future-proof: Error monitoring
pool.on("error", (err) => {
  console.error("Unexpected database pool error:", err);
});

pool.on("connect", () => {
  console.log("✅ Database client connected");
});

pool.on("remove", () => {
  console.log("Database client removed from pool");
});

// ✅ Future-proof: Health check functie
export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    const result = await pool.query("SELECT NOW()");
    return !!result.rows[0];
  } catch (error) {
    console.error("Database health check failed:", error);
    return false;
  }
}

// ✅ Future-proof: Transaction helper
export async function withTransaction<T>(
  callback: (client: any) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
