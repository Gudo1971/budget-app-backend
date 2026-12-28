const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { assertLocalTestUrl } = require("./test-db.cjs");
const { createBudgetTestDatabase } = require("./budget-test-db.cjs");

assertLocalTestUrl(process.env.DATABASE_URL);
process.env.TS_NODE_PROJECT = path.join(__dirname, "..", "..", "tsconfig.json");
require("ts-node/register/transpile-only");
require("tsconfig-paths/register");

const express = require("express");
const { pool } = require("../../src/lib/db");
const budgetRouter = require("../../src/routes/budget").default;
const { subBudgetRouter } = require("../../src/routes/subBudgetRouter");

const USER = "budget-concurrency-test";
const MONTH = "2151-01";
const NEXT_MONTH = "2151-02";
const WAIT_MS = 2000;

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(check, message) {
  const deadline = Date.now() + WAIT_MS;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(message);
}

function holdNextLock(context) {
  const acquired = deferred();
  const released = deferred();
  const hold = { acquired, released };
  context.holds.push(hold);
  return hold;
}

function settle(promise) {
  return promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
}

function responses(results) {
  return results.map((result) => {
    if (result.error) throw result.error;
    return result.value;
  });
}

async function lockWait(context, holdingPid, waitingPid) {
  assert.notEqual(holdingPid, waitingPid, "Transactions must use separate connections");
  await waitFor(async () => {
    const result = await context.db.query(
      `SELECT pid, state, xact_start IS NOT NULL AS in_transaction,
              wait_event_type, pg_blocking_pids(pid) AS blockers
       FROM pg_stat_activity
       WHERE pid = ANY($1::int[])`,
      [[holdingPid, waitingPid]],
    );
    const holder = result.rows.find((row) => row.pid === holdingPid);
    const waiter = result.rows.find((row) => row.pid === waitingPid);
    return holder?.in_transaction && waiter?.in_transaction &&
      waiter.wait_event_type === "Lock" && waiter.blockers.includes(holdingPid);
  }, `Connection ${waitingPid} did not wait for transaction ${holdingPid}`);
}

async function connectionAfter(context, count) {
  return waitFor(
    () => context.connections[count],
    "A separate PostgreSQL connection was not established",
  );
}

async function contended(context, firstRequest, otherRequests) {
  const hold = holdNextLock(context);
  const pending = [settle(firstRequest())];
  let results;
  try {
    const firstPid = await within(hold.acquired.promise, WAIT_MS, "First transaction did not acquire its lock");
    for (const request of otherRequests) {
      const count = context.connections.length;
      pending.push(settle(request()));
      const otherPid = await connectionAfter(context, count);
      await lockWait(context, firstPid, otherPid);
    }
  } finally {
    hold.released.resolve();
    results = await Promise.all(pending);
  }
  return responses(results);
}

async function state(db, month = MONTH) {
  const result = await db.query(
    `SELECT b.total_budget::text AS budget,
            COALESCE(SUM(s.amount), 0)::text AS allocated,
            COUNT(s.id)::int AS allocations
     FROM budgets b LEFT JOIN sub_budgets s ON s.month = b.month
     WHERE b.month = $1
     GROUP BY b.id`,
    [month],
  );
  assert.equal(result.rowCount, 1, `Expected a budget for ${month}`);
  return result.rows[0];
}

async function seed(context, budget = 100, allocation = null) {
  await context.db.query(
    `INSERT INTO categories (id, name, type, user_id)
     VALUES (1, 'First', 'variable', $1),
            (2, 'Second', 'variable', $1),
            (3, 'Third', 'variable', $1)`,
    [USER],
  );
  if (budget !== null) {
    await context.db.query(
      "INSERT INTO budgets (month, total_budget, remaining) VALUES ($1, $2, $2)",
      [MONTH, budget],
    );
  }
  if (allocation !== null) {
    const result = await context.db.query(
      `INSERT INTO sub_budgets (user_id, month, category_id, amount)
       VALUES ($1, $2, 1, $3) RETURNING id`,
      [USER, MONTH, allocation],
    );
    return result.rows[0].id;
  }
}

