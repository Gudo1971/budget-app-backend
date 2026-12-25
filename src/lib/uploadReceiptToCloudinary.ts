import { Readable } from "stream";
import type { UploadApiResponse } from "cloudinary";
import cloudinary from "./cloudinary";

export function uploadReceiptToCloudinary(
  buffer: Buffer,
): Promise<UploadApiResponse> {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: "BudgetAppBonnen",
        resource_type: "image",
      },
      (error, result) => {
        if (error) {
          reject(error);
        } else if (result) {
          resolve(result);
        } else {
          reject(new Error("Cloudinary upload returned no result"));
        }
      },
    );

    Readable.from([buffer]).pipe(uploadStream);
  });
}
