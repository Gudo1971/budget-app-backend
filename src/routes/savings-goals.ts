import { Router } from "express";
import { pool } from "../lib/db";

function hasValidDecimals(amount: number): boolean {
  return Number.isInteger(Number((amount * 100).toFixed(6)));
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);

  const date = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

const router = Router();

// GET /savings-goals → alle spaardoelen ophalen
router.get("/", async (req, res) => {
  try {
    const { userId } = req.query;

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }
    // Zorg dat iedere gebruiker een Vrij sparen-spaarpot heeft
    await pool.query(
      `
  INSERT INTO savings_goals (
    user_id,
    name,
    goal_type,
    target_amount,
    current_amount
  )
  VALUES ($1, 'Vrij sparen', 'free', 0, 0)
  ON CONFLICT DO NOTHING
  `,
      [userId],
    );
    const result = await pool.query(
      `
      SELECT id, name, goal_type, target_amount, current_amount, deadline, status
      FROM savings_goals
      WHERE user_id = $1
      ORDER BY deadline ASC
      `,
      [userId],
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Error fetching savings goals:", error);
    res.status(500).json({ error: "Failed to fetch savings goals" });
  }
});

// POST /savings-goals → nieuw spaardoel toevoegen
router.post("/", async (req, res) => {
  try {
    const {
      userId,
      name,
      target_amount,
      initial_amount = 0,
      deadline,
    } = req.body;

    // naam controleren

    if (typeof name !== "string" || name.trim() === "") {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL_NAME",
      });
    }

    // Doelbedrag controleren
    if (
      typeof target_amount !== "number" ||
      !Number.isFinite(target_amount) ||
      target_amount <= 0 ||
      !hasValidDecimals(target_amount)
    ) {
      return res.status(400).json({
        error: "INVALID_TARGET_AMOUNT",
      });
    }

    // Begin saldo controleren
    if (
      typeof initial_amount !== "number" ||
      !Number.isFinite(initial_amount) ||
      initial_amount < 0 ||
      !hasValidDecimals(initial_amount)
    ) {
      return res.status(400).json({
        error: "INVALID_INITIAL_AMOUNT",
      });
    }

    // Optionele streefdatum controleren
    if (
      deadline !== undefined &&
      deadline !== null &&
      (typeof deadline !== "string" || !isValidDate(deadline))
    ) {
      return res.status(400).json({
        error: "INVALID_DEADLINE",
      });
    }

    // userId controleren
    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      // hier komen straks beide INSERT-query's.
      const result = await client.query(
        `
      INSERT INTO savings_goals (user_id, name, target_amount, current_amount, deadline)
      VALUES ($1, $2, $3, $4 , $5)
      RETURNING id
      `,
        [userId, name.trim(), target_amount, initial_amount, deadline ?? null],
      );
      const savingsGoalId = result.rows[0].id;

      if (initial_amount > 0) {
        await client.query(
          `
          INSERT INTO  savings_movements(
          user_id,
          savings_goal_id,
          amount,
          movement_type,
          source_type
          )
          VALUES ($1, $2, $3, $4, $5)
          `,
          [
            userId,
            savingsGoalId,
            initial_amount,
            "OPENING_BALANCE",
            "MANUAL_OPENING",
          ],
        );
      }

      await client.query("COMMIT");
      return res.status(201).json({
        id: savingsGoalId,
        name: name.trim(),
        target_amount,
        current_amount: initial_amount,
        deadline: deadline ?? null,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error creating savings goal:", error);
    res.status(500).json({ error: "Failed to create savings goal" });
  }
});

// Update savingsgoal

// PATCH /savings-goals/:id → bestaand spaardoel wijzigen
router.patch("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const savingsGoalId = Number(id);

    // Spaardoel-ID controleren
    if (!Number.isSafeInteger(savingsGoalId) || savingsGoalId <= 0) {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL_ID",
      });
    }

    const { userId, name, target_amount, deadline, status } = req.body;

    // Gebruiker controleren
    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Naam controleren, alleen wanneer meegestuurd
    if (
      name !== undefined &&
      (typeof name !== "string" || name.trim() === "")
    ) {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL_NAME",
      });
    }

    // Doelbedrag controleren, alleen wanneer meegestuurd
    if (
      target_amount !== undefined &&
      (typeof target_amount !== "number" ||
        !Number.isFinite(target_amount) ||
        target_amount <= 0 ||
        !hasValidDecimals(target_amount))
    ) {
      return res.status(400).json({
        error: "INVALID_TARGET_AMOUNT",
      });
    }

    // Deadline controleren
    if (
      deadline !== undefined &&
      deadline !== null &&
      (typeof deadline !== "string" || !isValidDate(deadline))
    ) {
      return res.status(400).json({
        error: "INVALID_DEADLINE",
      });
    }

    // Status controleren
    if (
      status !== undefined &&
      !["active", "completed", "archived"].includes(status)
    ) {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL_STATUS",
      });
    }

    // Spaardoel bijwerken
    const result = await pool.query(
      `
      UPDATE savings_goals
      SET
        name = COALESCE($1, name),
        target_amount = COALESCE($2, target_amount),
        deadline = CASE
          WHEN $3::boolean THEN $4::text
          ELSE deadline
        END,
        status = COALESCE($5, status),
        updated_at = NOW()
      WHERE id = $6 AND user_id = $7
      RETURNING
        id,
        name,
        target_amount,
        current_amount,
        deadline,
        status
      `,
      [
        name !== undefined ? name.trim() : null,
        target_amount ?? null,
        deadline !== undefined,
        deadline ?? null,
        status ?? null,
        savingsGoalId,
        userId,
      ],
    );

    // Spaardoel niet gevonden
    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "SAVINGS_GOAL_NOT_FOUND",
      });
    }

    // Bijgewerkt spaardoel teruggeven
    return res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error("Error updating savings goal:", error);

    return res.status(500).json({
      error: "FAILED_TO_UPDATE_SAVINGS_GOAL",
    });
  }
});

export default router;
