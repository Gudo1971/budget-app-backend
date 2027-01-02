import { Router } from "express";
import { pool } from "../lib/db";

function hasValidDecimals(amount: number): boolean {
  return Number.isInteger(Number((amount * 100).toFixed(6)));
}

const router = Router();

// GET /api/savings/allocations/availability
router.get("/availability", async (req, res) => {
  try {
    const { userId } = req.query;

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Databasequery
    const result = await pool.query(
      `
  SELECT
    t.id AS transaction_id,
    t.amount AS bank_amount,
    COALESCE(SUM(a.amount), 0) AS allocated_amount,
    GREATEST(
      0,
      ROUND(ABS(t.amount), 2) -
      ROUND(COALESCE(SUM(a.amount), 0), 2)
    ) AS available_amount
  FROM transactions t
  JOIN categories c
    ON c.id = t.category_id
  LEFT JOIN savings_bank_allocations a
    ON a.transaction_id = t.id
   AND a.user_id = t.user_id
  WHERE t.user_id = $1
    AND c.code = 'savings'
  GROUP BY t.id, t.amount
  ORDER BY t.id DESC
  `,
      [userId],
    );
    return res.json(
      result.rows.map((row) => ({
        transaction_id: Number(row.transaction_id),
        bank_amount: Number(row.bank_amount),
        allocated_amount: Number(row.allocated_amount),
        available_amount: Number(row.available_amount),
      })),
    );
  } catch (error) {
    console.error("Error fetching savings availability:", error);

    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
    });
  }
});

// GET /api/savings/allocations/available

router.get("/available", async (req, res) => {
  try {
    // Controle op het beschikbare bedrag.
    const { userId, transactionId } = req.query;

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    const parsedTransactionId = Number(transactionId);

    if (
      !Number.isSafeInteger(parsedTransactionId) ||
      parsedTransactionId <= 0
    ) {
      return res.status(400).json({
        error: "INVALID_TRANSACTION_ID",
      });
    }
    const transactionResult = await pool.query(
      `
  SELECT id, amount, category_id
  FROM transactions
  WHERE id = $1
    AND user_id = $2
  `,
      [parsedTransactionId, userId],
    );

    if (transactionResult.rows.length === 0) {
      return res.status(404).json({
        error: "TRANSACTION_NOT_FOUND",
      });
    }
    const allocationResult = await pool.query(
      `
  SELECT COALESCE(SUM(amount), 0) AS allocated_amount
  FROM savings_bank_allocations
  WHERE transaction_id = $1
    AND user_id = $2
  `,
      [parsedTransactionId, userId],
    );
    const bankAmount = Number(transactionResult.rows[0].amount);

    const allocatedAmount = Number(allocationResult.rows[0].allocated_amount);

    const availableAmount = Math.max(
      0,
      Math.round(Math.abs(bankAmount) * 100) / 100 -
        Math.round(allocatedAmount * 100) / 100,
    );
    return res.json({
      transaction_id: parsedTransactionId,
      bank_amount: bankAmount,
      allocated_amount: allocatedAmount,
      available_amount: availableAmount,
    });
  } catch (error) {
    console.error("Error fetching available savings allocation:", error);

    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
    });
  }
});

// POST / api/savings/allocationns

