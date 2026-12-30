import { Router } from "express";
import { pool } from "../lib/db";

import {
  validateBudgetAmount,
  validateBudgetMonth,
} from "../lib/budgetValidation";

import {
  assertBudgetLimit,
  BudgetConflictError,
  lockBudgetMonths,
  withBudgetTransaction,
} from "../lib/budgetLimits";

import {
  getRemaining,
  getRollover,
  isMonthOver,
  isSettled,
  recordRollover,
} from "../lib/rollover";

const router = Router();

const MONTH_NOT_OVER = "Rollover kan pas als de maand voorbij is";
const ALREADY_ROLLED_OVER = "Deze maand is al doorgeschoven of verdeeld";

/* -------------------------------------------
   GET ALL BUDGETS
------------------------------------------- */

router.get("/", async (req, res) => {
  try {
    const budgetsResult = await pool.query(`
      SELECT id, month, total_budget, remaining
      FROM budgets
      ORDER BY month DESC
    `);

    const budgets = [];

    for (const row of budgetsResult.rows) {
      const subResult = await pool.query(
        `
        SELECT
          sb.id,
          sb.category_id,
          sb.amount,
          c.name AS category_name,
          c.color AS category_color
        FROM sub_budgets sb
        JOIN categories c ON c.id = sb.category_id
        WHERE sb.month = $1
        `,
        [row.month],
      );

      budgets.push({
        ...row,
        subBudgets: subResult.rows,
      });
    }

    res.json(budgets);
  } catch (err) {
    console.error("GET /budgets error:", err);

    res.status(500).json({
      error: "Failed to fetch budgets",
    });
  }
});

/* -------------------------------------------
   GET BUDGET BY MONTH
------------------------------------------- */

router.get("/:month", async (req, res) => {
  const { month } = req.params;

  const error = validateBudgetMonth(month);

  if (error) {
    return res.status(400).json({ error });
  }

  try {
    const result = await pool.query(
      `
      SELECT id, month, total_budget, remaining
      FROM budgets
      WHERE month = $1
      `,
      [month],
    );

    const row = result.rows[0];

    if (!row) {
      return res.json({
        id: null,
        month,
        total_budget: 0,
        remaining: 0,
        rollover: 0,
        subBudgets: [],
      });
    }

    const normalizedRemaining = await getRemaining(pool, row);

    const subResult = await pool.query(
      `
      SELECT id, category_id, amount
      FROM sub_budgets
      WHERE month = $1
      `,
      [month],
    );

    res.json({
      id: row.id,
      month: row.month,
      total_budget: parseFloat(row.total_budget),
      remaining: normalizedRemaining,
      rollover: await getRollover(pool, month),
      subBudgets: subResult.rows.map((sub) => ({
        ...sub,
        amount: parseFloat(sub.amount),
      })),
    });
  } catch (err) {
    console.error("GET /budget/:month error:", err);

    res.status(500).json({
      error: "Failed to fetch budget",
    });
  }
});

/* -------------------------------------------
   CREATE OR UPDATE BUDGET
------------------------------------------- */

router.post("/", async (req, res) => {
  const { month, total_budget, remaining } = req.body ?? {};

  const error =
    validateBudgetMonth(month) ??
    validateBudgetAmount(total_budget, "total_budget") ??
    validateBudgetAmount(remaining, "remaining");

  if (error) {
    return res.status(400).json({ error });
  }

  try {
    const budget = await withBudgetTransaction(async (client) => {
      await lockBudgetMonths(client, [month]);

      await assertBudgetLimit(client, month, total_budget);

      await client.query(
        `
        INSERT INTO budgets (month, total_budget, remaining)
        VALUES ($1, $2, $3)
        ON CONFLICT (month) DO UPDATE SET
          total_budget = EXCLUDED.total_budget,
          remaining = EXCLUDED.remaining
        `,
        [month, total_budget, remaining],
      );

      const result = await client.query(
        `
        SELECT id, month, total_budget, remaining
        FROM budgets
        WHERE month = $1
        `,
        [month],
      );

      return result.rows[0];
    });

    res.json({
      ...budget,
      total_budget: parseFloat(budget.total_budget),
      remaining: parseFloat(budget.remaining),
    });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({
        error: err.message,
      });
    }

    console.error("POST /budget error:", err);

    res.status(500).json({
      error: "Failed to create/update budget",
    });
  }
});

