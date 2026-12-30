const { Client } = require("pg");

require("ts-node/register");

const { savingsMigrationSql } = require("../../src/lib/savingsMigrationSql.ts");

const EXPECTED_DATABASE = "budget_app";
const EXPECTED_USER = "budget_app";
const EXPECTED_HOST = "127.0.0.1";
const EXPECTED_PORT = 5432;
require("dotenv").config({
  path: require("path").resolve(__dirname, "../../../.env"),
});
async function main() {
  const client = new Client({
    host: EXPECTED_HOST,
    port: EXPECTED_PORT,
    database: EXPECTED_DATABASE,
    user: EXPECTED_USER,
    password: process.env.BUDGET_DB_PASSWORD,
    ssl: false,
    connectionTimeoutMillis: 3000,
  });
  let transactionStarted = false;
  try {
    await client.connect();

    const identity = await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS user_name,
        inet_server_port() AS server_port
    `);

    const row = identity.rows[0];

    if (
      row.database_name !== EXPECTED_DATABASE ||
      row.user_name !== EXPECTED_USER ||
      row.server_port !== 5432
    ) {
      throw new Error("Unexpected database identity");
    }

    console.log("✅ Local database identity verified");

    await client.query("BEGIN");
    transactionStarted = true;

    const existing = await client.query(
      "SELECT version FROM schema_migrations WHERE version = $1",
      [3],
    );

    if (existing.rows.length > 0) {
      console.log("Migration 3 already applied");
      await client.query("ROLLBACK");
      return;
    }

    await client.query(savingsMigrationSql);

    await client.query(
      `INSERT INTO schema_migrations (version, name)
       VALUES ($1, $2)`,
      [3, "create_savings_module_schema"],
    );

    await client.query("COMMIT");

    console.log("✅ Migration 3 applied successfully");
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Rollback failed:", rollbackError);
      }
    }

    console.error("❌ Migration failed:", error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main();
