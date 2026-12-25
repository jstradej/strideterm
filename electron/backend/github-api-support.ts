import { type EtagJsonRequestOptions } from "./shared/etag-json-client.js";

export const GITHUB_API_VERSION = "2022-11-28";

export interface Connection {
  apiBaseUrl?: string;
  id?: string;
  profileId?: string;
  [key: string]: unknown;
}

export interface RequestJsonOptions extends EtagJsonRequestOptions {
  token?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body?: any;
  accept?: string;
}

export interface ListUserReposOptions {
  perPage?: number;
  sort?: string;
}

export type SubmitReviewOptions =
  | { event: string; body?: string; commitId?: string; comments?: never }
  | {
      event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
      body?: string;
      commitId: string;
      comments: readonly [ReviewCommentLocation, ...ReviewCommentLocation[]];
    };

export interface ReviewCommentLocation {
  body: string;
  path: string;
  line: number;
  startLine?: number;
  side: "LEFT" | "RIGHT";
}

export interface CreateReviewCommentOptions extends ReviewCommentLocation {
  commitId: string;
}

export function validOptionalGitHubRestId(id: unknown): boolean {
  return id == null || (typeof id === "number" && Number.isSafeInteger(id) && id > 0);
}

export function matchesReportedCommitSha(ref: string, reportedSha: unknown): boolean {
  return (
    !/^[a-f0-9]{40}$/i.test(ref) ||
    reportedSha == null ||
    (typeof reportedSha === "string" && reportedSha.toLowerCase() === ref.toLowerCase())
  );
}

export function matchesCheckRunRevision(
  ref: string,
  run: { head_sha?: unknown; check_suite?: { head_sha?: unknown } } | null,
) {
  return matchesReportedCommitSha(ref, run?.head_sha) && matchesReportedCommitSha(ref, run?.check_suite?.head_sha);
}

export function verifyGitHubPageCount(
  previous: number | undefined,
  reported: unknown,
  resource: string,
): number | undefined {
  if (reported == null) return previous;
  if (
    typeof reported !== "number" ||
    !Number.isSafeInteger(reported) ||
    reported < 0 ||
    (previous !== undefined && reported !== previous)
  ) {
    throw new Error(`GitHub returned an inconsistent ${resource} count.`);
  }
  return reported;
}

export function reviewCommentBody({ body, path, line, side, startLine }: ReviewCommentLocation) {
  return {
    body,
    path,
    line,
    side,
    ...(startLine !== undefined && { start_line: startLine, start_side: side }),
  };
}
