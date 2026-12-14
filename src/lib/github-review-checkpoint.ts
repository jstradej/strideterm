import { z } from "zod";

export const GITHUB_REVIEW_CHECKPOINT_SAVED = "strideterm:github-review-checkpoint-saved";

export function writeReviewCheckpoint(key: string, value: ReviewCheckpoint): void {
  localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new CustomEvent(GITHUB_REVIEW_CHECKPOINT_SAVED, { detail: key }));
}

export function reviewCheckpointThreadStamp(thread: {
  status?: string;
  lineIsStale?: boolean;
  comments?: Array<{ id?: number | string }>;
}): string {
  return JSON.stringify([thread.status, thread.lineIsStale, thread.comments?.map((comment) => comment.id)]);
}

const storedThreadStamp = z.tuple([
  z.string().nullable(),
  z.boolean().nullable(),
  z.array(z.union([z.number(), z.string()]).nullable()).nullable(),
]);

export interface ReviewCheckpointThread {
  id: number | string;
  filePath?: string;
  status?: string;
  lineIsStale?: boolean;
  publishedDate?: string | null;
  comments?: Array<{ id?: number | string; publishedDate?: string | null }>;
}

export interface ReviewCheckpointThreadChange {
  kind: "new" | "resolved" | "reopened" | "changed";
  newReplyIds: ReadonlySet<number>;
}

export function compareReviewCheckpointThreads(
  checkpoint: ReviewCheckpoint,
  threads: ReviewCheckpointThread[],
): Map<number | string, ReviewCheckpointThreadChange> {
  const prior = new Map(checkpoint.threads.map((thread) => [thread.id, thread.stamp]));
  const changes = new Map<number | string, ReviewCheckpointThreadChange>();
  // A file marked on its own keeps the time it was marked; marking another file later must not move it.
  const fileSavedAt = new Map<string, number>();
  for (const file of checkpoint.files) {
    if (file.savedAt === undefined) continue;
    fileSavedAt.set(file.path, file.savedAt);
    if (file.previousPath) fileSavedAt.set(file.previousPath, file.savedAt);
  }
  for (const thread of threads) {
    if (!thread.filePath) continue;
    const savedAt = fileSavedAt.get(thread.filePath.replace(/\\/g, "/").replace(/^\/+/, "")) ?? checkpoint.savedAt;
    const isLater = (date: string | null | undefined) =>
      savedAt !== undefined && Boolean(date && Date.parse(date) > savedAt);
    const saved = prior.get(thread.id);
    if (!saved) {
      if (isLater(thread.publishedDate)) changes.set(thread.id, { kind: "new", newReplyIds: new Set() });
      continue;
    }
    if (saved === reviewCheckpointThreadStamp(thread)) continue;
    let previous: unknown;
    try {
      previous = JSON.parse(saved);
    } catch {
      continue;
    }
    const parsed = storedThreadStamp.safeParse(previous);
    if (!parsed.success) continue;
    const [status, staleContext, commentIds] = parsed.data;
    const oldIds = new Set(commentIds ?? []);
    const newReplyIds = new Set<number>();
    let repliesChanged = false;
    for (const comment of thread.comments ?? []) {
      if (comment.id === undefined || String(comment.id) === String(thread.id) || oldIds.has(comment.id)) continue;
      repliesChanged = true;
      const replyId = typeof comment.id === "number" ? comment.id : Number(comment.id);
      if (Number.isSafeInteger(replyId) && replyId > 0 && isLater(comment.publishedDate)) newReplyIds.add(replyId);
    }
    const kind =
      status === "active" && thread.status === "resolved"
        ? "resolved"
        : status === "resolved" && thread.status === "active"
          ? "reopened"
          : "changed";
    const contextChanged =
      typeof staleContext === "boolean" &&
      typeof thread.lineIsStale === "boolean" &&
      thread.lineIsStale !== staleContext;
    if (kind === "changed" && !repliesChanged && !contextChanged) continue;
    changes.set(thread.id, { kind, newReplyIds });
  }
  return changes;
}

export interface ReviewCheckpointFile {
  path: string;
  previousPath?: string;
  reviewFileFingerprint?: string;
  savedAt?: number;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/i);
export const reviewCheckpointSchema = z.object({
  headSha: sha,
  baseSha: sha,
  mergeBaseSha: sha.optional(),
  savedAt: z.number().int().positive().optional(),
  scope: z.literal("selected-files").optional(),
  files: z
    .array(
      z.object({
        path: z.string().min(1).max(4096),
        previousPath: z.string().min(1).max(4096).optional(),
        reviewFileFingerprint: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        // Set when the file was marked on its own; older checkpoints and full saves use the checkpoint's savedAt.
        savedAt: z.number().int().positive().optional(),
      }),
    )
    .max(500),
  threads: z
    .array(z.object({ id: z.union([z.number(), z.string().min(1).max(500)]), stamp: z.string().max(4096) }))
    .max(1000),
});
export type ReviewCheckpoint = z.infer<typeof reviewCheckpointSchema>;

export const reviewCheckpointIdentitySchema = z.object({
  apiOrigin: z.url(),
  accountId: z.string().min(1),
  profileId: z.string().min(1),
  repositoryId: z.string().regex(/^[1-9]\d*$/),
  pullRequestNodeId: z.string().min(1).max(500).optional(),
  headSha: sha,
  baseSha: sha,
});

