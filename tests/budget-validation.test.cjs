const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

process.env.DATABASE_URL = "postgresql://127.0.0.1:1/isolated-test";
process.env.TS_NODE_PROJECT = path.join(__dirname, "..", "tsconfig.json");
require("ts-node/register/transpile-only");
require("tsconfig-paths/register");

const express = require("express");
const { pool } = require("../src/lib/db");
const budgetRouter = require("../src/routes/budget").default;
const { subBudgetRouter } = require("../src/routes/subBudgetRouter");

const MONTH = "2026-11";
const USER = "demo-user";

function numeric(value) {
  const text = String(value).trim();
  if (
    value == null ||
    (typeof value !== "string" && typeof value !== "number") ||
    !/^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|NaN|[+-]?Infinity)$/i.test(text)
  ) {
    throw new Error("Synthetic PostgreSQL invalid numeric value");
  }
  return text;
}

function cents(value) {
  const text = numeric(value);
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) throw new Error("Non-finite test amount");
  const digits = BigInt((match[2] || "0") + (match[3] || ""));
  const places = 2 + Number(match[4] || 0) - (match[3] || "").length;
  const factor = 10n ** BigInt(Math.abs(places));
  if (places < 0 && digits % factor !== 0n) throw new Error("Fractional test cent");
  const amount = places >= 0 ? digits * factor : digits / factor;
  return match[1] === "-" ? -amount : amount;
}

