import {
  FILE_DOWNLOAD_MAX_BYTES,
  FILE_READ_CHUNK_MAX_BYTES,
  type FileReadChunkRequest,
  type FileReadChunkResult,
} from "../../electron/shared/file-download.js";

const capabilitiesEvent = "strideterm:workspace-file-capabilities";
const saveEvent = "strideterm:workspace-file-save-result";
// A picker without streaming support needs the complete file in memory when it opens.
const MAX_PICKER_BYTES = 64 * 1024 * 1024;

export function requestWorkspaceFileCapabilities(
  receive: (_capabilities: { save: boolean; upload: boolean; streamSave: boolean }) => void,
): () => void {
  if (!window.StridetermHost?.postMessage) return () => {};
  const onCapabilities = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    receive({ save: detail?.save === true, upload: detail?.upload === true, streamSave: detail?.streamSave === true });
  };
  window.addEventListener(capabilitiesEvent, onCapabilities, { once: true });
  window.StridetermHost.postMessage(JSON.stringify({ type: "workspace-file-capabilities" }));
  return () => window.removeEventListener(capabilitiesEvent, onCapabilities);
}

function sendBlock(
  host: NonNullable<Window["StridetermHost"]>,
  block: { requestId: string; name: string; offset: number; data: string; eof: boolean },
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener(saveEvent, onResult);
    };
    const onResult = (event: Event) => {
      const result = (event as CustomEvent).detail;
      if (result?.requestId !== block.requestId || result.offset !== block.offset) return;
      finish();
      if (result.status === "ok") resolve(true);
      else if (result.status === "cancelled") resolve(false);
      else reject(new Error("The phone could not save the file."));
    };
    // The picker opens on the first block for a stream and the last for a buffered save.
    const timer = setTimeout(
      () => {
        finish();
        reject(new Error("The phone did not respond to the save request."));
      },
      block.offset === 0 || block.eof ? 300_000 : 30_000,
    );
    window.addEventListener(saveEvent, onResult);
    try {
      host.postMessage!(JSON.stringify({ type: "workspace-file-save", ...block }));
    } catch (error) {
      finish();
      reject(error);
    }
  });
}

/** Hand one block at a time to the app. A WebView cannot save a blob link. */
export async function saveHostFileToPhone(
  read: (_request: FileReadChunkRequest) => Promise<FileReadChunkResult>,
  path: { rootPath: string; relativePath: string },
  name: string,
  streamSave = false,
): Promise<boolean> {
  const host = window.StridetermHost;
  if (!host?.postMessage) throw new Error("Saving to this phone is unavailable.");
  const requestId = crypto.randomUUID();
  const limit = streamSave ? FILE_DOWNLOAD_MAX_BYTES : MAX_PICKER_BYTES;
  let offset = 0;
  let size: number | undefined;
  try {
    for (;;) {
      const block = await read({ ...path, offset, length: FILE_READ_CHUNK_MAX_BYTES });
      if (block.size > limit) throw new Error(`The phone can save files up to ${limit / (1024 * 1024)} MiB.`);
      size ??= block.size;
      const length = atob(block.data).length;
      if (
        block.size !== size ||
        (!length && !block.eof) ||
        offset + length > size ||
        block.eof !== (offset + length === size)
      ) {
        throw new Error("The file changed or the download was incomplete.");
      }
      const accepted = await sendBlock(host, { requestId, name, offset, data: block.data, eof: block.eof });
      if (!accepted || block.eof) return accepted;
      offset += length;
    }
  } catch (error) {
    host.postMessage(JSON.stringify({ type: "workspace-file-cancel", requestId }));
    throw error;
  }
}
