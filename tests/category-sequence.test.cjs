const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.TS_NODE_PROJECT = path.join(__dirname, "..", "tsconfig.json");
require("ts-node/register/transpile-only");
require("tsconfig-paths/register");

const express = require("express");
const { Client } = require("pg");
const { pool } = require("../src/lib/db");
const categoriesRouter = require("../src/routes/categories").default;
const { importCategoriesCsv } = require("../src/scripts/import-categories");

test(
  "imported category IDs do not conflict with newly created categories",
  { skip: !process.env.CATEGORY_SEQUENCE_TEST_DATABASE_URL },
  async (t) => {
    const client = new Client({
      connectionString: process.env.CATEGORY_SEQUENCE_TEST_DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      family: 4,
    });
    await client.connect();
    t.after(async () => {
      await client.end();
      await pool.end();
    });

    await client.query(`
      CREATE TEMP TABLE categories (
        id SERIAL PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('variable', 'fixed')),
        color TEXT
      )
    `);

    t.mock.method(pool, "query", (...args) => client.query(...args));
    t.mock.method(pool, "connect", async () => ({
      query: (...args) => client.query(...args),
      release() {},
    }));

    const app = express();
    app.use(express.json());
    app.use("/categories", categoriesRouter);
    const server = await new Promise((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    t.after(() => new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    ));

    const createCategory = () =>
      fetch(`http://127.0.0.1:${server.address().port}/categories`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "demo-user", name: "Nieuwe categorie" }),
      });
    const csv = path.join(__dirname, "..", "src", "data", "categories.csv");

    await importCategoriesCsv(csv);
    let response = await createCategory();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, 14);

    await client.query("TRUNCATE pg_temp.categories");
    await client.query("SELECT setval('pg_temp.categories_id_seq', 100, true)");
    await importCategoriesCsv(csv);
    response = await createCategory();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, 101);
  },
);
