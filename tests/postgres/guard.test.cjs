const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const {
  LOCAL_TEST_DATABASE_URL,
  assertLocalTestUrl,
  assertLocalTestIdentity,
  connectLocalTestDatabase,
} = require("./test-db.cjs");

test("only the exact local test URL is accepted", () => {
  assert.doesNotThrow(() => assertLocalTestUrl(LOCAL_TEST_DATABASE_URL));
  for (const value of [
    undefined,
    "",
    "postgresql://other-user:other-password@example.invalid:5432/production",
    LOCAL_TEST_DATABASE_URL.replace("127.0.0.1", "localhost"),
    LOCAL_TEST_DATABASE_URL.replace("55432", "5432"),
    LOCAL_TEST_DATABASE_URL.replace("budget_app_isolated_test", "postgres"),
    `${LOCAL_TEST_DATABASE_URL}?host=example.invalid`,
  ]) {
    assert.throws(() => assertLocalTestUrl(value), /exact local/);
  }
});

test("the server identity must match the dedicated test instance", () => {
  const identity = {
    database_name: "budget_app_isolated_test",
    user_name: "budget_test_user",
    test_marker: "budget_app_local_test",
    server_port: 5432,
  };
  assert.doesNotThrow(() => assertLocalTestIdentity([identity]));
  assert.throws(() => assertLocalTestIdentity([]), /not the isolated/);
  for (const [field, value] of [
    ["database_name", "postgres"],
    ["user_name", "postgres"],
    ["test_marker", null],
    ["server_port", 5433],
  ]) {
    assert.throws(
      () => assertLocalTestIdentity([{ ...identity, [field]: value }]),
      /not the isolated/,
    );
  }
});

test("a non-test DATABASE_URL is rejected before connecting", async (t) => {
  const previous = process.env.DATABASE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  process.env.DATABASE_URL = "postgresql://example.invalid/production";
  let connectCalled = false;
  t.mock.method(Client.prototype, "connect", async () => {
    connectCalled = true;
  });
  await assert.rejects(connectLocalTestDatabase(), /exact local/);
  assert.equal(connectCalled, false);
});

test("an incorrect server identity closes the connection before use", async (t) => {
  const previousUrl = process.env.DATABASE_URL;
  const previousOptions = process.env.PGOPTIONS;
  t.after(() => {
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousOptions === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = previousOptions;
  });
  process.env.DATABASE_URL = LOCAL_TEST_DATABASE_URL;
  process.env.PGOPTIONS = "-c budget_app.test_instance=budget_app_local_test";

  let closed = false;
  let queries = 0;
  t.mock.method(Client.prototype, "connect", async function () {
    assert.equal(this.host, "127.0.0.1");
    assert.equal(this.port, 55432);
    assert.equal(this.connectionParameters.options, "-c application_name=budget_app_local_test");
  });
  t.mock.method(Client.prototype, "query", async () => {
    queries++;
    return { rows: [{ database_name: "wrong_database" }] };
  });
  t.mock.method(Client.prototype, "end", async () => {
    closed = true;
  });

  await assert.rejects(connectLocalTestDatabase(), /not the isolated/);
  assert.equal(queries, 1);
  assert.equal(closed, true);
});

test("a connection is returned only after the test identity is verified", async (t) => {
  const previous = process.env.DATABASE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  process.env.DATABASE_URL = LOCAL_TEST_DATABASE_URL;
  const calls = [];
  t.mock.method(Client.prototype, "connect", async () => {
    calls.push("connect");
  });
  t.mock.method(Client.prototype, "query", async (sql) => {
    calls.push("identity");
    assert.match(sql, /current_setting\('budget_app\.test_instance', true\)/);
    return {
      rows: [{
        database_name: "budget_app_isolated_test",
        user_name: "budget_test_user",
        test_marker: "budget_app_local_test",
        server_port: 5432,
      }],
    };
  });
  t.mock.method(Client.prototype, "end", async () => {
    calls.push("close");
  });

  const client = await connectLocalTestDatabase();
  assert.deepEqual(calls, ["connect", "identity"]);
  await client.end();
  assert.deepEqual(calls, ["connect", "identity", "close"]);
});