export function reviewCheckpointStorageKey(
  prKey: string,
  connectionId: string,
  profileId: string,
  revision: unknown,
  { legacy = false } = {},
): string | undefined {
  const identity = reviewCheckpointIdentitySchema.safeParse(revision);
  if (!identity.success || !prKey || !connectionId || identity.data.profileId !== profileId) return;
  const { apiOrigin, accountId, repositoryId, pullRequestNodeId } = identity.data;
  const scope = [profileId, apiOrigin, connectionId, accountId, repositoryId];
  if (!legacy && pullRequestNodeId) {
    return `strideterm-github-review-checkpoint-v2:${JSON.stringify([...scope, pullRequestNodeId])}`;
  }
  return `strideterm-github-review-checkpoint-v1:${JSON.stringify([...scope, prKey])}`;
}

export function readReviewCheckpoint(storage: Storage, key: string, legacyKey?: string): ReviewCheckpoint | undefined {
  try {
    const raw = storage.getItem(key) ?? (legacyKey && legacyKey !== key ? storage.getItem(legacyKey) : null);
    const saved = reviewCheckpointSchema.safeParse(JSON.parse(raw ?? "null"));
    return saved.success ? saved.data : undefined;
  } catch {
    return undefined;
  }
}

export function makeReviewCheckpoint(
  revision: { headSha: string; baseSha: string; mergeBaseSha?: string },
  files: ReviewCheckpointFile[],
  threads: ReviewCheckpoint["threads"],
) {
  const parsed = reviewCheckpointSchema.safeParse({ ...revision, files, threads });
  return parsed.success ? parsed.data : undefined;
}

export function markReviewCheckpointFile(
  previous: ReviewCheckpoint | undefined,
  current: ReviewCheckpoint,
  path: string,
  threadIds: ReadonlySet<number | string>,
  historyVerified = false,
  now = Date.now(),
): ReviewCheckpoint | undefined {
  const selected = current.files.find((file) => file.path === path && file.reviewFileFingerprint);
  if (!selected) return undefined;
  const compatibleBase =
    previous?.baseSha === current.baseSha &&
    (!previous.mergeBaseSha || !current.mergeBaseSha || previous.mergeBaseSha === current.mergeBaseSha);
  const sameRevision = compatibleBase && previous.headSha === current.headSha;
  const carryAcrossPush = compatibleBase && historyVerified && !sameRevision;
  const currentFiles = new Map(current.files.map((file) => [file.path, file.reviewFileFingerprint]));
  const carried = carryAcrossPush
    ? previous.files.filter(
        (file) => file.reviewFileFingerprint && currentFiles.get(file.path) === file.reviewFileFingerprint,
      )
    : [];
  // Earlier files keep the time they were reviewed. A file from a checkpoint written before per-file times
  // existed takes that checkpoint's savedAt, which the caller is about to overwrite.
  const files = new Map(
    (sameRevision ? previous.files : carried).map((file) => [
      file.path,
      file.savedAt === undefined && previous?.savedAt !== undefined ? { ...file, savedAt: previous.savedAt } : file,
    ]),
  );
  files.set(path, { ...selected, savedAt: now });
  const threads = new Map(
    (sameRevision || carryAcrossPush ? previous.threads : []).map((thread) => [thread.id, thread]),
  );
  for (const thread of current.threads) {
    if (threadIds.has(thread.id)) threads.set(thread.id, thread);
  }
  const parsed = reviewCheckpointSchema.safeParse({
    ...current,
    ...(sameRevision && previous.mergeBaseSha && !current.mergeBaseSha && { mergeBaseSha: previous.mergeBaseSha }),
    scope: sameRevision ? previous.scope : "selected-files",
    files: [...files.values()],
    threads: [...threads.values()],
  });
  return parsed.success ? parsed.data : undefined;
}

export function compareReviewCheckpoint(
  saved: ReviewCheckpoint,
  current: ReviewCheckpoint,
  attentionPaths: Set<string>,
  historyVerified: boolean,
) {
  const seen = new Map(saved.files.map((file) => [file.path, file.reviewFileFingerprint]));
  const knownBase = historyVerified && saved.baseSha === current.baseSha;
  const unverified = new Set<string>();
  const changed = new Set<string>();
  const unreviewed = new Set<string>();
  for (const file of current.files) {
    if (!knownBase || !file.reviewFileFingerprint) unverified.add(file.path);
    else if (!seen.has(file.path)) (saved.scope === "selected-files" ? unreviewed : changed).add(file.path);
    else if (!seen.get(file.path)) unverified.add(file.path);
    else if (file.reviewFileFingerprint !== seen.get(file.path)) changed.add(file.path);
  }
  const remaining = new Set(
    current.files.flatMap((file) => (file.previousPath ? [file.path, file.previousPath] : [file.path])),
  );
  return {
    changed,
    unverified,
    unreviewed,
    removed: knownBase ? saved.files.filter((file) => !remaining.has(file.path)).length : 0,
    visible: new Set([...changed, ...unverified, ...unreviewed, ...attentionPaths]),
  };
}
