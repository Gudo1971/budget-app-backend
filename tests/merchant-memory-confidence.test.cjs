const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.TS_NODE_PROJECT = path.join(__dirname, "..", "tsconfig.json");
require("ts-node/register/transpile-only");
require("tsconfig-paths/register");

const { Client } = require("pg");
const { pool } = require("../src/lib/db");
const {
  getCategoryForMerchant,
  upsertMerchantMemory,
} = require("../src/services/merchantMemory/service/merchantMemory.service");

test(
  "merchant confidence uses numeric, atomic updates",
  { skip: !process.env.MERCHANT_MEMORY_TEST_DATABASE_URL },
  async (t) => {
    const client = new Client({
      connectionString: process.env.MERCHANT_MEMORY_TEST_DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      family: 4,
    });
    await client.connect();
    t.after(async () => {
      await client.end();
      await pool.end();
    });
    await client.query(`
      CREATE TEMP TABLE merchant_memory (
        user_id TEXT NOT NULL,
        merchant TEXT NOT NULL,
        category_id INTEGER NOT NULL,
        confidence NUMERIC NOT NULL,
        PRIMARY KEY (user_id, merchant)
      )
    `);
    let queries = Promise.resolve();
    t.mock.method(pool, "query", (...args) => {
      const result = queries.then(() => client.query(...args));
      queries = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    });

    await upsertMerchantMemory("test-user", "Test synthetic", 1);
    assert.deepEqual(await getCategoryForMerchant("test-user", "Test synthetic"), {
      category_id: 1,
      confidence: 1,
    });

    await client.query(
      "UPDATE merchant_memory SET confidence = 0.2 WHERE user_id = 'test-user'",
    );
    await Promise.all(
      Array.from({ length: 5 }, () =>
        upsertMerchantMemory("test-user", "Test synthetic", 1),
      ),
    );
    assert.equal(
      (await getCategoryForMerchant("test-user", "Test synthetic")).confidence,
      0.7,
    );

    await upsertMerchantMemory("test-user", "Test synthetic", 2);
    assert.deepEqual(await getCategoryForMerchant("test-user", "Test synthetic"), {
      category_id: 2,
      confidence: 0.4,
    });

    await client.query(
      "UPDATE merchant_memory SET confidence = 'NaN' WHERE user_id = 'test-user'",
    );
    await upsertMerchantMemory("test-user", "Test synthetic", 2);
    assert.deepEqual(await getCategoryForMerchant("test-user", "Test synthetic"), {
      category_id: 2,
      confidence: 0.5,
    });
  },
);
