const { test } = require("node:test");
const assert = require("node:assert/strict");

require("ts-node/register");

const { savingsMigrationSql } = require("../../src/lib/savingsMigrationSql.ts");
const { connectLocalTestDatabase } = require("./test-db.cjs");

test("Migration 3 creates the savings tables", async () => {
  const client = await connectLocalTestDatabase();

  try {
    await client.query("BEGIN");

    await client.query(savingsMigrationSql);

    const result = await client.query(`
  SELECT table_name
  FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN (
      'savings_reservations',
      'savings_movements',
      'savings_bank_allocations',
      'savings_allocation_history'
    )
`);

    assert.equal(result.rows.length, 4);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
});
