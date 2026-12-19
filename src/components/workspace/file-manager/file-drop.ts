export function getDroppedFiles(transfer: DataTransfer): { files: File[]; hasDirectory: boolean } {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  if (!items.length) return { files: Array.from(transfer.files), hasDirectory: false };
  const files: File[] = [];
  let hasDirectory = false;
  for (const item of items) {
    if (item.webkitGetAsEntry?.()?.isDirectory) {
      hasDirectory = true;
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return { files, hasDirectory };
}
