import { CATEGORY_MAP } from "./categoryMap";
import {
  getCategoryForMerchant,
  upsertMerchantMemory,
} from "../merchantMemory/service/merchantMemory.service";
import { pool } from "../../lib/db";
export async function resolveCategory(
  userId: string,
  merchant: string,
  description: string,
  amount: number,
) {
  const merchantKey = merchant.toLowerCase();
  const desc = description.toLowerCase();
  const isSavingsTransaction =
    merchantKey.includes("spaarrekening") ||
    desc.includes("naar sparen") ||
    desc.includes("van spaarrekening") ||
    desc.includes("spaaroverboeking");

  if (isSavingsTransaction) {
    const result = await pool.query(
      `
    SELECT id
    FROM categories
    WHERE user_id = $1
      AND code = 'savings'
    LIMIT 1
    `,
      [userId],
    );

    if (result.rows.length > 0) {
      return {
        category_id: result.rows[0].id,
        confidence: 1,
        source: "savings-category",
      };
    }
  }

  // 1. Merchant memory (ASYNC!)
  const memory = await getCategoryForMerchant(userId, merchantKey);

  if (memory) {
    return {
      category_id: memory.category_id,
      confidence: memory.confidence,
      source: "merchant-memory",
    };
  }

  // 2. Keyword matching (merchant first)
  for (const [keyword, categoryId] of Object.entries(CATEGORY_MAP)) {
    if (merchantKey.includes(keyword)) {
      await upsertMerchantMemory(userId, merchantKey, categoryId);
      return {
        category_id: categoryId,
        confidence: 0.6,
        source: "keyword-merchant",
      };
    }
  }

  // 3. Keyword matching (description)
  for (const [keyword, categoryId] of Object.entries(CATEGORY_MAP)) {
    if (desc.includes(keyword)) {
      await upsertMerchantMemory(userId, merchantKey, categoryId);
      return {
        category_id: categoryId,
        confidence: 0.6,
        source: "keyword-description",
      };
    }
  }

  // 4. Fallback → Overig (13)
  return {
    category_id: 13,
    confidence: 0.1,
    source: "fallback",
  };
}
export async function previewCategory(
  userId: string,
  merchant: string,
  description: string,
  amount: number,
) {
  //  alleen-lezen categorieherkenning.
  const merchantKey = merchant.toLowerCase();
  const desc = description.toLowerCase();
  const isSavingsTransaction =
    merchantKey.includes("spaarrekening") ||
    desc.includes("naar sparen") ||
    desc.includes("van spaarrekening") ||
    desc.includes("spaaroverboeking");

  if (isSavingsTransaction) {
    const result = await pool.query(
      `
    SELECT id
    FROM categories
    WHERE user_id = $1
      AND code = 'savings'
    LIMIT 1
    `,
      [userId],
    );

    if (result.rows.length > 0) {
      return {
        category_id: result.rows[0].id,
        confidence: 1,
        source: "savings-category",
      };
    }
  }
  const memory = await getCategoryForMerchant(userId, merchantKey);

  if (memory) {
    return {
      category_id: memory.category_id,
      confidence: memory.confidence,
      source: "merchant-memory",
    };
  }
  // 2. Keywordherkenning op merchant
  for (const [keyword, categoryId] of Object.entries(CATEGORY_MAP)) {
    if (merchantKey.includes(keyword)) {
      return {
        category_id: categoryId,
        confidence: 0.6,
        source: "keyword-merchant",
      };
    }
  }

  // 3. Keywordherkenning op omschrijving
  for (const [keyword, categoryId] of Object.entries(CATEGORY_MAP)) {
    if (desc.includes(keyword)) {
      return {
        category_id: categoryId,
        confidence: 0.6,
        source: "keyword-description",
      };
    }
  }
  // 4. Geen categorie gevonden → Overig
  return {
    category_id: 13,
    confidence: 0.1,
    source: "fallback",
  };
}
