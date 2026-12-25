export type ReceiptStorageType = "local" | "cloudinary";

export function getReceiptStorageType(filename: string): ReceiptStorageType {
  if (filename.startsWith("BudgetAppBonnen/")) {
    return "cloudinary";
  }

  return "local";
}
