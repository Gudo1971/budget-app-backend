import { Router, Request, Response } from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import { pool } from "../../lib/db";

import smartUploadReceipt from "./upload";
import confirmLinkRoute from "./confirmLink";
import { matchingService } from "../../services/matching/matching.service";
import { normalizeMerchant } from "../../shared/services/normalizeMerchant";

import cloudinary from "../../lib/cloudinary";
import { getReceiptStorageType } from "../../lib/receiptStorage";

const router = Router();
const USER_ID = "demo-user";

const userUploadDir = path.join(process.cwd(), "uploads", USER_ID);
fs.mkdirSync(userUploadDir, { recursive: true });

// Smart upload: bestand in geheugen
const smartUpload = multer({
  storage: multer.memoryStorage(),
});

// Bulk upload: bestand lokaal opslaan
const bulkUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, userUploadDir),
    filename: (req, file, cb) => {
      const unique = Date.now() + "-" + Math.round(Math.random() * 1e9);
      const ext = path.extname(file.originalname);
      cb(null, unique + ext);
    },
  }),
});

type ReceiptRecord = {
  id: number;
  filename: string;
  original_name: string;
  uploaded_at: string;
  user_id: string;
  status: string;
  transaction_id?: number | null;
  ocrText?: string | null;
  aiResult?: string | null;
};

// ------------------------------------------------------------
// GET /receipts → alle bonnen
// ------------------------------------------------------------
router.get("/", async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      `
      SELECT 
        id, 
        filename, 
        original_name, 
        uploaded_at, 
        status,
        transaction_id,
        ocrText, 
        aiResult 
      FROM receipts 
      WHERE user_id = $1 
      ORDER BY uploaded_at DESC
      `,
      [USER_ID],
    );

    res.json(result.rows as ReceiptRecord[]);
  } catch (err) {
    console.error("GET /receipts error:", err);
    res.status(500).json({ error: "Failed to fetch receipts" });
  }
});

// ------------------------------------------------------------
// GET /receipts/:id → één bon
// ------------------------------------------------------------
router.get("/:id", async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    const result = await pool.query(
      `
      SELECT 
        id, 
        filename, 
        original_name, 
        uploaded_at, 
        status,
        transaction_id,
        ocrText, 
        aiResult 
      FROM receipts 
      WHERE id = $1 AND user_id = $2
      `,
      [id, USER_ID],
    );

    const receipt = result.rows[0] as ReceiptRecord | undefined;

    if (!receipt) return res.status(404).json({ error: "Receipt not found" });

    res.json(receipt);
  } catch (err) {
    console.error("GET /receipts/:id error:", err);
    res.status(500).json({ error: "Failed to fetch receipt" });
  }
});

// ------------------------------------------------------------
// GET /receipts/:id/file → download
// ------------------------------------------------------------
router.get("/:id/file", async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    const result = await pool.query(
      `
      SELECT 
        id, 
        filename, 
        original_name, 
        uploaded_at, 
        status,
        transaction_id,
        ocrText, 
        aiResult 
      FROM receipts 
      WHERE id = $1 AND user_id = $2
      `,
      [id, USER_ID],
    );

    const receipt = result.rows[0] as ReceiptRecord | undefined;

    if (!receipt) return res.status(404).json({ error: "Receipt not found" });
    // Controleer waar de bon is opgeslagen
    const storageType = getReceiptStorageType(receipt.filename);

    if (storageType === "cloudinary") {
      const imageUrl = cloudinary.url(receipt.filename, {
        secure: true,
        resource_type: "image",
      });

      return res.redirect(imageUrl);
    }

    const filePath = path.join(userUploadDir, receipt.filename);
    if (!fs.existsSync(filePath))
      return res.status(404).json({ error: "File not found" });

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${receipt.original_name}"`,
    );
    res.setHeader("Content-Type", "application/octet-stream");

    res.sendFile(filePath);
  } catch (err) {
    console.error("GET /receipts/:id/file error:", err);
    res.status(500).json({ error: "Failed to fetch receipt file" });
  }
});

// ------------------------------------------------------------
// POST /receipts/upload → BULK UPLOAD
// ------------------------------------------------------------
router.post(
  "/upload-bulk",
  bulkUpload.array("files", 20),
  async (req: Request, res: Response) => {
    const files = req.files as Express.Multer.File[];

    if (!files || files.length === 0)
      return res.status(400).json({ error: "No files uploaded" });

    try {
      for (const file of files) {
        await pool.query(
          `
          INSERT INTO receipts 
          (filename, original_name, user_id, status) 
          VALUES ($1, $2, $3, 'pending')
          `,
          [file.filename, file.originalname, USER_ID],
        );
      }

      const result = await pool.query(
        `
        SELECT 
          id, 
          filename, 
          original_name, 
          uploaded_at, 
          status,
          transaction_id,
          ocrText, 
          aiResult 
        FROM receipts 
        WHERE user_id = $1 
        ORDER BY uploaded_at DESC
        `,
        [USER_ID],
      );

      res.json({
        message: "Receipts uploaded",
        receipts: result.rows as ReceiptRecord[],
      });
    } catch (err) {
      console.error("POST /receipts/upload-bulk error:", err);
      res.status(500).json({ error: "Failed to upload receipts" });
    }
  },
);

