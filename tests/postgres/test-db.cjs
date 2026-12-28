const { Client } = require("pg");

const LOCAL_TEST_DATABASE_URL =
  "postgresql://budget_test_user:budget_local_test_only@127.0.0.1:55432/budget_app_isolated_test";

function assertLocalTestUrl(value) {
  if (value !== LOCAL_TEST_DATABASE_URL) {
    throw new Error("DATABASE_URL must be the exact local Budget App test URL");
  }
}

function assertLocalTestIdentity(rows) {
  const identity = rows.length === 1 ? rows[0] : null;
  if (
    !identity ||
    identity.database_name !== "budget_app_isolated_test" ||
    identity.user_name !== "budget_test_user" ||
    identity.test_marker !== "budget_app_local_test" ||
    identity.server_port !== 5432
  ) {
    throw new Error("The connected server is not the isolated Budget App test database");
  }
}

async function connectLocalTestDatabase() {
  assertLocalTestUrl(process.env.DATABASE_URL);
  const client = new Client({
    connectionString: LOCAL_TEST_DATABASE_URL,
    ssl: false,
    connectionTimeoutMillis: 3000,
    options: "-c application_name=budget_app_local_test",
  });

  try {
    await client.connect();
    const result = await client.query(`
      SELECT current_database() AS database_name,
             current_user AS user_name,
             current_setting('budget_app.test_instance', true) AS test_marker,
             inet_server_port() AS server_port
    `);
    assertLocalTestIdentity(result.rows);
    return client;
  } catch (error) {
    await client.end();
    throw error;
  }
}

module.exports = {
  LOCAL_TEST_DATABASE_URL,
  assertLocalTestUrl,
  assertLocalTestIdentity,
  connectLocalTestDatabase,
};
