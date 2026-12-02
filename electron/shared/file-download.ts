import { z } from "zod";

/**
 * A workspace file read in base64 blocks by a remote window (another desktop, the web client, a phone), so that it
 * can be saved on the computer the user sits at. Every call is one short request; the peer link and the mobile relay
 * carry response bodies as text, hence base64.
 */
export const FILE_READ_CHUNK_MAX_BYTES = 512 * 1024;
export const FILE_DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;

export const fileReadChunkSchema = z
  .object({
    rootPath: z.string().min(1).max(4096),
    relativePath: z.string().min(1).max(4096),
    offset: z.number().int().min(0),
    length: z.number().int().min(1).max(FILE_READ_CHUNK_MAX_BYTES),
  })
  .strict();

export type FileReadChunkRequest = z.infer<typeof fileReadChunkSchema>;

export const fileReadChunkResultSchema = z.object({
  data: z.string(),
  size: z.number().int().min(0),
  eof: z.boolean(),
});

export type FileReadChunkResult = z.infer<typeof fileReadChunkResultSchema>;