// ------------------------------------------------------------
// POST /receipts/upload/smart → SLIMME UPLOAD
// ------------------------------------------------------------
router.post("/upload/smart", smartUpload.single("file"), smartUploadReceipt);

// ------------------------------------------------------------
// DELETE /receipts/:id
// ------------------------------------------------------------
router.delete("/:id", async (req: Request, res: Response) => {
  const { id } = req.params;
  let client;
  let transactionActive = false;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionActive = true;

    const result = await client.query(
      `
      SELECT 
        id, 
        filename, 
        original_name, 
        uploaded_at, 
        status,
        transaction_id,
        ocrText, 
        aiResult 
      FROM receipts 
      WHERE id = $1 AND user_id = $2
      `,
      [id, USER_ID],
    );

    const receipt = result.rows[0] as ReceiptRecord | undefined;

    if (!receipt) {
      await client.query("ROLLBACK");
      transactionActive = false;

      return res.status(404).json({ error: "Receipt not found" });
    }
    await client.query(
      `
      UPDATE transactions
      SET receipt_id = NULL
      WHERE receipt_id = $1
        AND user_id =$2
      `,
      [id, USER_ID],
    );

    await client.query(
      `
      DELETE FROM receipts 
      WHERE id = $1 AND user_id = $2
      `,
      [id, USER_ID],
    );
    await client.query("COMMIT");
    transactionActive = false;

    // Bepaal waar de bon is opgeslagen
    const storageType = getReceiptStorageType(receipt.filename);

    try {
      if (storageType === "cloudinary") {
        // Verwijder afbeelding uit Cloudinary
        const result = await cloudinary.uploader.destroy(receipt.filename, {
          resource_type: "image",
        });

        console.log("Cloudinary deletion result:", result);
      } else {
        // Verwijder lokaal opgeslagen afbeelding
        const filename = path.basename(receipt.filename);
        const filePath = path.join(userUploadDir, filename);

        await fs.promises.unlink(filePath);
      }
    } catch (fileError) {
      if (
        storageType === "local" &&
        (fileError as NodeJS.ErrnoException).code === "ENOENT"
      ) {
        console.log("Receipt file already missing:", receipt.filename);
      } else {
        console.error("Failed to delete receipt file:", fileError);
      }
    }
    res.json({ message: "Receipt deleted" });
  } catch (err) {
    if (client && transactionActive) {
      try {
        await client.query("ROLLBACK");
        transactionActive = false;
      } catch (rollbackError) {
        console.error("ROLLBACK failed:", rollbackError);
      }
    }
    console.error("DELETE /receipts/:id error:", err);
    res.status(500).json({ error: "Failed to delete receipt" });
  } finally {
    client?.release();
  }
});

// ------------------------------------------------------------
// PUT /receipts/:id/confirm-link → koppel aan transactie
// ------------------------------------------------------------
router.use("/", confirmLinkRoute);

// ------------------------------------------------------------
// GET /receipts/:id/match → AI matchen met transacties (v2)
// ------------------------------------------------------------
router.get("/:id/match", async (req: Request, res: Response) => {
  const { id } = req.params;

  try {
    const result = await pool.query(
      `
      SELECT 
        id, 
        filename, 
        original_name, 
        uploaded_at, 
        status,
        transaction_id,
        ocrText, 
        aiResult 
      FROM receipts 
      WHERE id = $1 AND user_id = $2
      `,
      [id, USER_ID],
    );

    const receipt = result.rows[0] as ReceiptRecord | undefined;

    if (!receipt) {
      return res.status(404).json({ error: "Receipt not found" });
    }

    let extracted: any;
    try {
      extracted = JSON.parse(receipt.aiResult ?? "{}");
    } catch {
      extracted = {};
    }

    if (!extracted.total || !extracted.merchant) {
      return res.status(400).json({
        error: "Receipt has no merchant or total. AI analysis may have failed.",
      });
    }

    if (!extracted.date) {
      extracted.date = new Date().toISOString().split("T")[0];
    }

    const normMerchant = normalizeMerchant(extracted.merchant);

    const matchResult = await matchingService.findMatch(
      {
        receiptId: receipt.id,
        amount: extracted.total,
        date: extracted.date,
        merchant: normMerchant.key,
        merchant_raw: normMerchant.display,
      },
      USER_ID,
    );

    return res.json(matchResult);
  } catch (err) {
    console.error("GET /receipts/:id/match error:", err);
    res.status(500).json({ error: "Failed to match receipt" });
  }
});

export default router;
