import { Router } from "express";
import { pool } from "../lib/db";
import { hasValidDecimals } from "../utils/moneyValidation";
import { randomUUID } from "node:crypto";

const router = Router();

// POST /api/savings/transfers
router.post("/", async (req, res) => {
  try {
    const { userId, fromGoalId, toGoalId, amount, comment } = req.body;

    // Gebruiker controleren
    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Bronspaarpot controleren
    if (!Number.isSafeInteger(fromGoalId) || fromGoalId <= 0) {
      return res.status(400).json({
        error: "INVALID_FROM_GOAL_ID",
      });
    }

    // Doelspaarpot controleren
    if (!Number.isSafeInteger(toGoalId) || toGoalId <= 0) {
      return res.status(400).json({
        error: "INVALID_TO_GOAL_ID",
      });
    }

    // Bron en bestemming mogen niet gelijk zijn
    if (fromGoalId === toGoalId) {
      return res.status(400).json({
        error: "SAME_SAVINGS_GOAL",
      });
    }

    // Bedrag controleren
    if (
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !hasValidDecimals(amount)
    ) {
      return res.status(400).json({
        error: "INVALID_TRANSFER_AMOUNT",
      });
    }

    // Optioneel commentaar controleren
    if (
      comment !== undefined &&
      comment !== null &&
      typeof comment !== "string"
    ) {
      return res.status(400).json({
        error: "INVALID_TRANSFER_COMMENT",
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const goalsResult = await client.query(
        `
  SELECT id, current_amount, target_amount, status, goal_type
  FROM savings_goals
  WHERE user_id = $1
    AND id IN ($2, $3)
  ORDER BY id
  FOR UPDATE
  `,
        [userId, fromGoalId, toGoalId],
      );

      if (goalsResult.rows.length !== 2) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          error: "SAVINGS_GOAL_NOT_FOUND",
        });
      }
      const fromGoal = goalsResult.rows.find((goal) => goal.id === fromGoalId);

      const toGoal = goalsResult.rows.find((goal) => goal.id === toGoalId);

      if (fromGoal.status === "archived" || toGoal.status === "archived") {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "ARCHIVED_SAVINGS_GOAL",
        });
      }
      const currentAmount = Number(fromGoal.current_amount);

      if (amount > currentAmount) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "INSUFFICIENT_SAVINGS_BALANCE",
        });
      }
      const updatedFromGoal = await client.query(
        `
  UPDATE savings_goals
  SET
    current_amount = current_amount - $1,
    updated_at = NOW()
  WHERE id = $2
    AND user_id = $3
    AND current_amount >= $1
  RETURNING current_amount
  `,
        [amount, fromGoalId, userId],
      );
      if (updatedFromGoal.rows.length !== 1) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "INSUFFICIENT_SAVINGS_BALANCE",
        });
      }
      const updatedToGoal = await client.query(
        `
  UPDATE savings_goals
  SET
    current_amount = current_amount + $1,
    updated_at = NOW()
  WHERE id = $2
    AND user_id = $3
  RETURNING current_amount
  `,
        [amount, toGoalId, userId],
      );
      if (updatedToGoal.rows.length !== 1) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          error: "SAVINGS_GOAL_NOT_FOUND",
        });
      }
      const transferReference = randomUUID();
      await client.query(
        `
  INSERT INTO savings_movements (
    user_id,
    savings_goal_id,
    amount,
    movement_type,
    source_type,
    source_reference,
    comment
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  `,
        [
          userId,
          fromGoalId,
          -amount,
          "TRANSFER_OUT",
          "INTERNAL_TRANSFER",
          transferReference,
          comment ?? null,
        ],
      );
      await client.query(
        `
  INSERT INTO savings_movements (
    user_id,
    savings_goal_id,
    amount,
    movement_type,
    source_type,
    source_reference,
    comment
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  `,
        [
          userId,
          toGoalId,
          amount,
          "TRANSFER_IN",
          "INTERNAL_TRANSFER",
          transferReference,
          comment ?? null,
        ],
      );
      await client.query(
        `
  UPDATE savings_goals
  SET
    status = CASE
      WHEN goal_type = 'free' THEN 'active'
      WHEN current_amount >= target_amount THEN 'completed'
      ELSE 'active'
    END,
    updated_at = NOW()
  WHERE user_id = $1
    AND id IN ($2, $3)
    AND status <> 'archived'
  `,
        [userId, fromGoalId, toGoalId],
      );
      await client.query("COMMIT");

      return res.status(201).json({
        transfer_reference: transferReference,
        from_goal_id: fromGoalId,
        to_goal_id: toGoalId,
        amount,
        from_balance: updatedFromGoal.rows[0].current_amount,
        to_balance: updatedToGoal.rows[0].current_amount,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error transferring savings:", error);

    return res.status(500).json({
      error: "FAILED_TO_TRANSFER_SAVINGS",
    });
  }
});

// Verplaatst spaargeld tussen twee spaarpotten

export default router;
