const { randomUUID } = require("node:crypto");
const { connectLocalTestDatabase } = require("./test-db.cjs");

async function configureConnection(client, schema) {
  await client.query("SET statement_timeout = '5s'");
  await client.query("SET lock_timeout = '3s'");
  await client.query("SET idle_in_transaction_session_timeout = '15s'");
  await client.query("SELECT set_config('search_path', $1, false)", [
    `pg_catalog, ${schema}`,
  ]);
}

async function createBudgetTestDatabase() {
  const schema = `budget_test_${randomUUID().replace(/-/g, "")}`;
  const control = await connectLocalTestDatabase();
  const clients = new Set();
  const closingClients = [];
  const pendingConnections = new Set();
  let closed = false;

  try {
    await configureConnection(control, schema);
    await control.query("BEGIN");
    try {
      await control.query(`CREATE SCHEMA "${schema}"`);
      await control.query(`
        CREATE TABLE "${schema}".categories (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('variable', 'fixed')),
          user_id TEXT NOT NULL,
          color TEXT
        );
        CREATE TABLE "${schema}".budgets (
          id SERIAL PRIMARY KEY,
          month TEXT NOT NULL UNIQUE,
          total_budget NUMERIC NOT NULL,
          remaining NUMERIC DEFAULT 0
        );
        CREATE TABLE "${schema}".sub_budgets (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          month TEXT NOT NULL,
          category_id INTEGER NOT NULL REFERENCES "${schema}".categories(id) ON DELETE CASCADE,
          amount NUMERIC NOT NULL DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE (user_id, month, category_id)
        )
      `);
      await control.query("COMMIT");
    } catch (error) {
      try {
        await control.query("ROLLBACK");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Budget test schema setup failed");
      }
      throw error;
    }
  } catch (error) {
    try {
      await control.end();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Budget test setup cleanup failed");
    }
    throw error;
  }

  async function openConnection() {
    if (closed) throw new Error("Budget test database is closed");
    const client = await connectLocalTestDatabase();
    try {
      await configureConnection(client, schema);
      if (closed) throw new Error("Budget test database is closed");
    } catch (error) {
      try {
        await client.end();
      } catch (closeError) {
        throw new AggregateError([error, closeError], "Budget test connection cleanup failed");
      }
      throw error;
    }

    clients.add(client);
    client.release = () => {
      if (!clients.delete(client)) {
        throw new Error("Budget test connection already released");
      }
      closingClients.push(client.end().then(
        () => null,
        (error) => error,
      ));
    };
    return client;
  }

  function connect() {
    if (closed) return Promise.reject(new Error("Budget test database is closed"));
    const pending = openConnection();
    pendingConnections.add(pending);
    pending.then(
      () => pendingConnections.delete(pending),
      () => pendingConnections.delete(pending),
    );
    return pending;
  }

  async function close() {
    if (closed) throw new Error("Budget test database already closed");
    closed = true;
    await Promise.allSettled(pendingConnections);
    for (const client of clients) client.release();

    const results = await Promise.allSettled(closingClients);
    const errors = results
      .map((result) => result.status === "rejected" ? result.reason : result.value)
      .filter((error) => error !== null);
    try {
      await control.query("BEGIN");
      await control.query(`
        DROP TABLE "${schema}".sub_budgets, "${schema}".budgets, "${schema}".categories;
        DROP SCHEMA "${schema}"
      `);
      await control.query("COMMIT");
    } catch (error) {
      errors.push(error);
      try {
        await control.query("ROLLBACK");
      } catch (rollbackError) {
        errors.push(rollbackError);
      }
    }
    try {
      await control.end();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, "Budget test cleanup failed");
  }

  return {
    schema,
    query: control.query.bind(control),
    connect,
    close,
  };
}

module.exports = { createBudgetTestDatabase };