/* -------------------------------------------
   UPDATE BUDGET
------------------------------------------- */

router.put("/:month", async (req, res) => {
  const { month } = req.params;

  const { month: bodyMonth, total_budget, remaining } = req.body ?? {};

  const error =
    validateBudgetMonth(month) ??
    (bodyMonth === undefined ? null : validateBudgetMonth(bodyMonth)) ??
    validateBudgetAmount(total_budget, "total_budget") ??
    validateBudgetAmount(remaining, "remaining");

  if (error) {
    return res.status(400).json({ error });
  }

  try {
    const budgetData = await withBudgetTransaction(async (client) => {
      await lockBudgetMonths(client, [month]);

      await assertBudgetLimit(client, month, total_budget);

      await client.query(
        `
        INSERT INTO budgets (month, total_budget, remaining)
        VALUES ($1, $2, $3)
        ON CONFLICT (month) DO UPDATE SET
          total_budget = EXCLUDED.total_budget,
          remaining = EXCLUDED.remaining
        `,
        [month, total_budget, remaining],
      );

      const result = await client.query(
        `
        SELECT id, month, total_budget, remaining
        FROM budgets
        WHERE month = $1
        `,
        [month],
      );

      return result.rows[0];
    });

    res.json({
      ...budgetData,
      total_budget: parseFloat(budgetData.total_budget),
      remaining: parseFloat(budgetData.remaining),
    });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({
        error: err.message,
      });
    }

    console.error("PUT /budget error:", err);

    res.status(500).json({
      error: "Failed to update budget",
    });
  }
});

/* -------------------------------------------
   DISTRIBUTE ROLLOVER + SAVINGS
------------------------------------------- */

