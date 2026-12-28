import type { PoolClient } from "pg";
import { pool } from "./db";
import { validateBudgetMonth } from "./budgetValidation";

const BUDGET_LOCK_NAMESPACE = 1112888388;

export class BudgetConflictError extends Error {
  constructor() {
    super("Sub-budget allocations exceed the monthly budget or no budget exists");
    this.name = "BudgetConflictError";
  }
}

export async function withBudgetTransaction<T>(
  callback: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    // READ COMMITTED refreshes the snapshot after waiting for a month lock.
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function lockBudgetMonths(
  client: PoolClient,
  months: string[],
): Promise<void> {
  // Advisory locks also cover absent rows; ordered acquisition avoids deadlocks.
  for (const month of [...new Set(months)].sort()) {
    if (validateBudgetMonth(month)) {
      throw new Error("Cannot lock an invalid budget month");
    }
    await client.query("SELECT pg_advisory_xact_lock($1::int, $2::int)", [
      BUDGET_LOCK_NAMESPACE,
      Number(month.replace("-", "")),
    ]);
  }
}

export async function assertBudgetLimit(
  client: PoolClient,
  month: string,
  amount: unknown,
  increment = false,
): Promise<void> {
  const result = await client.query<{ within_limit: boolean }>(
    `
    SELECT
      $2::numeric::text NOT IN ('NaN', 'Infinity', '-Infinity')
      AND $2::numeric >= 0
      AND COALESCE(SUM(amount), 0)::text NOT IN ('NaN', 'Infinity', '-Infinity')
      AND (
        NOT $3::boolean OR
        COALESCE(
          (SELECT total_budget::text NOT IN ('NaN', 'Infinity', '-Infinity')
           FROM budgets WHERE month = $1),
          true
        )
      )
      AND COALESCE(SUM(amount), 0) <= CASE
        WHEN $3::boolean THEN
          COALESCE((SELECT total_budget FROM budgets WHERE month = $1), 0) + $2::numeric
        ELSE $2::numeric
      END AS within_limit
    FROM sub_budgets
    WHERE month = $1
    `,
    [month, amount, increment],
  );
  if (!result.rows[0].within_limit) throw new BudgetConflictError();
}

export async function assertSubBudgetLimit(
  client: PoolClient,
  month: string,
  amount: unknown,
  excludedId: number | string | null = null,
): Promise<void> {
  const result = await client.query<{ within_limit: boolean }>(
    `
    SELECT
      (EXISTS (SELECT 1 FROM budgets WHERE month = $1) OR $2::numeric = 0)
      AND COALESCE(SUM(amount), 0)::text NOT IN ('NaN', 'Infinity', '-Infinity')
      AND COALESCE(
        (SELECT total_budget::text NOT IN ('NaN', 'Infinity', '-Infinity')
         FROM budgets WHERE month = $1),
        true
      )
      AND COALESCE(SUM(amount), 0) + $2::numeric <=
        COALESCE((SELECT total_budget FROM budgets WHERE month = $1), 0)
      AS within_limit
    FROM sub_budgets
    WHERE month = $1 AND ($3::integer IS NULL OR id <> $3::integer)
    `,
    [month, amount, excludedId],
  );
  if (!result.rows[0].within_limit) throw new BudgetConflictError();
}

type LockedSubBudget = {
  id: number;
  month: string;
  category_id: number;
};

export async function lockExistingSubBudget(
  client: PoolClient,
  id: string,
  userId: string,
): Promise<LockedSubBudget | null> {
  const query = `
    SELECT id, month, category_id
    FROM sub_budgets
    WHERE id = $1 AND user_id = $2
  `;
  const initial = await client.query<LockedSubBudget>(query, [id, userId]);
  if (!initial.rows[0]) return null;

  const month = initial.rows[0].month;
  await lockBudgetMonths(client, [month]);
  const current = await client.query<LockedSubBudget>(query, [id, userId]);
  if (!current.rows[0]) return null;
  if (current.rows[0].month !== month) {
    throw new Error("Sub-budget month changed while acquiring the lock");
  }
  return current.rows[0];
}
