import { pool } from "../../../lib/db";
import { normalizeMerchant } from "../../../shared/services/normalizeMerchant";
import type { PoolClient } from "pg";

export async function setManualMerchantCategory(
  client: PoolClient,
  userId: string,
  merchant: string,
  categoryId: number,
): Promise<boolean> {
  const norm = normalizeMerchant(merchant).key;
  if (!norm || norm === "onbekend") return false;

  await client.query(
    `
    INSERT INTO merchant_memory (user_id, merchant, category_id, confidence)
    VALUES ($1, $2, $3, 1.0)
    ON CONFLICT (user_id, merchant) DO UPDATE SET
      category_id = EXCLUDED.category_id,
      confidence = EXCLUDED.confidence
    `,
    [userId, norm, categoryId],
  );
  return true;
}

export async function getCategoryForMerchant(
  userId: string,
  merchant: string,
): Promise<{ category_id: number; confidence: number } | null> {
  const norm = normalizeMerchant(merchant).key;

  const result = await pool.query(
    `
    SELECT category_id, confidence::float8 AS confidence
    FROM merchant_memory
    WHERE user_id = $1
      AND merchant = $2
    `,
    [userId, norm],
  );

  const memory = result.rows[0] as
    | { category_id: number; confidence: number }
    | undefined;
  if (memory && !Number.isFinite(memory.confidence)) {
    console.warn("Invalid merchant confidence; it will be reset on update.");
  }
  return memory ?? null;
}

export async function upsertMerchantMemory(
  userId: string,
  merchant: string,
  categoryId: number,
) {
  const norm = normalizeMerchant(merchant).key;

  await pool.query(
    `
    INSERT INTO merchant_memory (user_id, merchant, category_id, confidence)
    VALUES ($1, $2, $3, 1.0)
    ON CONFLICT (user_id, merchant) DO UPDATE SET
      category_id = EXCLUDED.category_id,
      confidence = CASE
        WHEN merchant_memory.confidence = 'NaN'::numeric THEN 0.5
        WHEN merchant_memory.category_id = EXCLUDED.category_id
          THEN LEAST(1.0, merchant_memory.confidence + 0.1)
        ELSE GREATEST(0.0, merchant_memory.confidence - 0.3)
      END
    `,
    [userId, norm, categoryId],
  );
}
