const test = require("node:test");
const assert = require("node:assert/strict");
const { connectLocalTestDatabase } = require("./test-db.cjs");

test("connects to the isolated local PostgreSQL test database", async () => {
  const client = await connectLocalTestDatabase();
  try {
    const result = await client.query("SELECT 1 AS value");
    assert.equal(result.rows[0].value, 1);
  } finally {
    await client.end();
  }
});
