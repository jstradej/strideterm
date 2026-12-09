import { parseGitHubPatch } from "../shared/github-patch.js";
import { createHash } from "node:crypto";

export interface GitHubDiffRevision {
  headSha: string;
  baseSha: string;
}

export interface GitHubDiffIdentity {
  accountId: string;
  profileId: string;
  repositoryId: string;
  apiOrigin: string;
}

export interface GitHubDiffSnapshot extends GitHubDiffRevision, GitHubDiffIdentity {
  mergeBaseSha?: string;
}

export interface GitHubReviewAnchor extends GitHubDiffSnapshot {
  version: 1;
  prKey: string;
  path: string;
  previousPath?: string;
  line: number;
  startLine?: number;
  side: "old" | "new";
  patchHash: string;
  fileFingerprint?: string;
}

interface PatchFile {
  path?: unknown;
  previousPath?: unknown;
  patch?: unknown;
  additions?: unknown;
  deletions?: unknown;
  reviewFileFingerprint?: string;
}

export function gitHubDiffRevision(value: unknown): GitHubDiffRevision | null {
  const request = value as { head?: { sha?: unknown }; base?: { sha?: unknown } } | null;
  const headSha = request?.head?.sha;
  const baseSha = request?.base?.sha;
  return typeof headSha === "string" && headSha && typeof baseSha === "string" && baseSha ? { headSha, baseSha } : null;
}

export function gitHubBaseRepositoryId(pr: unknown): string {
  const repository = (pr as { base?: { repo?: { id?: unknown } } } | null)?.base?.repo;
  if (typeof repository?.id === "number" && Number.isSafeInteger(repository.id) && repository.id > 0) {
    return String(repository.id);
  }
  return typeof repository?.id === "string" && /^[1-9]\d+$/.test(repository.id) ? repository.id : "";
}

export function sameGitHubDiffRevision(a: GitHubDiffRevision | null, b: GitHubDiffRevision | null): boolean {
  return a !== null && b !== null && a.headSha === b.headSha && a.baseSha === b.baseSha;
}

export function sameGitHubDiffIdentity(a: GitHubDiffIdentity, b: GitHubDiffIdentity): boolean {
  return (
    !!a.accountId &&
    a.accountId === b.accountId &&
    !!a.profileId &&
    a.profileId === b.profileId &&
    !!a.repositoryId &&
    a.repositoryId === b.repositoryId &&
    !!a.apiOrigin &&
    a.apiOrigin === b.apiOrigin
  );
}

export function normalizeGitHubPatchFile(file: {
  filename?: unknown;
  previous_filename?: unknown;
  patch?: unknown;
  additions?: unknown;
  deletions?: unknown;
  sha?: unknown;
  status?: unknown;
}): PatchFile {
  const patchFile: PatchFile = {
    path: file.filename,
    previousPath: file.previous_filename,
    patch: file.patch,
    additions: file.additions,
    deletions: file.deletions,
  };
  return { ...patchFile, reviewFileFingerprint: gitHubReviewFileFingerprint(patchFile, file.sha, file.status) };
}

export function gitHubReviewFileFingerprint(file: PatchFile, blob: unknown, status: unknown): string | undefined {
  if (
    typeof blob !== "string" ||
    !/^[a-f0-9]{40}$/i.test(blob) ||
    typeof status !== "string" ||
    typeof file.patch !== "string"
  )
    return;
  const parsed = parseGitHubPatch(file.patch);
  if (!parsed || parsed.additions !== file.additions || parsed.deletions !== file.deletions) return;
  return createHash("sha256")
    .update(JSON.stringify([blob, status, file.previousPath ?? null, file.patch.replace(/\r\n/g, "\n")]))
    .digest("hex");
}

export function buildGitHubReviewAnchor(
  prKey: string,
  revision: GitHubDiffSnapshot,
  files: PatchFile[],
  path: string,
  line: number,
  side: "old" | "new",
  startLine?: number,
): GitHubReviewAnchor | null {
  const canonicalPath = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const exact = files.filter((file) => file.path === canonicalPath);
  const matches = exact.length || side === "new" ? exact : files.filter((file) => file.previousPath === canonicalPath);
  if (matches.length !== 1) return null;
  const [file] = matches;
  if (!file || typeof file.path !== "string" || typeof file.patch !== "string") {
    return null;
  }
  const parsed = parseGitHubPatch(file.patch);
  if (!parsed || parsed.additions !== file.additions || parsed.deletions !== file.deletions) return null;
  const lineColumn = side === "old" ? "oldLine" : "newLine";
  const end = parsed.lines.find((row) => row[lineColumn] === line);
  if (!end) return null;
  if (
    startLine !== undefined &&
    (startLine >= line || !parsed.lines.some((row) => row[lineColumn] === startLine && row.hunk === end.hunk))
  ) {
    return null;
  }
  return {
    headSha: revision.headSha,
    baseSha: revision.baseSha,
    ...(revision.mergeBaseSha && { mergeBaseSha: revision.mergeBaseSha }),
    accountId: revision.accountId,
    profileId: revision.profileId,
    repositoryId: revision.repositoryId,
    apiOrigin: revision.apiOrigin,
    version: 1,
    prKey,
    path: file.path,
    ...(typeof file.previousPath === "string" && { previousPath: file.previousPath }),
    line,
    ...(startLine !== undefined && { startLine }),
    side,
    ...(file.reviewFileFingerprint && { fileFingerprint: file.reviewFileFingerprint }),
    patchHash: createHash("sha256").update(file.patch.replace(/\r\n/g, "\n")).digest("hex"),
  };
}

export function rebuildGitHubReviewAnchor(
  pinned: GitHubReviewAnchor,
  files: PatchFile[],
  mergeBaseSha: string | undefined,
): GitHubReviewAnchor | null {
  const anchor = buildGitHubReviewAnchor(
    pinned.prKey,
    pinned,
    files.filter((file) => file.path === pinned.path),
    pinned.path,
    pinned.line,
    pinned.side,
    pinned.startLine,
  );
  return anchor &&
    anchor.patchHash === pinned.patchHash &&
    (pinned.mergeBaseSha === undefined || pinned.mergeBaseSha === mergeBaseSha) &&
    (pinned.fileFingerprint === undefined || anchor.fileFingerprint === pinned.fileFingerprint) &&
    anchor.previousPath === pinned.previousPath
    ? anchor
    : null;
}
