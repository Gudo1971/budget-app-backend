import { Router } from "express";
import { pool } from "../lib/db";

const router = Router();

// GET /api/savings/balance
router.get("/", async (req, res) => {
  try {
    //  validatie en berekening.
    const { userId, month } = req.query;

    if (typeof userId !== "string" || userId.trim() === "") {
      return res.status(400).json({
        error: "INVALID_USER_ID",
      });
    }

    if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({
        error: "IVALID_MONTH",
      });
    }

    const [year, monthNumber] = month.split("-").map(Number);

    const nextYear = monthNumber === 12 ? year + 1 : year;
    const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;

    const nextMonthStart = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
    const result = await pool.query(
      `
  SELECT COALESCE(SUM(amount), 0) AS total_balance
  FROM savings_movements
  WHERE user_id = $1
    AND created_at < ($2::date AT TIME ZONE 'Europe/Amsterdam')
  `,
      [userId, nextMonthStart],
    );
    return res.json({
      month,
      total_balance: Number(result.rows[0].total_balance),
    });
  } catch (error) {
    console.error("Error fetching savings balance:", error);

    return res.status(500).json({
      error: "INTERNAL_SERVER_ERROR",
    });
  }
});

export default router;
