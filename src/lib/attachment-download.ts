import type { AttachmentRecord } from "../attachments.js";
import type { Transport } from "../transport.js";
import { ATTACHMENT_READ_MAX_BYTES } from "../../electron/shared/attachment-upload.js";
import { FILE_READ_CHUNK_MAX_BYTES } from "../../electron/shared/file-download.js";

export class AttachmentDownloadCancelled extends Error {
  constructor() {
    super("Download cancelled");
  }
}

function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function readBlocks(
  readBlock: (offset: number) => Promise<{ data: string; eof: boolean }>,
  signal?: AbortSignal,
  onProgress?: (read: number) => void,
): Promise<Blob> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    if (signal?.aborted) throw new AttachmentDownloadCancelled();
    const result = await readBlock(offset);
    const bytes = base64ToBytes(result.data);
    if (bytes.length === 0 && !result.eof) throw new Error("The other computer returned no data.");
    parts.push(bytes);
    offset += bytes.length;
    onProgress?.(offset);
    if (result.eof) break;
  }
  if (signal?.aborted) throw new AttachmentDownloadCancelled();
  return new Blob(parts as BlobPart[], { type: "application/octet-stream" });
}

export async function readAttachment(
  api: Partial<Transport>,
  request: {
    workspaceId: string;
    attachment: AttachmentRecord;
    signal?: AbortSignal;
    onProgress?: (read: number) => void;
  },
): Promise<Blob> {
  const read = api.attachmentRead;
  if (typeof read !== "function") throw new Error("Reading attachments is not available here.");
  const { workspaceId, attachment, signal, onProgress } = request;
  return readBlocks(
    (offset) =>
      read({
        workspaceId,
        transferId: attachment.transferId,
        name: attachment.name,
        offset,
        length: ATTACHMENT_READ_MAX_BYTES,
      }),
    signal,
    onProgress,
  );
}

/**
 * Whether this window can copy a host's workspace file to this computer: a remote window whose transport reads file
 * blocks. The phone's WebView needs its native document picker.
 */
export function canSaveHostFiles(api: Partial<Transport> | null | undefined, nativeSave = false): boolean {
  return (
    api?.isRemote === true &&
    typeof api.fileReadChunk === "function" &&
    (nativeSave || typeof window.StridetermHost?.postMessage !== "function")
  );
}

/** A workspace file of the host this window shows, read in blocks so it can be saved on this computer. */
export async function readHostFile(
  api: Partial<Transport>,
  request: { rootPath: string; relativePath: string; signal?: AbortSignal; onProgress?: (read: number) => void },
): Promise<Blob> {
  const read = api.fileReadChunk;
  if (typeof read !== "function") throw new Error("Copying files to this computer is not available here.");
  const { rootPath, relativePath, signal, onProgress } = request;
  return readBlocks(
    (offset) => read({ rootPath, relativePath, offset, length: FILE_READ_CHUNK_MAX_BYTES }),
    signal,
    onProgress,
  );
}

export function saveBlobAsDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
