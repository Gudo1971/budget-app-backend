const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.TS_NODE_PROJECT = path.join(__dirname, "..", "tsconfig.json");
require("ts-node/register/transpile-only");
require("tsconfig-paths/register");

const express = require("express");
const { pool } = require("../src/lib/db");
const transactionsRouter = require("../src/routes/transactions").default;

function createDatabase({ failMemory = false, merchant = "Albert Heijn" } = {}) {
  let state = {
    transaction: {
      id: 1,
      user_id: "demo-user",
      merchant,
      category_id: 1,
      subcategory_id: 7,
    },
    memory: null,
  };
  let pending;

  const client = {
    async query(sql, params = []) {
      const statement = sql.trim();
      if (statement === "BEGIN") {
        pending = structuredClone(state);
        return { rowCount: null, rows: [] };
      }
      if (statement === "COMMIT") {
        state = pending;
        pending = undefined;
        return { rowCount: null, rows: [] };
      }
      if (statement === "ROLLBACK") {
        pending = undefined;
        return { rowCount: null, rows: [] };
      }
      if (statement.startsWith("SELECT user_id, merchant FROM transactions")) {
        const tx = pending.transaction;
        return {
          rowCount: tx.id === params[0] ? 1 : 0,
          rows: tx.id === params[0] ? [tx] : [],
        };
      }
      if (statement.startsWith("SELECT 1 FROM categories")) {
        const exists = params[0] === 2 && params[1] === "demo-user";
        return { rowCount: exists ? 1 : 0, rows: exists ? [{}] : [] };
      }
      if (statement.startsWith("UPDATE transactions SET category_id")) {
        pending.transaction.category_id = params[0];
        return { rowCount: 1, rows: [] };
      }
      if (statement.startsWith("INSERT INTO merchant_memory")) {
        if (failMemory) throw new Error("Synthetic merchant memory failure");
        pending.memory = {
          user_id: params[0],
          merchant: params[1],
          category_id: params[2],
        };
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected query: ${statement}`);
    },
    release() {},
  };

  return { client, getState: () => state };
}

test("manual transaction categorization", async (t) => {
  let database = createDatabase();
  t.mock.method(pool, "connect", async () => database.client);

  const app = express();
  app.use(express.json());
  app.use("/transactions", transactionsRouter);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await pool.end();
  });

  const patch = (id, body) =>
    fetch(`http://127.0.0.1:${server.address().port}/transactions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  await t.test("saves the category and normalized merchant, preserving the subcategory", async () => {
    database = createDatabase();
    const response = await patch(1, {
      category_id: 2,
      remember_merchant: true,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      success: true,
      merchantMemoryUpdated: true,
    });
    assert.equal(database.getState().transaction.category_id, 2);
    assert.equal(database.getState().transaction.subcategory_id, 7);
    assert.deepEqual(database.getState().memory, {
      user_id: "demo-user",
      merchant: "albertheijn",
      category_id: 2,
    });
  });

  await t.test("keeps the existing PATCH behavior without remembering a merchant", async () => {
    database = createDatabase();
    const response = await patch(1, { category_id: "2" });
    assert.equal(response.status, 200);
    assert.equal(database.getState().transaction.category_id, 2);
    assert.equal(database.getState().memory, null);
  });

  await t.test("does not remember an unknown merchant", async () => {
    database = createDatabase({ merchant: "onbekend" });
    const response = await patch(1, {
      category_id: 2,
      remember_merchant: true,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).merchantMemoryUpdated, false);
    assert.equal(database.getState().memory, null);
  });

  await t.test("rejects missing transactions and invalid categories", async () => {
    database = createDatabase();
    assert.equal((await patch(99, { category_id: 2 })).status, 404);
    assert.equal((await patch(1, { category_id: 3 })).status, 400);
    assert.equal((await patch(1, { category_id: 0 })).status, 400);
    assert.equal(database.getState().transaction.category_id, 1);
  });

  await t.test("rolls back the category if merchant memory fails", async () => {
    database = createDatabase({ failMemory: true });
    const response = await patch(1, {
      category_id: 2,
      remember_merchant: true,
    });
    assert.equal(response.status, 500);
    assert.equal(database.getState().transaction.category_id, 1);
    assert.equal(database.getState().memory, null);
  });
});
