type Queryable = {
  query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }>;
};

export function isMonthOver(month: string, now = new Date()) {
  // "sv-SE" formats as YYYY-MM, so months compare as strings.
  const currentMonth = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Amsterdam",
    year: "numeric",
    month: "2-digit",
  }).format(now);
  return month < currentMonth;
}

// The amount rolled over INTO this month; it is included in total_budget.
export async function getRollover(db: Queryable, month: string) {
  const result = await db.query(
    `SELECT amount FROM rollovers WHERE month = $1`,
    [month],
  );
  return result.rows[0] ? Number(result.rows[0].amount) : 0;
}

// A month is settled once its remainder was rolled over or saved.
export async function isSettled(db: Queryable, month: string, nextMonth: string) {
  if (await getRollover(db, nextMonth)) return true;
  const result = await db.query(
    `SELECT 1 FROM savings WHERE source_month = $1`,
    [month],
  );
  return result.rows.length > 0;
}

// Budget minus this month's expenses, based on the current transactions.
export async function getRemaining(
  db: Queryable,
  budget: {
    month: string;
    total_budget: number | string;
    remaining: number | string | null;
  },
) {
  const { month } = budget;
  if (isMonthOver(month)) {
    // A stored 0 marks months that were settled before this was recorded.
    const closed = budget.remaining !== null && Number(budget.remaining) === 0;
    if (closed || (await isSettled(db, month, getNextMonth(month)))) return 0;
  }
  const result = await db.query(
    `SELECT COALESCE(SUM(-amount), 0) AS expenses FROM transactions WHERE amount < 0 AND TO_CHAR(transaction_date, 'YYYY-MM') = $1`,
    [month],
  );
  const cents =
    Math.round(Number(budget.total_budget) * 100) -
    Math.round(Number(result.rows[0].expenses) * 100);
  return cents / 100;
}

export function getNextMonth(month: string) {
  const [year, m] = month.split("-").map(Number);
  return m === 12
    ? `${String(year + 1).padStart(4, "0")}-01`
    : `${String(year).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;
}

export async function recordRollover(
  db: Queryable,
  month: string,
  amount: number | string,
) {
  await db.query(`INSERT INTO rollovers (month, amount) VALUES ($1, $2)`, [
    month,
    amount,
  ]);
}