router.post("/:month/distribute", async (req, res) => {
  const { month } = req.params;

  const { userId, rollover, savings, allocations = [] } = req.body ?? {};

  // 1. Maand en bedragen valideren

  const error =
    validateBudgetMonth(month) ??
    validateBudgetAmount(rollover, "rollover") ??
    validateBudgetAmount(savings, "savings");

  if (error) {
    return res.status(400).json({ error });
  }

  // 2. Gebruiker valideren

  if (typeof userId !== "string" || userId.trim() === "") {
    return res.status(400).json({
      error: "INVALID_USER_ID",
    });
  }

  // 3. Controleren of allocations een array is

  if (!Array.isArray(allocations)) {
    return res.status(400).json({
      error: "INVALID_SAVINGS_ALLOCATIONS",
    });
  }

  // 4. Iedere afzonderlijke reservering valideren

  for (const allocation of allocations) {
    if (
      !allocation ||
      typeof allocation !== "object" ||
      typeof allocation.amount !== "number" ||
      !Number.isFinite(allocation.amount) ||
      allocation.amount <= 0 ||
      !Number.isInteger(Number((allocation.amount * 100).toFixed(6))) ||
      (allocation.savings_goal_id !== null &&
        (!Number.isSafeInteger(allocation.savings_goal_id) ||
          allocation.savings_goal_id <= 0))
    ) {
      return res.status(400).json({
        error: "INVALID_SAVINGS_ALLOCATION",
      });
    }
  }

  // 5. Totale verdeling berekenen in centen

  const totalAllocated = allocations.reduce(
    (sum: number, allocation: { amount: number }) =>
      sum + Math.round(allocation.amount * 100),
    0,
  );

  const savingsInCents = Math.round(savings * 100);

  // 6. Controleren of verdeling overeenkomt met savings

  if (totalAllocated !== savingsInCents) {
    return res.status(400).json({
      error: "SAVINGS_ALLOCATION_TOTAL_MISMATCH",
    });
  }

  // 7. Volgende maand berekenen

  const [year, m] = month.split("-");

  const nextMonth =
    Number(m) === 12
      ? `${String(Number(year) + 1).padStart(4, "0")}-01`
      : `${year}-${String(Number(m) + 1).padStart(2, "0")}`;

  const nextMonthError =
    rollover > 0 ? validateBudgetMonth(nextMonth, "next month") : null;

  try {
    const outcome = await withBudgetTransaction(async (client) => {
      // 8. Betrokken maanden vergrendelen

      await lockBudgetMonths(
        client,
        rollover > 0 && !nextMonthError ? [month, nextMonth] : [month],
      );

      // 9. Huidig budget ophalen

      const currentResult = await client.query(
        `
        SELECT *
        FROM budgets
        WHERE month = $1
        `,
        [month],
      );

      if (!currentResult.rows[0]) {
        return "not-found";
      }

      if (nextMonthError) {
        return "invalid-next-month";
      }

      if (!isMonthOver(month)) {
        return "month-not-over";
      }

      if (await isSettled(client, month, nextMonth)) {
        return "already-rolled-over";
      }

      // 10. Beschikbaar maandbudget berekenen

      const available = await getRemaining(client, currentResult.rows[0]);

      if (
        Math.round((rollover + savings) * 100) > Math.round(available * 100)
      ) {
        return "exceeds-remaining";
      }

      // 11. Rollover verwerken

      if (rollover > 0) {
        await assertBudgetLimit(client, nextMonth, rollover, true);

        await recordRollover(client, nextMonth, rollover);

        await client.query(
          `
          INSERT INTO budgets (
            month,
            total_budget,
            remaining
          )
          VALUES ($1, $2, $2)
          ON CONFLICT (month) DO UPDATE SET
            total_budget =
              budgets.total_budget + EXCLUDED.total_budget,
            remaining =
              budgets.remaining + EXCLUDED.remaining
          `,
          [nextMonth, rollover],
        );
      }

      // 12. Spaarreserveringen registreren
      if (savings > 0) {
        for (const allocation of allocations) {
          const { savings_goal_id, amount } = allocation;

          if (savings_goal_id !== null) {
            const goalResult = await client.query(
              `
        SELECT id
        FROM savings_goals
        WHERE id = $1 AND user_id = $2
        `,
              [savings_goal_id, userId],
            );

            if (goalResult.rows.length === 0) {
              throw new Error("INVALID_SAVINGS_GOAL");
            }
          }

          await client.query(
            `
      INSERT INTO savings_reservations (
        user_id,
        source_month,
        savings_goal_id,
        reserved_amount
      )
      VALUES ($1, $2, $3, $4)
      `,
            [userId, month, savings_goal_id, amount],
          );
        }
      }

      // 13. Maandbudget afsluiten
      await client.query(
        `
  UPDATE budgets
  SET remaining = 0
  WHERE month = $1
  `,
        [month],
      );

      return "success";
    });

    // 14. Resultaat verwerken

    if (outcome === "not-found") {
      return res.status(404).json({
        error: "BUDGET_NOT_FOUND",
      });
    }

    if (outcome === "invalid-next-month") {
      return res.status(400).json({
        error: nextMonthError,
      });
    }

    if (outcome === "month-not-over") {
      return res.status(409).json({
        error: "MONTH_NOT_OVER",
      });
    }

    if (outcome === "already-rolled-over") {
      return res.status(409).json({
        error: "ALREADY_ROLLED_OVER",
      });
    }

    if (outcome === "exceeds-remaining") {
      return res.status(409).json({
        error: "DISTRIBUTION_EXCEEDS_REMAINING",
      });
    }

    return res.json({
      success: true,
    });
  } catch (err) {
    if (err instanceof Error && err.message === "INVALID_SAVINGS_GOAL") {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL",
      });
    }
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({
        error: err.message,
      });
    }

    console.error("POST /budget/distribute error:", err);

    return res.status(500).json({
      error: "FAILED_TO_DISTRIBUTE_REMAINING",
    });
  }
});

/* -------------------------------------------
   ROLLOVER
------------------------------------------- */

