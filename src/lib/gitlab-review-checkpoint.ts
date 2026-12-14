import type { ReviewCheckpointFile } from "./github-review-checkpoint.js";

/** GitLab checkpoints are local to the configured connection, profile and project/MR. */
export function gitLabReviewCheckpointStorageKey(
  prKey: string,
  connectionId: string,
  profileId: string,
  apiOrigin: string,
  accountId: string,
  projectId: unknown,
): string | undefined {
  const project = String(projectId ?? "");
  if (!prKey || !connectionId || !profileId || !apiOrigin || !accountId || !/^[1-9]\d*$/.test(project)) return;
  return `strideterm-gitlab-review-checkpoint-v1:${JSON.stringify([profileId, apiOrigin, connectionId, accountId, project, prKey])}`;
}

/** Hash the complete GitLab patch payload used to display a changed file. */
export async function gitLabReviewFileFingerprint(file: Record<string, unknown>): Promise<string | undefined> {
  if (typeof file.reviewFileFingerprint === "string" && /^[a-f0-9]{64}$/.test(file.reviewFileFingerprint)) {
    return file.reviewFileFingerprint;
  }
  if (file.collapsed === true || file.tooLarge === true || file.binary === true) return;
  if (typeof file.patch !== "string" || !globalThis.crypto?.subtle) return;
  if (!file.patch && !(file.oldMode && file.newMode && file.oldMode !== file.newMode)) return;
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      file.oldPath ?? null,
      file.changeType ?? null,
      file.additions ?? null,
      file.deletions ?? null,
      file.oldMode ?? null,
      file.newMode ?? null,
      file.patch.replace(/\r\n/g, "\n"),
    ]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function gitLabCheckpointFiles(
  files: Array<Record<string, unknown>>,
  fingerprints: ReadonlyMap<string, string>,
): ReviewCheckpointFile[] {
  return files.map((file) => {
    const path = String(file.path || "").replace(/^\/+/, "");
    const previousPath = String(file.oldPath || "").replace(/^\/+/, "");
    return {
      path,
      ...(previousPath && previousPath !== path ? { previousPath } : {}),
      ...(fingerprints.has(path) ? { reviewFileFingerprint: fingerprints.get(path) } : {}),
    };
  });
}
