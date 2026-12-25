import crypto from "crypto";
import fs from "fs";
import { Request, Response } from "express";
import { pool } from "../../lib/db";
import { MatchDuplicate } from "../../shared/types/matching";
import cloudinary from "../../lib/cloudinary";
import { uploadReceiptToCloudinary } from "../../lib/uploadReceiptToCloudinary";
console.log(">>> SMART UPLOAD ROUTE ACTIVE <<<");

const USER_ID = "demo-user";

type RawDuplicateRow = {
  receiptid: number;
  transactionid: number | null;
  id: number | null;
  amount: number | null;
  date: string | null;
  merchant: string | null;
};

export default async function smartUploadReceipt(req: Request, res: Response) {
  try {
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const transactionId = req.body.transactionId
      ? Number(req.body.transactionId)
      : null;

    // 1. HASH BEREKENEN
    const fileBuffer = file.buffer;
    const imageHash = crypto
      .createHash("sha256")
      .update(fileBuffer)
      .digest("hex");

    //  BRANCH 1 — BON KOPPELEN AAN BESTAANDE TRANSACTIE
    if (transactionId) {
      console.log(
        ">>> Upload gekoppeld aan bestaande transactie:",
        transactionId,
      );
      // Controleer of de transactie bestaat en bij de gebruiker hoort
      const transactionCheck = await pool.query(
        `
  SELECT id
  FROM transactions
  WHERE id = $1 AND user_id = $2
  `,
        [transactionId, USER_ID],
      );

      if (transactionCheck.rows.length === 0) {
        return res.status(404).json({
          error: "Transaction not found",
        });
      }
      // Upload de bon naar Cloudinary
      const cloudinaryResult = await uploadReceiptToCloudinary(fileBuffer);
      // Gebruik één databaseverbinding voor beide queries
      let client;

      try {
        client = await pool.connect();
      } catch (connectionError) {
        console.error("Database connection failed:", connectionError);

        // Cloudinary-afbeelding opruimen
        try {
          await cloudinary.uploader.destroy(cloudinaryResult.public_id, {
            resource_type: "image",
          });
        } catch (cleanupError) {
          console.error("Cloudinary cleanup failed:", cleanupError);
        }

        return res.status(500).json({
          error: "Failed to connect to database",
        });
      }
      let committed = false;

      try {
        // 1. Start database-transactie
        await client.query("BEGIN");

        // 2. Bon opslaan
        const insertResult = await client.query(
          `
    INSERT INTO receipts
    (filename, original_name, user_id, status, imageHash, transaction_id)
    VALUES ($1, $2, $3, 'processed', $4, $5)
    RETURNING id
    `,
          [
            cloudinaryResult.public_id,
            file.originalname,
            USER_ID,
            imageHash,
            transactionId,
          ],
        );

        const receiptId = insertResult.rows[0].id;

        // 3. Transactie koppelen aan bon
        await client.query(
          `
    UPDATE transactions
    SET receipt_id = $1
    WHERE id = $2 AND user_id = $3
    `,
          [receiptId, transactionId, USER_ID],
        );

        // 4. Beide databasewijzigingen bevestigen
        await client.query("COMMIT");
        committed = true;

        return res.json({
          action: "linked",
          receiptId,
          transactionId,
          url: cloudinaryResult.secure_url,
          summary: "Bon gekoppeld aan bestaande transactie",
        });
      } catch (error) {
        // 5. Databasewijzigingen terugdraaien
        if (!committed) {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            console.error("Rollback failed:", rollbackError);
          }

          // 6. Geüploade afbeelding opruimen
          try {
            await cloudinary.uploader.destroy(cloudinaryResult.public_id);
          } catch (cleanupError) {
            console.error("Cloudinary cleanup failed:", cleanupError);
          }
        }

        console.error("Receipt linking failed:", error);

        return res.status(500).json({
          error: "Failed to link receipt",
        });
      } finally {
        // 7. Databaseverbinding vrijgeven
        client.release();
      }
    } // Einde Branch 1: if (transactionId)

    // ⭐ BRANCH 2 — NORMALE SMART UPLOAD FLOW
    // 2. DUPLICATE CHECK
    const duplicateResult = await pool.query(
      `
      SELECT 
        r.id AS receiptId,
        r.transaction_id AS transactionId,
        t.id AS id,
        t.amount AS amount,
        t.transaction_date AS date,
        t.merchant AS merchant
      FROM receipts r
      LEFT JOIN transactions t ON r.transaction_id = t.id
      WHERE r.imageHash = $1 AND r.user_id = $2
      `,
      [imageHash, USER_ID],
    );

    const duplicate = duplicateResult.rows[0] as RawDuplicateRow | undefined;

    if (duplicate) {
      return res.json({
        action: "duplicate",
        duplicate,
        summary: "Deze bon is al geüpload",
      });
    }
    // Upload nieuwe bon naar Cloudinary
    const cloudinaryResult = await uploadReceiptToCloudinary(fileBuffer);

    // 3. NIEUWE RECEIPT OPSLAAN
    try {
      const insertNew = await pool.query(
        `
    INSERT INTO receipts
    (filename, original_name, user_id, status, imageHash)
    VALUES ($1, $2, $3, 'pending', $4)
    RETURNING id
    `,
        [cloudinaryResult.public_id, file.originalname, USER_ID, imageHash],
      );

      const receiptId = insertNew.rows[0].id;

      // 4. TERUGSTUREN
      return res.json({
        action: "uploaded",
        receiptId,
        url: cloudinaryResult.secure_url,
        summary: "Bon geüpload en klaar voor analyse",
      });
    } catch (dbError) {
      console.error("Receipt database insert failed:", dbError);

      // Cloudinary-afbeelding opruimen
      try {
        await cloudinary.uploader.destroy(cloudinaryResult.public_id, {
          resource_type: "image",
        });
      } catch (cleanupError) {
        console.error("Cloudinary cleanup failed:", cleanupError);
      }

      return res.status(500).json({
        error: "Failed to save receipt",
      });
    }
  } catch (err) {
    console.error("Upload error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
