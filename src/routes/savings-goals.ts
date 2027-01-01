import { Router } from "express";
import { pool } from "../lib/db";
import { randomUUID } from "crypto";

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
    if (status !== undefined && !["active", "completed"].includes(status)) {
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
      And status <> 'archived'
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

// POST /savings-goals/:id/archive
router.post("/:id/archive", async (req, res) => {
  //  archiveringslogica
  const savingsGoalId = Number(req.params.id);

  if (!Number.isSafeInteger(savingsGoalId) || savingsGoalId <= 0) {
    return res.status(400).json({
      error: "INVALID_SAVINGS_GOAL_ID",
    });
  }
  const { userId, distributions } = req.body;

  if (typeof userId !== "string" || userId.trim() === "") {
    return res.status(400).json({
      error: "INVALID_USER_ID",
    });
  }
  if (distributions !== undefined && !Array.isArray(distributions)) {
    return res.status(400).json({
      error: "INVALID_SAVINGS_DISTRIBUTIONS",
    });
  }
  const requestedDestinationIds = Array.isArray(distributions)
    ? distributions.map((distribution) => distribution?.goal_id)
    : [];

  const involvedGoalIds = [savingsGoalId, ...requestedDestinationIds];
  if (
    requestedDestinationIds.some(
      (id) => !Number.isSafeInteger(id) || id <= 0 || id === savingsGoalId,
    )
  ) {
    return res.status(400).json({
      error: "INVALID_SAVINGS_DISTRIBUTION",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    //  databasecontroles en wijzigingen
    const goalsResult = await client.query(
      `
  SELECT id, goal_type, current_amount, target_amount, status
  FROM savings_goals
  WHERE user_id = $1
    AND id = ANY($2::int[])
  ORDER BY id
  FOR UPDATE
  `,
      [userId, involvedGoalIds],
    );

    const goal = goalsResult.rows.find((row) => row.id === savingsGoalId);

    if (!goal) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        error: "SAVINGS_GOAL_NOT_FOUND",
      });
    }

    if (goal.goal_type === "free") {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "CANNOT_ARCHIVE_FREE_SAVINGS",
      });
    }
    if (goal.status === "archived") {
      await client.query("ROLLBACK");

      return res.status(409).json({
        error: "SAVINGS_GOAL_ALREADY_ARCHIVED",
      });
    }
    const currentAmount = Number(goal.current_amount);
    if (!Number.isFinite(currentAmount) || currentAmount < 0) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        error: "INVALID_SAVINGS_GOAL_BALANCE",
      });
    }
    type SavingsDistribution = {
      goal_id: number;
      amount: number;
    };

    const normalizedDistributions: SavingsDistribution[] = distributions ?? [];
    if (currentAmount === 0 && normalizedDistributions.length > 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "DISTRIBUTIONS_NOT_ALLOWED_FOR_EMPTY_GOAL",
      });
    }
    if (currentAmount > 0 && normalizedDistributions.length === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "SAVINGS_DISTRIBUTION_REQUIRED",
      });
    }
    for (const distribution of normalizedDistributions) {
      const { goal_id, amount } = distribution ?? {};

      if (
        !Number.isSafeInteger(goal_id) ||
        goal_id <= 0 ||
        goal_id === savingsGoalId ||
        typeof amount !== "number" ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        !hasValidDecimals(amount)
      ) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "INVALID_SAVINGS_DISTRIBUTION",
        });
      }
    }
    const destinationIds = normalizedDistributions.map(
      (distribution) => distribution.goal_id,
    );

    if (new Set(destinationIds).size !== destinationIds.length) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "DUPLICATE_SAVINGS_DESTINATION",
      });
    }
    const totalDistributionCents = normalizedDistributions.reduce(
      (total, distribution) => total + Math.round(distribution.amount * 100),
      0,
    );

    const currentAmountCents = Math.round(currentAmount * 100);

    if (totalDistributionCents !== currentAmountCents) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "SAVINGS_DISTRIBUTION_TOTAL_MISMATCH",
      });
      const exactTotalResult = await client.query(
        `
  SELECT
    COALESCE(SUM(amount), 0) = $1::numeric AS matches
  FROM unnest($2::numeric[]) AS amounts(amount)
  `,
        [
          goal.current_amount,
          normalizedDistributions.map((distribution) => distribution.amount),
        ],
      );

      if (exactTotalResult.rows[0].matches !== true) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "SAVINGS_DISTRIBUTION_TOTAL_MISMATCH",
        });
      }
    }
    const destinationGoals = goalsResult.rows.filter((goal) =>
      destinationIds.includes(goal.id),
    );

    if (destinationGoals.length !== destinationIds.length) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        error: "SAVINGS_DESTINATION_NOT_FOUND",
      });
    }

    if (
      destinationGoals.some((destination) => destination.status === "archived")
    ) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        error: "ARCHIVED_SAVINGS_DESTINATION",
      });
    }
    for (const distribution of normalizedDistributions) {
      const { goal_id: destinationId, amount } = distribution;

      const transferReference = randomUUID();

      //  saldoverplaatsing en  transactiemutaties.
      const updatedSource = await client.query(
        `
  UPDATE savings_goals
  SET
    current_amount = current_amount - $1,
    updated_at = NOW()
  WHERE id = $2
    AND user_id = $3
    AND current_amount >= $1
    AND status <> 'archived'
  RETURNING current_amount
  `,
        [amount, savingsGoalId, userId],
      );
      if (updatedSource.rows.length !== 1) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          error: "INSUFFICIENT_SAVINGS_BALANCE",
        });
      }
      const updatedDestination = await client.query(
        `
  UPDATE savings_goals
  SET
    current_amount = current_amount + $1,
    updated_at = NOW()
  WHERE id = $2
    AND user_id = $3
    AND status <> 'archived'
  RETURNING current_amount
  `,
        [amount, destinationId, userId],
      );
      if (updatedDestination.rows.length !== 1) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          error: "SAVINGS_DESTINATION_UPDATE_FAILED",
        });
      }
      await client.query(
        `
  INSERT INTO savings_movements (
    user_id,
    savings_goal_id,
    amount,
    movement_type,
    source_type,
    source_reference
  )
  VALUES ($1, $2, $3, $4, $5, $6)
  `,
        [
          userId,
          savingsGoalId,
          -amount,
          "TRANSFER_OUT",
          "INTERNAL_TRANSFER",
          transferReference,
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
    source_reference
  )
  VALUES ($1, $2, $3, $4, $5, $6)
  `,
        [
          userId,
          destinationId,
          amount,
          "TRANSFER_IN",
          "INTERNAL_TRANSFER",
          transferReference,
        ],
      );
    }
    const balanceResult = await client.query(
      `
  SELECT current_amount
  FROM savings_goals
  WHERE id = $1
    AND user_id = $2
  `,
      [savingsGoalId, userId],
    );

    if (
      balanceResult.rows.length !== 1 ||
      Number(balanceResult.rows[0].current_amount) !== 0
    ) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        error: "SAVINGS_GOAL_BALANCE_NOT_ZERO",
      });
    }
    const archivedResult = await client.query(
      `
  UPDATE savings_goals
  SET
    status = 'archived',
    updated_at = NOW()
  WHERE id = $1
    AND user_id = $2
    AND current_amount = 0
    AND status <> 'archived'
    AND goal_type = 'target'
  RETURNING id, name, status, current_amount
  `,
      [savingsGoalId, userId],
    );
    if (archivedResult.rows.length !== 1) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        error: "SAVINGS_GOAL_ARCHIVE_FAILED",
      });
    }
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
    AND id = ANY($2::int[])
    AND status <> 'archived'
  `,
      [userId, destinationIds],
    );

    await client.query("COMMIT");
    return res.status(200).json({
      message: "SAVINGS_GOAL_ARCHIVED",
      goal: archivedResult.rows[0],
      distributions: normalizedDistributions,
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error("Error archiving savings goal:", error);

    return res.status(500).json({
      error: "FAILED_TO_ARCHIVE_SAVINGS_GOAL",
    });
  } finally {
    client.release();
  }
});

export default router;
