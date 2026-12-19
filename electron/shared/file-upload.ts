import { z } from "zod";

export const FILE_UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;
export const FILE_UPLOAD_CHUNK_BYTES = 384 * 1024;

const rootPath = z.string().min(1).max(4096);
const transferId = z.string().uuid();

export const fileUploadSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("begin"),
      rootPath,
      parentPath: z.string().max(4096),
      name: z.string().min(1).max(255),
      size: z.number().int().min(0).max(FILE_UPLOAD_MAX_BYTES),
    })
    .strict(),
  z
    .object({
      action: z.literal("chunk"),
      rootPath,
      transferId,
      offset: z.number().int().min(0).max(FILE_UPLOAD_MAX_BYTES),
      data: z
        .string()
        .min(1)
        .max((FILE_UPLOAD_CHUNK_BYTES / 3) * 4),
    })
    .strict(),
  z.object({ action: z.literal("finish"), rootPath, transferId }).strict(),
  z.object({ action: z.literal("cancel"), rootPath, transferId }).strict(),
]);

export type FileUploadRequest = z.infer<typeof fileUploadSchema>;
export type FileUploadResult = { transferId: string } | { ok: true };
