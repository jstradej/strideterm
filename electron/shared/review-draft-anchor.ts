import type { GitLabDraftAnchor } from "./gitlab-types.js";

/**
 * What a GitHub inline draft that cannot be published as anchored tells the user to do. The review comments tab
 * recognises a publish error by this phrase to offer "Post as general comment", so every anchor error uses it.
 */
export const GITHUB_DRAFT_ANCHOR_HINT = "Use Move anchor on this draft before publishing.";
export const GITHUB_DRAFTS_ANCHOR_HINT = "Use Move anchor on each of these drafts before publishing.";

/** Why a queued inline comment must not be published, or null when its anchor still holds. */
export function staleAnchorError(
  comment: { anchorStale?: boolean; filePath?: string; lineNumber?: number } | null | undefined,
): string | null {
  if (comment?.anchorStale !== true) return null;
  const location = `${comment.filePath || ""}${comment.lineNumber ? `:${comment.lineNumber}` : ""}`;
  return `The inline anchor ${location} is stale after a history rewrite. Move its anchor (GitHub) or add the comment again on the current code, then publish.`;
}

/** Version of the GitLab inline-draft anchor (`GitLabDraftAnchor.v`). A binary that does not know it must not send the draft. */
export const GITLAB_ANCHOR_VERSION = 2;

/**
 * The first GitLab implementation never sends a multi-line `line_range` to the server: `line_code` is a
 * convention that docs.gitlab.com does not specify (plan §5.9, §14). A range is posted as a comment on its
 * last line with the quoted range in the body. Flip only after the live suite (§12.4) has proven ranges.
 */
export const GITLAB_ANCHOR_SUPPORTS_RANGE = false;

const isPositiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isFilled = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/**
 * True for a well-formed GitLab anchor: right version and provider, all three SHAs, both paths, a line on the
 * side it names and an ordered optional range. Anything else (a legacy anchor, a half-filled one) is not a GitLab
 * anchor and must not be published through GitLab.
 */
export function isGitLabDraftAnchor(value: unknown): value is GitLabDraftAnchor {
  if (!value || typeof value !== "object") return false;
  const a = value as Record<string, unknown>;
  if (a.v !== GITLAB_ANCHOR_VERSION || a.provider !== "gitlab") return false;
  if (!isFilled(a.baseSha) || !isFilled(a.startSha) || !isFilled(a.headSha)) return false;
  if (!isFilled(a.oldPath) || !isFilled(a.newPath)) return false;
  if (a.side !== "left" && a.side !== "right") return false;
  if (a.oldLine !== undefined && !isPositiveInt(a.oldLine)) return false;
  if (a.newLine !== undefined && !isPositiveInt(a.newLine)) return false;
  if (a.side === "left" ? a.oldLine === undefined : a.newLine === undefined) return false;
  if (a.lineRange !== undefined) {
    const range = a.lineRange as Record<string, unknown> | null;
    if (!range || !isPositiveInt(range.startLine) || !isPositiveInt(range.endLine) || range.startLine > range.endLine) {
      return false;
    }
  }
  return true;
}