router.post("/rollover/:month", async (req, res) => {
  const { month } = req.params;

  const error = validateBudgetMonth(month);

  if (error) {
    return res.status(400).json({ error });
  }

  const [year, m] = month.split("-").map(Number);

  const nextMonth =
    m === 12
      ? `${String(year + 1).padStart(4, "0")}-01`
      : `${String(year).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;

  const nextMonthError = validateBudgetMonth(nextMonth, "next month");

  try {
    const outcome = await withBudgetTransaction(async (client) => {
      await lockBudgetMonths(
        client,
        nextMonthError ? [month] : [month, nextMonth],
      );

      const currentResult = await client.query(
        `
        SELECT month, total_budget, remaining
        FROM budgets
        WHERE month = $1
        `,
        [month],
      );

      const current = currentResult.rows[0];

      if (!current) {
        return { status: "not-found" as const };
      }

      if (await isSettled(client, month, nextMonth)) {
        return { status: "already-rolled-over" as const };
      }

      const remaining = await getRemaining(client, current);

      if (remaining <= 0) {
        return { status: "no-remaining" as const };
      }

      if (nextMonthError) {
        return { status: "invalid-next-month" as const };
      }

      if (!isMonthOver(month)) {
        return { status: "month-not-over" as const };
      }

      await assertBudgetLimit(client, nextMonth, remaining, true);

      await recordRollover(client, nextMonth, remaining);

      await client.query(
        `
        INSERT INTO budgets (
          month,
          total_budget,
          remaining
        )
        VALUES ($1, 0, 0)
        ON CONFLICT (month) DO NOTHING
        `,
        [nextMonth],
      );

      await client.query(
        `
        UPDATE budgets
        SET
          total_budget = total_budget + $1,
          remaining = remaining + $1
        WHERE month = $2
        `,
        [remaining, nextMonth],
      );

      return {
        status: "success" as const,
        remaining,
      };
    });

    if (outcome.status === "not-found") {
      return res.status(404).json({
        error: "Budget not found",
      });
    }

    if (outcome.status === "no-remaining") {
      return res.status(400).json({
        error: "No remaining budget to roll over",
      });
    }

    if (outcome.status === "invalid-next-month") {
      return res.status(400).json({
        error: nextMonthError,
      });
    }

    if (outcome.status === "month-not-over") {
      return res.status(409).json({
        error: MONTH_NOT_OVER,
      });
    }

    if (outcome.status === "already-rolled-over") {
      return res.status(409).json({
        error: ALREADY_ROLLED_OVER,
      });
    }

    res.json({
      success: true,
      from: month,
      to: nextMonth,
      amount: outcome.remaining,
    });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({
        error: err.message,
      });
    }

    console.error("POST /budget/rollover error:", err);

    res.status(500).json({
      error: "Failed to roll over budget",
    });
  }
});

/* -------------------------------------------
   COPY BUDGET
------------------------------------------- */

router.post("/copy/:from/:to", async (req, res) => {
  const { from, to } = req.params;

  const error =
    validateBudgetMonth(from, "from") ?? validateBudgetMonth(to, "to");

  if (error) {
    return res.status(400).json({ error });
  }

  try {
    const copiedBudget = await withBudgetTransaction(async (client) => {
      await lockBudgetMonths(client, [from, to]);

      const prevResult = await client.query(
        `
        SELECT total_budget, remaining
        FROM budgets
        WHERE month = $1
        `,
        [from],
      );

      const prev = prevResult.rows[0];

      if (!prev) {
        return null;
      }

      // A rollover belongs to its own month and is never copied along.

      const delta =
        (await getRollover(client, to)) - (await getRollover(client, from));

      const shift = (value: string | null) =>
        delta === 0 || value === null
          ? value
          : (Number(value) + delta).toFixed(2);

      const totalBudget = shift(prev.total_budget)!;

      await assertBudgetLimit(client, to, totalBudget);

      await client.query(
        `
        INSERT INTO budgets (
          month,
          total_budget,
          remaining
        )
        VALUES ($1, $2, $3)
        ON CONFLICT (month) DO UPDATE SET
          total_budget = EXCLUDED.total_budget,
          remaining = EXCLUDED.remaining
        `,
        [to, totalBudget, shift(prev.remaining)],
      );

      const newResult = await client.query(
        `
        SELECT id, month, total_budget, remaining
        FROM budgets
        WHERE month = $1
        `,
        [to],
      );

      return newResult.rows[0];
    });

    if (!copiedBudget) {
      return res.status(404).json(null);
    }

    res.json({
      ...copiedBudget,
      total_budget: parseFloat(copiedBudget.total_budget),
      remaining: parseFloat(copiedBudget.remaining),
    });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({
        error: err.message,
      });
    }

    console.error("POST /budget/copy error:", err);

    res.status(500).json({
      error: "Failed to copy budget",
    });
  }
});

export default router;
