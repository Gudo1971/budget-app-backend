import { Router } from "express";
import { pool } from "../lib/db";
import { validateBudgetAmount, validateBudgetMonth } from "../lib/budgetValidation";
import {
  assertSubBudgetLimit,
  BudgetConflictError,
  lockBudgetMonths,
  lockExistingSubBudget,
  withBudgetTransaction,
} from "../lib/budgetLimits";

export const subBudgetRouter = Router();

/* -------------------------------------------------------
   GET — alle sub‑budgetten voor een maand
------------------------------------------------------- */
subBudgetRouter.get("/:month", async (req, res) => {
  const { month } = req.params;
  const userId = String(req.query.user_id);

  const error = validateBudgetMonth(month);
  if (error) return res.status(400).json({ error });

  if (!userId) {
    return res.status(400).json({ error: "user_id is required" });
  }

  try {
    const result = await pool.query(
      `
      SELECT sb.*, 
             c.name AS category_name, 
             c.type AS category_type, 
             c.color AS category_color
      FROM sub_budgets sb
      JOIN categories c ON c.id = sb.category_id
      WHERE sb.month = $1 AND sb.user_id = $2
      ORDER BY c.name ASC
      `,
      [month, userId],
    );

    res.json(result.rows);
  } catch (err) {
    console.error("GET /sub-budgets error:", err);
    res.status(500).json({ error: "Failed to fetch sub-budgets" });
  }
});

/* -------------------------------------------------------
   CREATE — nieuw sub‑budget
------------------------------------------------------- */
subBudgetRouter.post("/", async (req, res) => {
  const { user_id, month, category_id, amount } = req.body ?? {};

  if (!user_id || !month || !category_id) {
    return res.status(400).json({
      error: "user_id, month and category_id are required",
    });
  }

  const error =
    validateBudgetMonth(month) ?? validateBudgetAmount(amount, "amount");
  if (error) return res.status(400).json({ error });

  try {
    const result = await withBudgetTransaction(async (client) => {
      await lockBudgetMonths(client, [month]);
      await assertSubBudgetLimit(client, month, amount);
      return client.query(
        `
        INSERT INTO sub_budgets (user_id, month, category_id, amount)
        VALUES ($1, $2, $3, $4)
        RETURNING id
        `,
        [user_id, month, category_id, amount],
      );
    });

    res.json({
      id: result.rows[0].id,
      user_id,
      month,
      category_id,
      amount,
    });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({ error: err.message });
    }
    console.error("POST /sub-budgets error:", err);
    res.status(500).json({ error: "Failed to create sub-budget" });
  }
});

/* -------------------------------------------------------
   UPDATE — sub‑budget aanpassen
------------------------------------------------------- */
subBudgetRouter.put("/:id", async (req, res) => {
  const { id } = req.params;
  const { user_id, amount, category_id, month } = req.body ?? {};

  if (!user_id || amount == null || category_id == null) {
    return res.status(400).json({
      error: "user_id, amount and category_id are required",
    });
  }

  const error =
    (month === undefined ? null : validateBudgetMonth(month)) ??
    validateBudgetAmount(amount, "amount");
  if (error) return res.status(400).json({ error });

  try {
    const updated = await withBudgetTransaction(async (client) => {
      const current = await lockExistingSubBudget(client, id, user_id);
      if (!current) return false;
      await assertSubBudgetLimit(client, current.month, amount, current.id);
      const result = await client.query(
        `
        UPDATE sub_budgets
        SET amount = $1, category_id = $2, updated_at = CURRENT_TIMESTAMP
        WHERE id = $3 AND user_id = $4
        `,
        [amount, category_id, id, user_id],
      );
      return result.rowCount !== 0;
    });

    if (!updated) return res.status(404).json({ error: "Sub-budget not found" });

    res.json({ id, user_id, amount, category_id });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({ error: err.message });
    }
    console.error("PUT /sub-budgets error:", err);
    res.status(500).json({ error: "Failed to update sub-budget" });
  }
});

/* -------------------------------------------------------
   DELETE — sub‑budget verwijderen + transacties verplaatsen
------------------------------------------------------- */
subBudgetRouter.delete("/:id", async (req, res) => {
  const { id } = req.params;
  const userId = String(req.query.user_id);

  if (!userId) {
    return res.status(400).json({ error: "user_id is required" });
  }

  try {
    const outcome = await withBudgetTransaction(async (client) => {
      const subBudget = await lockExistingSubBudget(client, id, userId);
      if (!subBudget) return "not-found";

      const overigResult = await client.query(
        `
        SELECT id FROM categories
        WHERE user_id = $1 AND name = 'Overig'
        LIMIT 1
        `,
        [userId],
      );
      const overig = overigResult.rows[0] as { id: number } | undefined;
      if (!overig) return "missing-category";

      await assertSubBudgetLimit(client, subBudget.month, 0, subBudget.id);
      await client.query(
        `
        UPDATE transactions
        SET category_id = $1
        WHERE category_id = $2 AND user_id = $3
        `,
        [overig.id, subBudget.category_id, userId],
      );
      await client.query(
        `
        DELETE FROM sub_budgets
        WHERE id = $1 AND user_id = $2
        `,
        [id, userId],
      );
      return "deleted";
    });

    if (outcome === "not-found") {
      return res.status(404).json({ error: "Sub-budget not found" });
    }
    if (outcome === "missing-category") {
      return res.status(500).json({
        error: "Overig category not found for this user",
      });
    }
    res.json({ success: true });
  } catch (err) {
    if (err instanceof BudgetConflictError) {
      return res.status(409).json({ error: err.message });
    }
    console.error("DELETE /sub-budgets error:", err);
    res.status(500).json({ error: "Failed to delete sub-budget" });
  }
});
