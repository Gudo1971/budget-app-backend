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
    //  transactie geschiedenis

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

      //  samengevoegde transactieobject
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
    const otherMovements = result.rows.filter(
      (movement) => movement.source_type !== "INTERNAL_TRANSFER",
    );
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
// Haalt de geschiedenis van spaartransacties op

export default router;