test("budget concurrency with isolated PostgreSQL", { timeout: 120000 }, async (t) => {
  let context;

  t.mock.method(pool, "connect", async () => {
    if (!context) throw new Error("No isolated budget test database is active");
    const current = context;
    const client = await current.db.connect();
    current.connections.push(client.processID);
    const query = client.query.bind(client);
    let failBudgetWrite = current.failNextBudgetWrite;
    current.failNextBudgetWrite = false;

    client.query = async (sql, params) => {
      const isLock = typeof sql === "string" &&
        /^\s*SELECT pg_advisory_xact_lock\(/i.test(sql);
      const hold = isLock ? current.holds.shift() : undefined;
      const result = await query(sql, params);
      if (hold) {
        hold.acquired.resolve(client.processID);
        await hold.released.promise;
      }
      if (failBudgetWrite && typeof sql === "string" &&
          /^\s*INSERT INTO budgets\b/i.test(sql)) {
        failBudgetWrite = false;
        await query("SELECT 1 / 0");
      }
      return result;
    };
    return client;
  });
  t.mock.method(pool, "query", () => {
    throw new Error("Unexpected query outside a guarded test connection");
  });

  const app = express();
  app.use(express.json());
  app.use("/api/budget", budgetRouter);
  app.use("/api/sub-budgets", subBudgetRouter);
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await pool.end();
  });

  async function request(method, endpoint, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    await response.text();
    return response.status;
  }

  const createSub = (amount, categoryId, month = MONTH) =>
    request("POST", "/api/sub-budgets", {
      user_id: USER, month, category_id: categoryId, amount,
    });
  const updateSub = (id, amount) =>
    request("PUT", `/api/sub-budgets/${id}`, {
      user_id: USER, category_id: 1, amount,
    });
  const updateBudget = (amount, month = MONTH) =>
    request("PUT", `/api/budget/${month}`, {
      total_budget: amount, remaining: amount,
    });
  const createBudget = (amount) =>
    request("POST", "/api/budget", {
      month: MONTH, total_budget: amount, remaining: amount,
    });
  const copy = (from, to) => request("POST", `/api/budget/copy/${from}/${to}`, {});

  async function scenario(subtest, run) {
    const db = await createBudgetTestDatabase();
    context = { db, connections: [], holds: [], failNextBudgetWrite: false };
    const current = context;
    subtest.after(async () => {
      context = undefined;
      await db.close();
    });
    await run(current);
  }

  await t.test("competing allocations cannot exceed the monthly budget", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current);
      const statuses = await contended(current, () => createSub(60, 1), [
        () => createSub(60, 2),
      ]);
      assert.deepEqual(statuses, [200, 409]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "60", allocations: 1 });
    });
  });

  await t.test("an allocation prevents a conflicting budget reduction", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current, 100, 40);
      const statuses = await contended(current, () => createSub(40, 2), [
        () => updateBudget(60),
      ]);
      assert.deepEqual(statuses, [200, 409]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "80", allocations: 2 });
    });
  });

  await t.test("a budget reduction prevents a conflicting allocation", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current, 100, 40);
      const statuses = await contended(current, () => updateBudget(60), [
        () => createSub(40, 2),
      ]);
      assert.deepEqual(statuses, [200, 409]);
      assert.deepEqual(await state(current.db), { budget: "60", allocated: "40", allocations: 1 });
    });
  });

  await t.test("an allocation and an edit cannot jointly exceed the budget", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      const id = await seed(current, 100, 40);
      const statuses = await contended(current, () => createSub(40, 2), [
        () => updateSub(id, 70),
      ]);
      assert.deepEqual(statuses, [200, 409]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "80", allocations: 2 });
      const row = await current.db.query("SELECT amount::text FROM sub_budgets WHERE id = $1", [id]);
      assert.equal(row.rows[0].amount, "40");
    });
  });

  await t.test("zero allocations and a first budget serialize for an absent month", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current, null);
      const statuses = await contended(current, () => createSub(0, 1), [
        () => createBudget(0),
        () => createSub(0, 2),
      ]);
      assert.deepEqual(statuses, [200, 200, 200]);
      assert.deepEqual(await state(current.db), { budget: "0", allocated: "0", allocations: 2 });
    });
  });

  await t.test("different months can hold their locks concurrently", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current);
      await current.db.query(
        "INSERT INTO budgets (month, total_budget, remaining) VALUES ($1, 100, 100)",
        [NEXT_MONTH],
      );
      const firstHold = holdNextLock(current);
      const pending = [settle(createSub(60, 1))];
      let secondHold;
      let results;
      try {
        const firstPid = await within(firstHold.acquired.promise, WAIT_MS, "First month lock was not acquired");
        secondHold = holdNextLock(current);
        pending.push(settle(createSub(70, 2, NEXT_MONTH)));
        const secondPid = await within(secondHold.acquired.promise, WAIT_MS, "Second month lock was not acquired concurrently");
        assert.notEqual(firstPid, secondPid);
        const active = await current.db.query(
          `SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE pid = ANY($1::int[]) AND xact_start IS NOT NULL`,
          [[firstPid, secondPid]],
        );
        assert.equal(active.rows[0].count, 2);
      } finally {
        firstHold.released.resolve();
        if (secondHold) secondHold.released.resolve();
        results = await Promise.all(pending);
      }
      assert.deepEqual(responses(results), [200, 200]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "60", allocations: 1 });
      assert.deepEqual(await state(current.db, NEXT_MONTH), { budget: "100", allocated: "70", allocations: 1 });
    });
  });

  await t.test("opposite copies complete without deadlock", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current);
      await current.db.query(
        "INSERT INTO budgets (month, total_budget, remaining) VALUES ($1, 200, 200)",
        [NEXT_MONTH],
      );
      const statuses = await contended(current, () => copy(MONTH, NEXT_MONTH), [
        () => copy(NEXT_MONTH, MONTH),
      ]);
      assert.deepEqual(statuses, [200, 200]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "0", allocations: 0 });
      assert.deepEqual(await state(current.db, NEXT_MONTH), { budget: "100", allocated: "0", allocations: 0 });
    });
  });

  await t.test("a failed write rolls back and releases its month lock", { timeout: 20000 }, async (st) => {
    await scenario(st, async (current) => {
      await seed(current, 100, 40);
      current.failNextBudgetWrite = true;
      const statuses = await contended(current, () => updateBudget(200), [
        () => createSub(70, 2),
      ]);
      assert.deepEqual(statuses, [500, 409]);
      assert.deepEqual(await state(current.db), { budget: "100", allocated: "40", allocations: 1 });
    });
  });
});
