import { Router } from "express";
import { pool } from "../lib/db";

const router = Router();

// POST /api/savings/reservations/:id/cancel
router.post("/:id/cancel", async (req, res) => {
  try {
    const reservationId = Number(req.params.id);
    const { userId, amount } = req.body;

    // Reserverings-ID controleren
    if (!Number.isSafeInteger(reservationId) || reservationId <= 0) {
      return res.status(400).json({
        error: "INVALID_RESERVATION_ID",
      });
    }

    // Gebruiker controleren
    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Annuleringsbedrag controleren
    if (
      typeof amount !== "number" ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      !Number.isInteger(Number((amount * 100).toFixed(6)))
    ) {
      return res.status(400).json({
        error: "INVALID_CANCELLATION_AMOUNT",
      });
    }
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const reservationResult = await client.query(
        `
  SELECT
    id,
    user_id,
    reserved_amount,
    cancelled_amount
  FROM savings_reservations
  WHERE id = $1 AND user_id = $2
  FOR UPDATE
  `,
        [reservationId, userId],
      );

      if (reservationResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          error: "SAVINGS_RESERVATION_NOT_FOUND",
        });
      }
      const reservation = reservationResult.rows[0];

      const confirmedResult = await client.query(
        `
  SELECT COALESCE(SUM(amount), 0) AS confirmed_amount
  FROM savings_bank_allocations
  WHERE reservation_id = $1
    AND user_id = $2
  `,
        [reservationId, userId],
      );

      const confirmedAmount = Number(confirmedResult.rows[0].confirmed_amount);

      const remainingAmount =
        Number(reservation.reserved_amount) -
        Number(reservation.cancelled_amount) -
        confirmedAmount;

      if (amount > remainingAmount) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          error: "CANCELLATION_EXCEEDS_REMAINING",
        });
      }
      const updateResult = await client.query(
        `
  UPDATE savings_reservations
  SET cancelled_amount = cancelled_amount + $1
  WHERE id = $2 AND user_id = $3
  RETURNING
    id,
    reserved_amount,
    cancelled_amount
  `,
        [amount, reservationId, userId],
      );

      await client.query("COMMIT");

      return res.status(200).json({
        reservation_id: updateResult.rows[0].id,
        reserved_amount: updateResult.rows[0].reserved_amount,
        cancelled_amount: updateResult.rows[0].cancelled_amount,
        remaining_amount: remainingAmount - amount,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Error cancelling savings reservation:", error);

    return res.status(500).json({
      error: "FAILED_TO_CANCEL_SAVINGS_RESERVATION",
    });
  }
});

export default router;
