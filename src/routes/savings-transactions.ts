import { Router } from "express";
import { pool } from "../lib/db";

const router = Router();

// GET /api/savings/transactions
router.get("/", async (req, res) => {
  try {
    const { userId } = req.query;

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // Transactiegeschiedenis ophalen
    const result = await pool.query(
      `
      SELECT
        sm.id,
        sm.savings_goal_id,
        sg.name AS savings_goal_name,
        sm.amount,
        sm.movement_type,
        sm.source_type,
        sm.source_reference,
        sm.comment,
        sm.comment_updated_at,
        sm.created_at,
        SUM(sm.amount) OVER (
          PARTITION BY sm.savings_goal_id
          ORDER BY sm.created_at, sm.id
          ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS balance_after
      FROM savings_movements sm
      LEFT JOIN savings_goals sg
        ON sg.id = sm.savings_goal_id
       AND sg.user_id = sm.user_id
      WHERE sm.user_id = $1
      ORDER BY sm.created_at DESC, sm.id DESC
      `,
      [userId],
    );

    // Interne verplaatsingen groeperen
    const transfers = new Map<string, typeof result.rows>();

    for (const movement of result.rows) {
      if (
        movement.source_type === "INTERNAL_TRANSFER" &&
        movement.source_reference
      ) {
        const reference = movement.source_reference;

        if (!transfers.has(reference)) {
          transfers.set(reference, []);
        }

        transfers.get(reference)!.push(movement);
      }
    }

    // Twee mutaties samenvoegen tot één transactie
    const combinedTransfers = [];

    for (const [reference, movements] of transfers) {
      const outgoing = movements.find(
        (movement) => movement.movement_type === "TRANSFER_OUT",
      );

      const incoming = movements.find(
        (movement) => movement.movement_type === "TRANSFER_IN",
      );

      if (!outgoing || !incoming || movements.length !== 2) {
        console.warn("Incomplete savings transfer:", reference);
        continue;
      }

      combinedTransfers.push({
        from_balance_after: outgoing.balance_after,
        to_balance_after: incoming.balance_after,
        id: reference,
        type: "INTERNAL_TRANSFER",
        from_goal_id: outgoing.savings_goal_id,
        from_goal_name: outgoing.savings_goal_name,
        to_goal_id: incoming.savings_goal_id,
        to_goal_name: incoming.savings_goal_name,
        amount: Math.abs(Number(outgoing.amount)),
        comment: outgoing.comment,
        comment_updated_at: outgoing.comment_updated_at,
        created_at: outgoing.created_at,
      });
    }

    // Overige spaarmutaties behouden
    const otherMovements = result.rows.filter(
      (movement) => movement.source_type !== "INTERNAL_TRANSFER",
    );

    // Alles chronologisch sorteren
    const transactions = [...combinedTransfers, ...otherMovements].sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );

    return res.status(200).json(transactions);
  } catch (error) {
    console.error("Error fetching savings transactions:", error);

    return res.status(500).json({
      error: "FAILED_TO_FETCH_SAVINGS_TRANSACTIONS",
    });
  }
});

// PATCH /api/savings/transactions/:id/comment
router.patch("/:id/comment", async (req, res) => {
  try {
    const { id } = req.params;
    const { userId, comment } = req.body;

    // Gebruiker valideren
    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    // UUID herkennen
    const isInternalTransfer =
      typeof id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        id,
      );

    const transactionId = Number(id);

    // Numerieke ID valideren
    if (
      !isInternalTransfer &&
      (!Number.isSafeInteger(transactionId) || transactionId <= 0)
    ) {
      return res.status(400).json({
        error: "INVALID_TRANSACTION_ID",
      });
    }

    // Commentaar valideren
    if (comment !== null && typeof comment !== "string") {
      return res.status(400).json({
        error: "INVALID_TRANSACTION_COMMENT",
      });
    }

    // Commentaar normaliseren
    const normalizedComment =
      typeof comment === "string" ? comment.trim() || null : null;

    // Interne verplaatsing aanpassen
    if (isInternalTransfer) {
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        // Beide mutaties ophalen en vergrendelen
        const transferCheck = await client.query(
          `
          SELECT id, movement_type
          FROM savings_movements
          WHERE source_reference = $1
            AND source_type = 'INTERNAL_TRANSFER'
            AND user_id = $2
          ORDER BY id
          FOR UPDATE
          `,
          [id, userId],
        );

        const movements = transferCheck.rows;

        // Controleren of beide mutaties aanwezig zijn
        const hasOutgoing = movements.some(
          (movement) => movement.movement_type === "TRANSFER_OUT",
        );

        const hasIncoming = movements.some(
          (movement) => movement.movement_type === "TRANSFER_IN",
        );

        if (movements.length !== 2 || !hasOutgoing || !hasIncoming) {
          await client.query("ROLLBACK");

          return res.status(409).json({
            error: "INCOMPLETE_INTERNAL_TRANSFER",
          });
        }

        // Commentaar van beide mutaties bijwerken
        const transferResult = await client.query(
          `
          UPDATE savings_movements
          SET
            comment = $1,
            comment_updated_at = NOW()
          WHERE source_reference = $2
            AND source_type = 'INTERNAL_TRANSFER'
            AND user_id = $3
          RETURNING
            id,
            savings_goal_id,
            movement_type,
            comment,
            comment_updated_at
          `,
          [normalizedComment, id, userId],
        );

        // Extra controle op het aantal bijgewerkte mutaties
        if (transferResult.rows.length !== 2) {
          await client.query("ROLLBACK");

          return res.status(409).json({
            error: "INCOMPLETE_INTERNAL_TRANSFER",
          });
        }

        // Wijzigingen definitief opslaan
        await client.query("COMMIT");

        return res.status(200).json({
          id,
          type: "INTERNAL_TRANSFER",
          comment: normalizedComment,
          comment_updated_at: transferResult.rows[0].comment_updated_at,
        });
      } catch (error) {
        // Bij fouten wijzigingen terugdraaien
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          console.error(
            "Error rolling back savings transfer comment:",
            rollbackError,
          );
        }

        throw error;
      } finally {
        // Databaseverbinding altijd vrijgeven
        client.release();
      }
    }

    // Gewone spaarmutatie aanpassen
    const result = await pool.query(
      `
      UPDATE savings_movements
      SET
        comment = $1,
        comment_updated_at = NOW()
      WHERE id = $2
        AND user_id = $3
      RETURNING
        id,
        savings_goal_id,
        comment,
        comment_updated_at
      `,
      [normalizedComment, transactionId, userId],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "SAVINGS_TRANSACTION_NOT_FOUND",
      });
    }

    return res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error("Error updating savings transaction comment:", error);

    return res.status(500).json({
      error: "FAILED_TO_UPDATE_SAVINGS_COMMENT",
    });
  }
});

export default router;