function decimal(amount) {
  const negative = amount < 0n;
  const absolute = negative ? -amount : amount;
  const fraction = String(absolute % 100n).padStart(2, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${absolute / 100n}${fraction ? `.${fraction}` : ""}`;
}

function createDatabase({
  budget,
  budgetMonth = MONTH,
  remaining = 0,
  sourceBudget,
  subBudgets = [],
  transactions = [],
  rollovers = {},
  failOn,
} = {}) {
  const budgets = new Map();
  if (budget !== undefined) {
    budgets.set(budgetMonth, {
      id: 1,
      month: budgetMonth,
      total_budget: numeric(budget),
      remaining: numeric(remaining),
    });
  }
  if (sourceBudget !== undefined) {
    budgets.set("2026-10", {
      id: budgets.size + 1,
      month: "2026-10",
      total_budget: numeric(sourceBudget),
      remaining: "0",
    });
  }
  const rows = subBudgets.map((item, index) => ({
    id: index + 1,
    user_id: item.user_id ?? USER,
    month: item.month ?? MONTH,
    category_id: item.category_id,
    amount: numeric(item.amount),
  }));
  const savings = [];
  const harnessErrors = [];
  const lockEvents = [];
  const lockTails = new Map();
  let state = {
    budgets, rows, savings,
    transactions: structuredClone(transactions),
    rollovers: new Map(Object.entries(rollovers)),
  };
  let nextSubBudgetId = rows.length + 1;
  let nextBudgetId = budgets.size + 1;

  function snapshot() {
    return structuredClone({
      budgets: Array.from(state.budgets.values()),
      subBudgets: state.rows,
      savings: state.savings,
      transactions: state.transactions,
      rollovers: Object.fromEntries(state.rollovers),
    });
  }

  function merge(base, changed) {
    for (const month of new Set([...base.budgets.keys(), ...changed.budgets.keys()])) {
      const before = base.budgets.get(month);
      const after = changed.budgets.get(month);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      if (after) state.budgets.set(month, structuredClone(after));
      else state.budgets.delete(month);
    }
    const beforeRows = new Map(base.rows.map((row) => [row.id, row]));
    const afterRows = new Map(changed.rows.map((row) => [row.id, row]));
    for (const id of new Set([...beforeRows.keys(), ...afterRows.keys()])) {
      const before = beforeRows.get(id);
      const after = afterRows.get(id);
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      const index = state.rows.findIndex((row) => row.id === id);
      if (index >= 0) state.rows.splice(index, 1);
      if (after) state.rows.push(structuredClone(after));
    }
    state.rows.sort((a, b) => a.id - b.id);
    state.savings.push(...structuredClone(changed.savings.slice(base.savings.length)));
    for (const [month, amount] of changed.rollovers) {
      if (base.rollovers.get(month) !== amount) state.rollovers.set(month, amount);
    }
    for (const transaction of changed.transactions) {
      const before = base.transactions.find((item) => item.id === transaction.id);
      if (JSON.stringify(before) === JSON.stringify(transaction)) continue;
      const index = state.transactions.findIndex((item) => item.id === transaction.id);
      if (index >= 0) state.transactions[index] = structuredClone(transaction);
    }
  }

  async function acquire(key) {
    const previous = lockTails.get(key) ?? Promise.resolve();
    let unlock;
    const finished = new Promise((resolve) => { unlock = resolve; });
    const tail = previous.then(() => finished);
    lockTails.set(key, tail);
    await previous;
    return () => {
      unlock();
      if (lockTails.get(key) === tail) lockTails.delete(key);
    };
  }

  async function execute(statement, params, data) {
    const { budgets, rows, savings, transactions } = data;
    if (failOn && statement.startsWith(failOn)) {
      throw new Error("Synthetic database failure");
    }

    if (statement.startsWith("SELECT $2::numeric::text NOT IN")) {
      const [month, amount, increment] = params;
      const total = rows.filter((row) => row.month === month)
        .reduce((sum, row) => sum + cents(row.amount), 0n);
      const limit = cents(amount) + (increment ? cents(budgets.get(month)?.total_budget ?? 0) : 0n);
      return { rows: [{ within_limit: total <= limit }], rowCount: 1 };
    }

    if (statement.startsWith("SELECT (EXISTS (SELECT 1 FROM budgets")) {
      const [month, amount, excludedId] = params;
      const total = rows
        .filter((row) => row.month === month && row.id !== Number(excludedId))
        .reduce((sum, row) => sum + cents(row.amount), 0n);
      const budget = budgets.get(month);
      return {
        rows: [{
          within_limit: (Boolean(budget) || cents(amount) === 0n) &&
            total + cents(amount) <= cents(budget?.total_budget ?? 0),
        }],
        rowCount: 1,
      };
    }

    if (statement.startsWith("SELECT id, month, category_id FROM sub_budgets WHERE id =")) {
      const row = rows.find((item) =>
        item.id === Number(params[0]) && item.user_id === params[1]
      );
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }

    if (statement.startsWith("INSERT INTO sub_budgets ")) {
      const [user_id, month, category_id, amount] = params;
      const parsedAmount = numeric(amount);
      if (rows.some((row) =>
        row.user_id === user_id &&
        row.month === month &&
        row.category_id === category_id
      )) {
        throw new Error("Synthetic PostgreSQL unique constraint violation");
      }
      const row = {
        id: nextSubBudgetId++,
        user_id,
        month,
        category_id,
        amount: parsedAmount,
      };
      rows.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    if (statement.startsWith("UPDATE sub_budgets ")) {
      const [amount, category_id, id, user_id] = params;
      const parsedAmount = numeric(amount);
      const row = rows.find((item) =>
        item.id === Number(id) && item.user_id === user_id
      );
      if (row) Object.assign(row, { amount: parsedAmount, category_id });
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (statement.startsWith("DELETE FROM sub_budgets ")) {
      const index = rows.findIndex((item) =>
        item.id === Number(params[0]) && item.user_id === params[1]
      );
      if (index >= 0) rows.splice(index, 1);
      return { rows: [], rowCount: index >= 0 ? 1 : 0 };
    }

    if (statement.startsWith("INSERT INTO budgets ")) {
      if (statement.includes("VALUES ($1, 0, 0)")) {
        const [month] = params;
        if (!budgets.has(month)) {
          budgets.set(month, {
            id: nextBudgetId++, month, total_budget: "0", remaining: "0",
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (statement.includes("VALUES ($1, $2, $2)")) {
        const [month, amount] = params;
        const existing = budgets.get(month);
        budgets.set(month, {
          id: existing?.id ?? nextBudgetId++,
          month,
          total_budget: decimal(cents(existing?.total_budget ?? 0) + cents(amount)),
          remaining: decimal(cents(existing?.remaining ?? 0) + cents(amount)),
        });
        return { rows: [], rowCount: 1 };
      }
      const [month, amount, remaining] = params;
      if (month == null) throw new Error("Synthetic PostgreSQL NOT NULL violation");
      const existing = budgets.get(month);
      budgets.set(month, {
        id: existing?.id ?? nextBudgetId++,
        month,
        total_budget: numeric(amount),
        remaining: remaining == null ? null : numeric(remaining),
      });
      return { rows: [], rowCount: 1 };
    }

    if (statement.startsWith("UPDATE budgets SET remaining = 0 WHERE month =")) {
      const row = budgets.get(params[0]);
      if (row) row.remaining = "0";
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (statement.startsWith("UPDATE budgets SET total_budget = total_budget +")) {
      const row = budgets.get(params[1]);
      if (row) {
        row.total_budget = decimal(cents(row.total_budget) + cents(params[0]));
        row.remaining = decimal(cents(row.remaining) + cents(params[0]));
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (statement.startsWith("SELECT amount FROM rollovers WHERE month =")) {
      const amount = data.rollovers.get(params[0]);
      return { rows: amount === undefined ? [] : [{ amount }], rowCount: amount === undefined ? 0 : 1 };
    }
    if (statement.startsWith("INSERT INTO rollovers ")) {
      const [month, amount] = params;
      if (data.rollovers.has(month)) {
        throw new Error("Synthetic PostgreSQL unique constraint violation");
      }
      data.rollovers.set(month, numeric(amount));
      return { rows: [], rowCount: 1 };
    }

    if (statement.startsWith("SELECT 1 FROM savings WHERE source_month =")) {
      const found = savings.filter((item) => item.source_month === params[0]);
      return { rows: structuredClone(found), rowCount: found.length };
    }
    if (statement.startsWith("SELECT COALESCE(SUM(-amount), 0) AS expenses FROM transactions")) {
      const total = transactions
        .filter((item) => item.amount < 0 && item.transaction_date?.startsWith(params[0]))
        .reduce((sum, item) => sum - cents(item.amount), 0n);
      return { rows: [{ expenses: decimal(total) }], rowCount: 1 };
    }

    if (statement.startsWith("INSERT INTO savings ")) {
      const [month, amount, source_month] = params;
      savings.push({ month, amount: numeric(amount), source_month });
      return { rows: [], rowCount: 1 };
    }

    if (
      statement.startsWith("SELECT id, month, total_budget, remaining FROM budgets WHERE month =")
    ) {
      const row = budgets.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (statement.startsWith("SELECT total_budget, remaining FROM budgets WHERE month =")) {
      const row = budgets.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (
      statement.startsWith("SELECT * FROM budgets WHERE month =") ||
      statement.startsWith("SELECT month, total_budget, remaining FROM budgets WHERE month =")
    ) {
      const row = budgets.get(params[0]);
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (statement.startsWith("SELECT id, category_id, amount FROM sub_budgets WHERE month =")) {
      const selected = rows.filter((row) => row.month === params[0]);
      return { rows: structuredClone(selected), rowCount: selected.length };
    }
    if (statement.startsWith("SELECT sb.*, c.name AS category_name")) {
      const selected = rows
        .filter((row) => row.month === params[0] && row.user_id === params[1])
        .map((row) => ({
          ...row, category_name: "Test", category_type: "variable", category_color: null,
        }));
      return { rows: structuredClone(selected), rowCount: selected.length };
    }

    const message = `Test database does not support query: ${statement}`;
    harnessErrors.push(message);
    throw new Error(message);
  }

  function normalize(sql) {
    return sql.replace(/\s+/g, " ").trim();
  }

  async function query(sql, params = []) {
    const statement = normalize(sql);
    if (/^(INSERT|UPDATE|DELETE)\b/.test(statement)) {
      const message = `Test write attempted outside a transaction: ${statement}`;
      harnessErrors.push(message);
      throw new Error(message);
    }
    return execute(statement, params, state);
  }

  async function connect() {
    let base;
    let changed;
    let active = false;
    const unlocks = [];
    return {
      async query(sql, params = []) {
        const statement = normalize(sql);
        if (statement === "BEGIN ISOLATION LEVEL READ COMMITTED") {
          active = true;
          return { rows: [], rowCount: null };
        }
        if (statement.startsWith("SELECT pg_advisory_xact_lock(")) {
          if (!active || changed) throw new Error("Invalid test lock order");
          lockEvents.push(params[1]);
          unlocks.push(await acquire(params.join(":")));
          return { rows: [{}], rowCount: 1 };
        }
        if (statement === "COMMIT" || statement === "ROLLBACK") {
          if (statement === "COMMIT" && changed) merge(base, changed);
          active = false;
          for (const unlock of unlocks.reverse()) unlock();
          unlocks.length = 0;
          return { rows: [], rowCount: null };
        }
        if (!active) throw new Error("Test query outside transaction");
        if (unlocks.length > 0 && !changed) {
          base = structuredClone(state);
          changed = structuredClone(state);
        }
        if (!changed && !statement.startsWith("SELECT id, month, category_id FROM sub_budgets")) {
          const message = `Test query without a month lock: ${statement}`;
          harnessErrors.push(message);
          throw new Error(message);
        }
        return execute(statement, params, changed ?? state);
      },
      release() {
        if (active || unlocks.length) harnessErrors.push("Test connection released with active transaction");
      },
    };
  }

  return { query, connect, snapshot, harnessErrors, lockEvents };
}

test("budget and sub-budget validation", async (t) => {
  let database;
  t.mock.method(pool, "query", (...args) => database.query(...args));
  t.mock.method(pool, "connect", async () => database.connect());

  const app = express();
  app.use(express.json());
  app.use("/api/budget", budgetRouter);
  app.use("/api/sub-budgets", subBudgetRouter);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await pool.end();
  });

  const request = (method, endpoint, body) =>
    fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const createSubBudget = (amount, category_id = 3, month = MONTH) =>
    request("POST", "/api/sub-budgets", {
      user_id: USER,
      month,
      category_id,
      amount,
    });
  const updateSubBudget = (id, amount, category_id) =>
    request("PUT", `/api/sub-budgets/${id}`, {
      user_id: USER,
      month: MONTH,
      category_id,
      amount,
    });
  const updateBudget = (amount, month = MONTH, method = "PUT") =>
    request(method, method === "PUT" ? `/api/budget/${month}` : "/api/budget", {
      month,
      total_budget: amount,
      remaining: 0,
    });

  async function scenario(name, fixture, run) {
    await t.test(name, async (subtest) => {
      database = createDatabase(fixture);
      subtest.after(() => assert.deepEqual(database.harnessErrors, []));
      await run(database);
    });
  }

  function success(response) {
    assert.ok(
      response.status >= 200 && response.status < 300,
      `Expected success, received HTTP ${response.status}`,
    );
  }

  function rejected(response, before, db) {
    assert.equal(response.status, 409, "A budget conflict must return HTTP 409");
    assert.deepEqual(db.snapshot(), before, "A rejected request must not change data");
  }

  async function invalid(response, before, db) {
    assert.equal(response.status, 400, "Invalid input must return HTTP 400");
    const body = await response.json();
    assert.equal(typeof body.error, "string");
    assert.ok(body.error.length > 0, "Validation must return a clear error");
    assert.deepEqual(db.snapshot(), before, "Invalid input must not change data");
  }

  await scenario("zero sub-budget without a monthly budget is allowed", {}, async (db) => {
    success(await createSubBudget(0));
    assert.equal(db.snapshot().subBudgets[0].amount, "0");
    assert.equal(db.snapshot().budgets.length, 0);
  });

  await scenario("positive sub-budget without a monthly budget is rejected", {}, async (db) => {
    const before = db.snapshot();
    rejected(await createSubBudget(1), before, db);
  });

  await scenario("a zero sub-budget without a monthly budget cannot be increased", {
    subBudgets: [{ category_id: 1, amount: 0 }],
  }, async (db) => {
    const before = db.snapshot();
    rejected(await updateSubBudget(1, 1, 1), before, db);
  });

  await scenario("a zero monthly budget can be created with zero allocations", {
    subBudgets: [{ category_id: 1, amount: 0 }],
  }, async (db) => {
    success(await updateBudget(0, MONTH, "POST"));
    assert.equal(db.snapshot().budgets[0].total_budget, "0");
    assert.equal(db.snapshot().subBudgets[0].amount, "0");
  });

  await scenario("a new monthly budget must cover pre-existing allocations", {
    subBudgets: [{ category_id: 1, amount: 100 }],
  }, async (db) => {
    const before = db.snapshot();
    rejected(await updateBudget(99, MONTH, "POST"), before, db);
    success(await updateBudget(100, MONTH, "POST"));
    assert.equal(db.snapshot().budgets[0].total_budget, "100");
  });

  const allocated = {
    budget: 3500,
    subBudgets: [
      { category_id: 1, amount: 2000 },
      { category_id: 2, amount: 1200 },
    ],
  };

  await scenario("valid budget and sub-budget months remain readable", allocated, async (db) => {
    const before = db.snapshot();
    const budget = await fetch(`http://127.0.0.1:${server.address().port}/api/budget/${MONTH}`);
    success(budget);
    assert.equal((await budget.json()).subBudgets.length, 2);
    const subBudgets = await fetch(
      `http://127.0.0.1:${server.address().port}/api/sub-budgets/${MONTH}?user_id=${USER}`,
    );
    success(subBudgets);
    assert.equal((await subBudgets.json()).length, 2);
    assert.deepEqual(db.snapshot(), before);
  });

  await scenario("allocation below the limit succeeds", allocated, async (db) => {
    success(await createSubBudget(200));
    assert.equal(db.snapshot().subBudgets[2].amount, "200");
  });

  await scenario("allocation exactly at the limit succeeds", allocated, async (db) => {
    success(await createSubBudget(300));
    assert.equal(db.snapshot().subBudgets[2].amount, "300");
  });

  await scenario("valid decimal amounts are accepted without floating-point rounding", { budget: 100 }, async (db) => {
    for (const [index, amount] of [1.1, 0.29, "1.20", 0.01, "1e-2"].entries()) {
      success(await createSubBudget(amount, index + 1));
    }
    assert.deepEqual(db.snapshot().subBudgets.map((row) => row.amount), [
      "1.1", "0.29", "1.20", "0.01", "1e-2",
    ]);
  });

  await scenario("allocation above the limit is rejected", allocated, async (db) => {
    const before = db.snapshot();
    const response = await createSubBudget(400);
    rejected(response, before, db);
    assert.match((await response.json()).error, /budget/i);
  });

  await scenario("all users' sub-budgets count toward the shared monthly limit", {
    budget: 100,
    subBudgets: [
      { category_id: 1, amount: 60, user_id: "other-user" },
      { category_id: 2, amount: 30 },
    ],
  }, async (db) => {
    const before = db.snapshot();
    rejected(await createSubBudget(11), before, db);
    success(await createSubBudget(10));
  });

  await scenario("decimal amounts are compared exactly at the cent boundary", {
    budget: 0.3,
    subBudgets: [{ category_id: 1, amount: 0.1 }],
  }, async (db) => {
    const before = db.snapshot();
    rejected(await createSubBudget(0.21), before, db);
    success(await createSubBudget(0.2));
    assert.equal(db.snapshot().subBudgets[1].amount, "0.2");
  });

  await scenario("editing replaces the old amount for increases and decreases", allocated, async (db) => {
    success(await updateSubBudget(1, 2300, 1));
    assert.equal(db.snapshot().subBudgets[0].amount, "2300");
    success(await updateSubBudget(1, 500, 1));
    assert.equal(db.snapshot().subBudgets[0].amount, "500");
  });

  await scenario("updates without an optional body month remain accepted", allocated, async (db) => {
    success(await request("PUT", "/api/sub-budgets/1", {
      user_id: USER, category_id: 1, amount: 0,
    }));
    success(await request("PUT", `/api/budget/${MONTH}`, {
      total_budget: 3500, remaining: 0,
    }));
    assert.equal(db.snapshot().subBudgets[0].amount, "0");
  });

  await scenario("editing above the limit is rejected", allocated, async (db) => {
    const before = db.snapshot();
    rejected(await updateSubBudget(1, 2301, 1), before, db);
  });

  await scenario("editing uses the stored month rather than the supplied month", {
    ...allocated, sourceBudget: 10000,
  }, async (db) => {
    const before = db.snapshot();
    const response = await request("PUT", "/api/sub-budgets/1", {
      user_id: USER, category_id: 1, amount: 2301, month: "2026-10",
    });
    rejected(response, before, db);
    assert.deepEqual(db.lockEvents, [202611]);
  });

  await scenario("monthly budget may be reduced to the allocated sum", allocated, async (db) => {
    success(await updateBudget(3200));
    assert.equal(db.snapshot().budgets[0].total_budget, "3200");
  });

  for (const method of ["PUT", "POST"]) {
    await scenario(`monthly budget ${method} below the allocated sum is rejected`, allocated, async (db) => {
      const before = db.snapshot();
      rejected(await updateBudget(3199, MONTH, method), before, db);
    });
  }

  await scenario("copying cannot lower a monthly budget below its allocations", {
    ...allocated,
    sourceBudget: 3000,
  }, async (db) => {
    const before = db.snapshot();
    rejected(await request("POST", `/api/budget/copy/2026-10/${MONTH}`, {}), before, db);
  });

  await scenario("copying locks both months in a consistent order", {
    ...allocated, sourceBudget: 4000,
  }, async (db) => {
    success(await request("POST", `/api/budget/copy/${MONTH}/2026-10`, {}));
    assert.deepEqual(db.lockEvents, [202610, 202611]);
  });

  await scenario("deleting a sub-budget leaves transaction categories alone", {
    ...allocated,
    transactions: [{ id: 1, user_id: USER, category_id: 1 }],
  }, async (db) => {
    success(await request("DELETE", "/api/sub-budgets/1?user_id=demo-user", undefined));
    const state = db.snapshot();
    assert.equal(state.subBudgets.length, 1);
    assert.equal(state.transactions[0].category_id, 1);
  });

  await scenario("a failed sub-budget deletion changes nothing", {
    ...allocated,
    transactions: [{ id: 1, user_id: USER, category_id: 1 }],
    failOn: "DELETE FROM sub_budgets",
  }, async (db) => {
    const before = db.snapshot();
    const response = await request("DELETE", "/api/sub-budgets/1?user_id=demo-user", undefined);
    assert.equal(response.status, 500);
    assert.deepEqual(db.snapshot(), before);
  });

  for (const [label, amount] of [
    ["negative", -1],
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["whitespace", " "],
    ["boolean", false],
    ["NaN", "NaN"],
    ["Infinity", "Infinity"],
    ["more than two decimals", 1.001],
    ["more than two decimal places in a string", "1.230"],
    ["more than two decimal places in an exponent", "1e-3"],
  ]) {
    await scenario(`invalid sub-budget amount: ${label}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await createSubBudget(amount), before, db);
    });
    await scenario(`invalid monthly budget amount: ${label}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await updateBudget(amount, MONTH, "POST"), before, db);
    });
    await scenario(`invalid sub-budget update amount: ${label}`, allocated, async (db) => {
      const before = db.snapshot();
      await invalid(await updateSubBudget(1, amount, 1), before, db);
    });
    await scenario(`invalid monthly budget update amount: ${label}`, allocated, async (db) => {
      const before = db.snapshot();
      await invalid(await updateBudget(amount), before, db);
    });
  }

  for (const [label, remaining] of [
    ["missing", undefined],
    ["null", null],
    ["negative", -1],
    ["NaN", "NaN"],
    ["more than two decimals", 1.001],
  ]) {
    for (const method of ["POST", "PUT"]) {
      await scenario(`invalid remaining amount (${method}): ${label}`, allocated, async (db) => {
        const before = db.snapshot();
        const endpoint = method === "POST" ? "/api/budget" : `/api/budget/${MONTH}`;
        await invalid(await request(method, endpoint, {
          month: MONTH, total_budget: 3500, remaining,
        }), before, db);
      });
    }
  }

  for (const month of ["2026-00", "2026-13", "2026-1", "0000-01", "not-a-month"]) {
    await scenario(`invalid sub-budget month: ${month}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await createSubBudget(0, 3, month), before, db);
    });
    await scenario(`invalid monthly budget month: ${month}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await updateBudget(100, month, "POST"), before, db);
    });
    await scenario(`invalid monthly budget update month: ${month}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await updateBudget(100, month), before, db);
    });
  }

  await scenario("invalid month in a sub-budget update is rejected", allocated, async (db) => {
    const before = db.snapshot();
    await invalid(await request("PUT", "/api/sub-budgets/1", {
      user_id: USER, category_id: 1, amount: 0, month: "2026-13",
    }), before, db);
  });

  await scenario("invalid month in a budget update body is rejected", allocated, async (db) => {
    const before = db.snapshot();
    await invalid(await request("PUT", `/api/budget/${MONTH}`, {
      month: "2026-13", total_budget: 3500, remaining: 0,
    }), before, db);
  });

  for (const endpoint of ["/api/budget", "/api/sub-budgets"]) {
    await scenario(`missing body in POST ${endpoint} is rejected`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await request("POST", endpoint, undefined), before, db);
    });
  }

  for (const endpoint of [
    "/api/budget/2026-13",
    "/api/sub-budgets/2026-13?user_id=demo-user",
  ]) {
    await scenario(`invalid month in GET ${endpoint}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`), before, db);
    });
  }

  await scenario("distribution preserves rollover and savings calculations", {
    budget: 100, remaining: 30,
  }, async (db) => {
    success(await request("POST", `/api/budget/${MONTH}/distribute`, {
      rollover: 20, savings: 10,
    }));
    const state = db.snapshot();
    assert.equal(state.budgets[0].remaining, "0");
    assert.equal(state.budgets[1].month, "2026-12");
    assert.equal(state.budgets[1].total_budget, "20");
    assert.equal(state.budgets[1].remaining, "20");
    assert.deepEqual(state.savings, [{ month: MONTH, amount: "10", source_month: MONTH }]);
  });

  await scenario("rollover moves what the transactions leave over, not the stored amount", {
    budget: 100, remaining: 5,
    transactions: [
      { id: 1, amount: -70, transaction_date: `${MONTH}-05` },
      { id: 2, amount: 500, transaction_date: `${MONTH}-06` },
    ],
  }, async (db) => {
    const response = await request("POST", `/api/budget/rollover/${MONTH}`, {});
    success(response);
    assert.deepEqual(await response.json(), {
      success: true, from: MONTH, to: "2026-12", amount: 30,
    });
    const state = db.snapshot();
    assert.equal(state.budgets[1].total_budget, "30");
    assert.equal(state.budgets[1].remaining, "30");
  });

  await scenario("distribution cannot exceed what the transactions leave over", {
    budget: 100, remaining: 100,
    transactions: [{ id: 1, amount: -90, transaction_date: `${MONTH}-05` }],
  }, async (db) => {
    const before = db.snapshot();
    rejected(await request("POST", `/api/budget/${MONTH}/distribute`, {
      rollover: 20, savings: 0,
    }), before, db);
  });

  for (const [label, endpoint] of [
    ["rollover", "/api/budget/rollover/9998-01"],
    ["distribution", "/api/budget/9998-01/distribute"],
  ]) {
    await scenario(`${label} is rejected while the month is not over`, {
      budget: 100, budgetMonth: "9998-01", remaining: 30,
    }, async (db) => {
      const before = db.snapshot();
      rejected(await request("POST", endpoint, { rollover: 20, savings: 0 }), before, db);
    });
  }

  await scenario("a month cannot be rolled over twice", {
    budget: 100, remaining: 30,
  }, async (db) => {
    success(await request("POST", `/api/budget/rollover/${MONTH}`, {}));
    const before = db.snapshot();
    assert.deepEqual(before.rollovers, { "2026-12": "100" });
    rejected(await request("POST", `/api/budget/rollover/${MONTH}`, {}), before, db);
    rejected(await request("POST", `/api/budget/${MONTH}/distribute`, {
      rollover: 20, savings: 0,
    }), before, db);
  });

  await scenario("copying a budget leaves the source month's rollover behind", {
    budget: 130, remaining: 30, rollovers: { [MONTH]: "30" },
  }, async (db) => {
    success(await request("POST", `/api/budget/copy/${MONTH}/2026-12`, {}));
    assert.equal(db.snapshot().budgets[1].total_budget, "100.00");
  });

  await scenario("a failed distribution rolls back the next month's budget", {
    budget: 100, remaining: 30, failOn: "INSERT INTO savings",
  }, async (db) => {
    const before = db.snapshot();
    const response = await request("POST", `/api/budget/${MONTH}/distribute`, {
      rollover: 20, savings: 10,
    });
    assert.equal(response.status, 500);
    assert.deepEqual(db.snapshot(), before);
  });

  for (const [label, endpoint] of [
    ["rollover", `/api/budget/rollover/${MONTH}`],
    ["distribution", `/api/budget/${MONTH}/distribute`],
  ]) {
    await scenario(`${label} rejects insufficient coverage of existing next-month allocations`, {
      budget: 100, remaining: 20,
      subBudgets: [{ category_id: 1, month: "2026-12", amount: 50 }],
      transactions: [{ id: 1, amount: -80, transaction_date: `${MONTH}-05` }],
    }, async (db) => {
      const before = db.snapshot();
      rejected(await request("POST", endpoint, { rollover: 20, savings: 0 }), before, db);
      assert.deepEqual(db.lockEvents, [202611, 202612]);
    });
  }

  for (const [label, endpoint] of [
    ["rollover", "/api/budget/rollover/0001-12"],
    ["distribution", "/api/budget/0001-12/distribute"],
  ]) {
    await scenario(`${label} keeps four-digit years in the next month`, {
      budget: 100, budgetMonth: "0001-12", remaining: 10,
    }, async (db) => {
      success(await request("POST", endpoint, { rollover: 10, savings: 0 }));
      assert.equal(db.snapshot().budgets[1].month, "0002-01");
    });
  }

  for (const endpoint of [
    "/api/budget/copy/2026-13/2026-11",
    "/api/budget/copy/2026-11/2026-13",
    "/api/budget/rollover/2026-13",
    "/api/budget/2026-13/distribute",
  ]) {
    await scenario(`invalid month in POST ${endpoint}`, {}, async (db) => {
      const before = db.snapshot();
      await invalid(await request("POST", endpoint, { rollover: 0, savings: 0 }), before, db);
    });
  }

  for (const field of ["rollover", "savings"]) {
    for (const [label, value] of [
      ["missing", undefined],
      ["negative", -1],
      ["non-finite", "Infinity"],
      ["more than two decimals", 1.001],
    ]) {
      await scenario(`invalid distribution ${field}: ${label}`, allocated, async (db) => {
        const before = db.snapshot();
        await invalid(await request("POST", `/api/budget/${MONTH}/distribute`, {
          rollover: 0, savings: 0, [field]: value,
        }), before, db);
      });
    }
  }

  await scenario("non-finite JSON number is rejected", {}, async (db) => {
    const before = db.snapshot();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sub-budgets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: `{"user_id":"demo-user","month":"2026-11","category_id":3,"amount":1e999}`,
    });
    await invalid(response, before, db);
  });

  for (const endpoint of [
    "/api/budget/rollover/9999-12",
    "/api/budget/9999-12/distribute",
  ]) {
    await scenario(`next month outside YYYY-MM is rejected in ${endpoint}`, {
      budget: 100, budgetMonth: "9999-12", remaining: 10,
    }, async (db) => {
      const before = db.snapshot();
      await invalid(await request("POST", endpoint, { rollover: 10, savings: 0 }), before, db);
    });
  }

  // The double simulates locks; PostgreSQL concurrency requires a separate integration test.
  await scenario("concurrent allocations cannot jointly exceed the budget", allocated, async (db) => {
    const responses = await Promise.all([
      createSubBudget(200, 3),
      createSubBudget(200, 4),
    ]);
    const successes = responses.filter((response) =>
      response.status >= 200 && response.status < 300
    );
    const rejections = responses.filter((response) => response.status === 409);
    assert.equal(successes.length, 1, "Exactly one allocation should succeed");
    assert.equal(rejections.length, 1, "The other allocation should be rejected");
    const state = db.snapshot();
    const total = state.subBudgets.reduce((sum, row) => sum + cents(row.amount), 0n);
    assert.ok(total <= cents(state.budgets[0].total_budget));
  });

  await scenario("concurrent zero allocations and a first budget lock an absent month", {}, async (db) => {
    const responses = await Promise.all([
      createSubBudget(0, 1),
      createSubBudget(0, 2),
      updateBudget(0, MONTH, "POST"),
    ]);
    responses.forEach(success);
    assert.equal(db.snapshot().subBudgets.length, 2);
    assert.equal(db.snapshot().budgets[0].total_budget, "0");
    assert.equal(db.lockEvents.filter((month) => month === 202611).length, 3);
  });

  await scenario("concurrent allocation and budget reduction cannot break the limit", allocated, async (db) => {
    const responses = await Promise.all([
      createSubBudget(200, 3),
      updateBudget(3300),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const state = db.snapshot();
    const total = state.subBudgets.reduce((sum, row) => sum + cents(row.amount), 0n);
    assert.ok(total <= cents(state.budgets[0].total_budget));
  });

  await scenario("concurrent allocation and edit cannot jointly exceed the limit", allocated, async (db) => {
    const responses = await Promise.all([
      createSubBudget(200, 3),
      updateSubBudget(1, 2200, 1),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const state = db.snapshot();
    const total = state.subBudgets.reduce((sum, row) => sum + cents(row.amount), 0n);
    assert.ok(total <= cents(state.budgets[0].total_budget));
  });

  await scenario("independent concurrent months retain both writes", {
    ...allocated, sourceBudget: 3000,
  }, async (db) => {
    const responses = await Promise.all([
      createSubBudget(200, 3),
      createSubBudget(100, 4, "2026-10"),
    ]);
    responses.forEach(success);
    assert.equal(db.snapshot().subBudgets.length, 4);
  });

  await scenario("concurrent opposite copies acquire locks without deadlock", {
    ...allocated, sourceBudget: 4000,
  }, async (db) => {
    const responses = await Promise.all([
      request("POST", `/api/budget/copy/2026-10/${MONTH}`, {}),
      request("POST", `/api/budget/copy/${MONTH}/2026-10`, {}),
    ]);
    responses.forEach(success);
    assert.equal(db.lockEvents.filter((month) => month === 202610).length, 2);
    assert.equal(db.lockEvents.filter((month) => month === 202611).length, 2);
  });
});