router.post("/", async (req, res) => {
  try {
    const {
      userId,
      transaction_id,
      savings_goal_id,
      amount,
      reservation_id = null,
    } = req.body;

    // Hier komen de validatie en koppelingen
    // Gebruiker controleren

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Banktransaction-ID controleren

    if (!Number.isSafeInteger(transaction_id) || transaction_id <= 0) {
      return res.status(400).json({
        error: "INVALID_TRANSACTION_ID",
      });
    }

    // Spaardoel controleren

    if (!Number.isSafeInteger(savings_goal_id) || savings_goal_id <= 0) {
      return res.status(400).json({
        error: "INVALID_SAVINGS_GOAL_ID",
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
        error: "INVALID_ALLOCATION_AMOUNT",
      });
    }

    // Optionele reservering controleren

    if (
      reservation_id !== null &&
      (!Number.isSafeInteger(reservation_id) || reservation_id <= 0)
    ) {
      return res.status(400).json({
        error: "INVALID_RESERVATION_ID",
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const transactionResult = await client.query(
        `
  SELECT id, user_id, amount, category_id
  FROM transactions
  WHERE id = $1 AND user_id = $2
  FOR UPDATE
  `,
        [transaction_id, userId],
      );
      if (transactionResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          error: "TRANSACTION_NOT_FOUND",
        });
      }

      const savingsCategoryResult = await client.query(
        `
  SELECT 1
  FROM categories
  WHERE id = $1
    AND user_id = $2
    AND code = 'savings'
  `,
        [transactionResult.rows[0].category_id, userId],
      );

      if (savingsCategoryResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "TRANSACTION_NOT_SAVINGS",
        });
      }

      const bankAmount = Number(transactionResult.rows[0].amount);

      if (!Number.isFinite(bankAmount) || bankAmount === 0) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "INVALID_BANK_TRANSACTION_AMOUNT",
        });
      }
      const movementType = bankAmount < 0 ? "DEPOSIT" : "WITHDRAWAL";

      const allocateResult = await client.query(
        `
    SELECT COALESCE(SUM(amount), 0) AS
    allocated_amount
    FROM savings_bank_allocations
    WHERE transaction_id = $1
    AND user_id = $2
    `,
        [transaction_id, userId],
      );

      const allocatedAmount = Number(allocateResult.rows[0].allocated_amount);

      const availableAmount = Math.abs(bankAmount) - allocatedAmount;

      if (amount > availableAmount) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "ALLOCATION_EXCEEDS_AVAILABLE_AMOUNT",
        });
      }

      const goalResult = await client.query(
        `
        SELECT id, user_id, current_amount
        FROM savings_goals
        WHERE id = $1 AND user_id = $2
        FOR UPDATE
        `,
        [savings_goal_id, userId],
      );

      if (goalResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          error: "SAVINGS_GOAL_NOT_FOUND",
        });
      }

      const currentAmount = Number(goalResult.rows[0].current_amount);

      if (movementType === "WITHDRAWAL" && amount > currentAmount) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "INSUFFICIENT_SAVINGS_BALANCE",
        });
      }

      if (reservation_id !== null && movementType === "WITHDRAWAL") {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "WITHDRAWAL_CANNOT_CONFIRM_RESERVATION",
        });
      }

      if (reservation_id !== null) {
        const reservationResult = await client.query(
          `
    SELECT
      id,
      user_id,
      savings_goal_id,
      reserved_amount,
      cancelled_amount
    FROM savings_reservations
    WHERE id = $1 AND user_id = $2
    FOR UPDATE
    `,
          [reservation_id, userId],
        );

        if (reservationResult.rows.length === 0) {
          await client.query("ROLLBACK");

          return res.status(404).json({
            error: "SAVINGS_RESERVATION_NOT_FOUND",
          });
        }

        const reservation = reservationResult.rows[0];

        if (
          reservation.savings_goal_id !== null &&
          Number(reservation.savings_goal_id) !== savings_goal_id
        ) {
          await client.query("ROLLBACK");

          return res.status(400).json({
            error: "RESERVATION_GOAL_MISMATCH",
          });
        }
        const confirmedResult = await client.query(
          `
  SELECT COALESCE(SUM(amount), 0) AS confirmed_amount
  FROM savings_bank_allocations
  WHERE reservation_id = $1
    AND user_id = $2
  `,
          [reservation_id, userId],
        );

        const confirmedCents = Math.round(
          Number(confirmedResult.rows[0].confirmed_amount) * 100,
        );

        const reservedCents = Math.round(
          Number(reservation.reserved_amount) * 100,
        );

        const cancelledCents = Math.round(
          Number(reservation.cancelled_amount) * 100,
        );

        const remainingReservationCents =
          reservedCents - cancelledCents - confirmedCents;

        const amountCents = Math.round(amount * 100);

        if (amountCents > remainingReservationCents) {
          await client.query("ROLLBACK");

          return res.status(400).json({
            error: "ALLOCATION_EXCEEDS_RESERVATION",
          });
        }
      }

      const allocationResult = await client.query(
        `
  INSERT INTO savings_bank_allocations (
    user_id,
    transaction_id,
    reservation_id,
    savings_goal_id,
    amount
  )
  VALUES ($1, $2, $3, $4, $5)
  RETURNING id
  `,
        [userId, transaction_id, reservation_id, savings_goal_id, amount],
      );

      const allocationId = allocationResult.rows[0].id;

      const movementAmount = movementType === "DEPOSIT" ? amount : -amount;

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
          savings_goal_id,
          movementAmount,
          movementType,
          "BANK_TRANSACTION",
          String(allocationId),
        ],
      );
      const updatedGoalResult = await client.query(
        `
  UPDATE savings_goals
  SET
    current_amount = current_amount + $1,
    updated_at = NOW()
  WHERE id = $2 AND user_id = $3
  RETURNING current_amount
  `,
        [movementAmount, savings_goal_id, userId],
      );
      // Hier komen de controles en koppelingen.

      await client.query("COMMIT");

      return res.status(201).json({
        allocation_id: allocationId,
        savings_goal_id,
        movement_type: movementType,
        amount: movementAmount,
        current_amount: updatedGoalResult.rows[0].current_amount,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error creating savings allocation: ", error);
    return res.status(500).json({
      error: "FAILED_TO_CREATE_SAVINGS_ALLOCATION",
    });
  }
});
export default router;
