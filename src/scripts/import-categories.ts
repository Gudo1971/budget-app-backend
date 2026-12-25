import fs from "fs";
import { pool } from "../lib/db";
import { synchronizeCategorySequenceSql } from "../lib/categorySequence";
import { generateColor } from "../utils/generateColor";

export async function importCategoriesCsv(filePath: string) {
  const rows = fs.readFileSync(filePath, "utf8").split("\n");

  // Skip header
  rows.shift();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE categories IN SHARE ROW EXCLUSIVE MODE");

    for (const row of rows) {
      if (!row.trim()) continue; // ⭐ skip lege regels

      const parts = row.split(",");

      if (parts.length < 4) {
        console.log("⚠️ Skipping invalid row:", row);
        continue; // ⭐ skip incomplete regels
      }

      const [id, userId, name, type] = parts.map((p) => p?.trim() ?? "");

      if (!id || !userId || !name || !type) {
        console.log("⚠️ Skipping row with missing fields:", row);
        continue; // ⭐ skip regels met lege velden
      }

      await client.query(
        `
        INSERT INTO categories (id, user_id, name, type, color)
        VALUES ($1, $2, $3, $4, $5)
        `,
        [Number(id), userId, name, type, generateColor()],
      );
    }

    await client.query(synchronizeCategorySequenceSql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  console.log("✅ Categories imported with colors");
}
