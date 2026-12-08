import path from "node:path";
import { REVIEW_PROVIDER_IDS, REVIEW_PROVIDERS, requireReviewProvider } from "../shared/review-providers.js";
import type { GitLabThread } from "../shared/gitlab-types.js";

/** "Azure DevOps / GitHub / GitLab": the provider names for agent-facing text, from the registry. */
export const REVIEW_PROVIDER_LABELS_TEXT = REVIEW_PROVIDER_IDS.map((id) => REVIEW_PROVIDERS[id].label).join(" / ");

/** `#12` for pull requests, `!12` for GitLab merge requests; the reference an agent and a user both recognise. */
export function pullRequestReference(provider: unknown, id: unknown): string {
  return `${requireReviewProvider(provider).prIdPrefix}${id}`;
}

interface ReviewAuthor {
  id?: string;
  displayName?: string;
  uniqueName?: string;
}

interface ReviewComment {
  id?: string | number;
  parentCommentId?: number;
  content?: string;
  publishedDate?: string | null;
  lastUpdatedDate?: string | null;
  commentType?: string;
  author?: ReviewAuthor;
}

interface ReviewThread {
  id?: string | number;
  status?: string;
  isDeleted?: boolean;
  filePath?: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  publishedDate?: string | null;
  lastUpdatedDate?: string | null;
  comments?: ReviewComment[];
}

interface ReviewCommentEntry {
  commentKey?: string;
  commentKind?: string;
  status?: string;
  title?: string;
  summary?: string;
  payload?: { questionBody?: string };
}

interface ReviewDraft {
  draftId?: string;
  commentKey?: string;
  status?: string;
  authorAgent?: string;
  body?: string;
}

interface ChangedFile {
  changeType?: string;
  path?: string;
}

interface SyncQueueItem {
  queueId?: string;
  operation?: string;
  status?: string;
}

interface BriefContext {
  provider: string;
  prKey: string;
  pullRequest: { id?: string | number; title?: string; sourceRefName?: string; targetRefName?: string };
  repository: { name?: string; id?: string };
  lastImportedAt?: string;
  comments: ReviewCommentEntry[];
  threads: ReviewThread[];
  changedFiles: ChangedFile[];
  localChangedFiles: ChangedFile[];
}

interface ThreadsContext {
  threads: ReviewThread[];
}

interface DraftsContext {
  drafts: ReviewDraft[];
}

interface SyncStatusContext {
  lastImportedAt?: string;
  lastSeenActivityAt?: string;
  syncQueue: SyncQueueItem[];
}

interface AgentInstructionsContext {
  provider?: string;
  prKey?: string;
  rootPath?: string;
  databasePath?: string;
  exportDir?: string;
  briefMarkdownPath?: string;
  briefJsonPath?: string;
  threadsMarkdownPath?: string;
  draftsMarkdownPath?: string;
  syncStatusMarkdownPath?: string;
  cliPath?: string;
}

interface PrExportSummary {
  provider?: string;
  connectionId?: string;
  repository?: { id?: string; name?: string };
  pullRequest?: { id?: string | number };
}

const ACTIVE_THREAD_STATUS = new Set(["active", "pending", "unknown"]);
const COMMENT_STATUSES_TO_PRESERVE = new Set([
  "agent-working",
  "draft-ready",
  "needs-human-review",
  "ready-to-sync",
  "synced",
  "conflict",
]);

function safeSegment(value: unknown, fallback = "unknown"): string {
  const normalized = String(value || "")
    .trim()
    .replaceAll(/[<>:"/\\|?*\u0000-\u001F]+/g, "-")
    .replaceAll(/\s+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^\.+|\.+$/g, "")
    .slice(0, 80);
  return normalized || fallback;
}

/**
 * A GitLab discussion in the shape `syncPullRequest` imports (the Azure-style thread the bridge stores and
 * the agent reads): the discussion id stays an opaque string, `n/a` (a non-resolvable overview comment) counts
 * as an active thread like Azure's `unknown`, and the line range becomes `lineStart`/`lineEnd`.
 * System notes are not threads (they belong to the timeline) and are never passed in.
 */
export function gitlabThreadToBridgeThread(thread: GitLabThread): ReviewThread {
  const start = thread.lineRange?.startLine ?? thread.line;
  const end = thread.lineRange?.endLine ?? thread.line;
  const comments = thread.comments.filter((comment) => !comment.system);
  return {
    id: thread.id,
    status: thread.status === "n/a" ? "unknown" : thread.status,
    filePath: thread.filePath || "",
    lineStart: Number.isInteger(start) ? (start as number) : null,
    lineEnd: Number.isInteger(end) ? (end as number) : null,
    publishedDate: comments[0]?.createdAt || null,
    lastUpdatedDate: comments.at(-1)?.updatedAt || comments.at(-1)?.createdAt || null,
    comments: comments.map((comment, index) => ({
      id: comment.id,
      parentCommentId: index === 0 ? 0 : Number(comments[0].id) || 0,
      content: comment.body,
      publishedDate: comment.createdAt || null,
      lastUpdatedDate: comment.updatedAt || comment.createdAt || null,
      commentType: "text",
      author: { id: comment.authorUsername || "", displayName: comment.author, uniqueName: comment.authorUsername },
    })),
  };
}

export function collapseText(value: unknown): string {
  return String(value || "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) {
      return text;
    }
  }
  return "";
}

export function isActiveThread(thread: ReviewThread | null | undefined): boolean {
  return ACTIVE_THREAD_STATUS.has(String(thread?.status || "").toLowerCase());
}

export function buildCommentTitle(thread: ReviewThread): string {
  const filePath = String(thread?.filePath || "").trim();
  const line = Number.isInteger(thread?.lineStart) ? `:${thread.lineStart}` : "";
  if (filePath) {
    return `Review thread in ${filePath}${line}`;
  }
  return `Review thread #${thread?.id ?? "unknown"}`;
}

export function buildCommentSummary(thread: ReviewThread): string {
  const latestComment = [...(thread?.comments || [])]
    .filter((comment) => String(comment?.content || "").trim())
    .sort(
      (left, right) =>
        Date.parse(right?.lastUpdatedDate || right?.publishedDate || "") -
        Date.parse(left?.lastUpdatedDate || left?.publishedDate || ""),
    )[0];
  return collapseText(latestComment?.content || "") || "Reviewer feedback imported from the pull request provider.";
}

export function toThreadExport(thread: ReviewThread): {
  id: string | number | undefined;
  status: string;
  isDeleted: boolean;
  filePath: string;
  lineStart: number | null;
  lineEnd: number | null;
  publishedDate: string | null;
  lastUpdatedDate: string | null;
  comments: Array<{
    id: string | number | undefined;
    parentCommentId: number;
    content: string;
    publishedDate: string | null;
    lastUpdatedDate: string | null;
    commentType: string;
    author: { id: string; displayName: string; uniqueName: string };
  }>;
} {
  return {
    id: thread.id,
    status: thread.status || "unknown",
    isDeleted: Boolean(thread.isDeleted),
    filePath: thread.filePath || "",
    lineStart: Number.isInteger(thread.lineStart) ? (thread.lineStart as number) : null,
    lineEnd: Number.isInteger(thread.lineEnd) ? (thread.lineEnd as number) : null,
    publishedDate: thread.publishedDate || null,
    lastUpdatedDate: thread.lastUpdatedDate || null,
    comments: (thread.comments || []).map((comment) => ({
      id: comment.id,
      parentCommentId: comment.parentCommentId ?? 0,
      content: comment.content || "",
      publishedDate: comment.publishedDate || null,
      lastUpdatedDate: comment.lastUpdatedDate || null,
      commentType: comment.commentType || "text",
      author: {
        id: comment.author?.id || "",
        displayName: comment.author?.displayName || "",
        uniqueName: comment.author?.uniqueName || "",
      },
    })),
  };
}

export function buildPrExportDir(rootPath: string, summary: PrExportSummary): string {
  return path.join(
    rootPath,
    "exports",
    // An unknown provider is an error: a missing one used to land in the Azure DevOps export directory.
    safeSegment(requireReviewProvider(summary.provider).id),
    safeSegment(summary.connectionId || "connection"),
    safeSegment(summary.repository?.id || summary.repository?.name || "repository"),
    `pr-${safeSegment(summary.pullRequest?.id || "unknown")}`,
  );
}

export function buildCommentStatus(thread: ReviewThread, existingStatus: string): string {
  if (!isActiveThread(thread)) {
    return "dismissed";
  }
  if (COMMENT_STATUSES_TO_PRESERVE.has(existingStatus)) {
    return existingStatus;
  }
  return existingStatus || "ready-for-agent";
}

export function buildLocalCommentTitle(body: unknown, fallback = "Local review comment"): string {
  const firstLine = String(body || "")
    .split(/\r?\n/u)
    .map((line) => collapseText(line))
    .find(Boolean);
  return firstLine || fallback;
}

export function buildLocalCommentSummary(body: unknown): string {
  return collapseText(body || "") || "Local follow-up question for this pull request.";
}

function buildThreadMarkdown(thread: ReviewThread): string {
  const headerParts = [
    // GitLab discussion ids are opaque strings, not numbers.
    `Thread ${typeof thread.id === "string" && !/^\d+$/u.test(thread.id) ? thread.id : `#${thread.id}`}`,
    thread.status ? `[${thread.status}]` : "",
    thread.filePath ? `${thread.filePath}${thread.lineStart ? `:${thread.lineStart}` : ""}` : "",
  ].filter(Boolean);
  const body = (thread.comments || [])
    .map((comment) => {
      const author = firstNonEmpty(comment.author?.displayName, comment.author?.uniqueName, "Unknown author");
      const publishedAt = comment.lastUpdatedDate || comment.publishedDate || "";
      return `- ${author}${publishedAt ? ` (${publishedAt})` : ""}: ${collapseText(comment.content || "") || "(empty)"}`;
    })
    .join("\n");
  return `## ${headerParts.join(" ")}\n${body || "- No comments"}\n`;
}

export function buildBriefMarkdown(context: BriefContext): string {
  const activeComments = context.comments.filter((comment) => comment.status !== "dismissed");
  const lines = [
    "# Review Brief",
    "",
    "Read comments here, prepare draft responses, and let the review bridge publish approved replies.",
    "When asked to process review comments, inspect the matching thread and changed files, then save or refine drafts only.",
    "",
    `- Provider: ${context.provider}`,
    `- PR Key: ${context.prKey}`,
    `- ${requireReviewProvider(context.provider).prNounShort}: ${pullRequestReference(context.provider, context.pullRequest.id)} ${collapseText(context.pullRequest.title)}`,
    `- Repository: ${context.repository.name || context.repository.id}`,
    `- Source -> Target: ${context.pullRequest.sourceRefName} -> ${context.pullRequest.targetRefName}`,
    `- Last Imported: ${context.lastImportedAt || ""}`,
    "",
    "## Active Comments",
  ];

  if (!activeComments.length) {
    lines.push("", "No active review comments.");
  } else {
    for (const comment of activeComments) {
      lines.push(
        "",
        `- ${comment.commentKey}`,
        `  Type: ${comment.commentKind || "answer-question"}`,
        `  Status: ${comment.status}`,
        `  Title: ${comment.title}`,
        `  Summary: ${comment.summary || ""}`,
      );
      if (
        (comment.commentKind === "draft" || comment.commentKind === "local-comment") &&
        comment.payload?.questionBody
      ) {
        lines.push(`  Body: ${collapseText(comment.payload.questionBody)}`);
      }
    }
  }

  lines.push("", "## Threads", "");
  if (!context.threads.length) {
    lines.push("No review threads imported.");
  } else {
    for (const thread of context.threads) {
      lines.push(buildThreadMarkdown(thread));
    }
  }

  lines.push("", "## Changed Files", "");
  if (!context.changedFiles.length) {
    lines.push("No diff metadata imported yet.");
  } else {
    for (const file of context.changedFiles) {
      lines.push(`- ${file.changeType || "edit"} ${file.path || ""}`.trim());
    }
  }

  lines.push("", "## Local Changed Files", "");
  if (!context.localChangedFiles.length) {
    lines.push("No local changes detected.");
  } else {
    for (const file of context.localChangedFiles) {
      lines.push(`- ${file.changeType || "?"} ${file.path || ""}`.trim());
    }
  }

  return `${lines
    .join("\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim()}\n`;
}

export function buildThreadsMarkdown(context: ThreadsContext): string {
  if (!context.threads.length) {
    return "# Threads\n\nNo review threads imported.\n";
  }
  return `# Threads\n\n${context.threads.map((thread) => buildThreadMarkdown(thread)).join("\n")}`;
}

export function buildDraftsMarkdown(context: DraftsContext): string {
  const lines = ["# Draft Responses", ""];
  if (!context.drafts.length) {
    lines.push("No draft responses yet.");
  } else {
    for (const draft of context.drafts) {
      lines.push(
        `## ${draft.draftId}`,
        "",
        `- Comment: ${draft.commentKey}`,
        `- Status: ${draft.status}`,
        `- Author: ${draft.authorAgent || ""}`,
        "",
        draft.body || "",
        "",
      );
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

export function buildSyncStatusMarkdown(context: SyncStatusContext): string {
  const lines = [
    "# Sync Status",
    "",
    `- Last Imported: ${context.lastImportedAt || ""}`,
    `- Last Seen Activity: ${context.lastSeenActivityAt || ""}`,
    "",
  ];
  if (!context.syncQueue.length) {
    lines.push("No pending sync operations.");
  } else {
    for (const item of context.syncQueue) {
      lines.push(`- ${item.queueId}: ${item.operation} [${item.status}]`);
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

export function buildAgentInstructions(context: AgentInstructionsContext): {
  purpose: string;
  mcp: { mode: string; tools: string[] };
  whenAskedToProcessQuestions: string[];
  naturalPrompts: string[];
  files: Record<string, string>;
  env: Record<string, string>;
} {
  return {
    purpose: `Read review comments, prepare draft answers, create follow-up draft comments when needed, and never call the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}) directly.`,
    mcp: {
      mode: "embedded-review-tab",
      tools: [
        "list_review_comments",
        "get_review_comment",
        "create_review_comment",
        "update_review_comment",
        "delete_review_comment",
        "save_review_draft",
        "queue_review_draft",
      ],
    },
    whenAskedToProcessQuestions: [
      "If the agent is running in a review tab, start with the embedded MCP tools rather than raw SQL or ad-hoc files.",
      "Open the review brief markdown or json for the active PR when you need extra narrative context.",
      "Read active comments with status ready-for-agent, agent-working, draft-ready, or ready-to-sync.",
      "Inspect the matching review thread and changed files before drafting an answer.",
      "If a follow-up is needed and no imported comment exists for it, create a draft comment in the bridge. Always provide filePath and lineNumber so the comment is anchored to the code. Create one comment per finding — never combine multiple findings into a single comment.",
      "Prepare or refine a draft response for each active comment.",
      "Clean up after yourself: rewrite a draft comment that came out wrong with update_review_comment, and drop one that turned out to be wrong or duplicated with delete_review_comment, instead of leaving it for the user to remove by hand.",
      `Do not post to the pull request provider (${REVIEW_PROVIDER_LABELS_TEXT}) directly; save drafts to the bridge and queue them for publishing.`,
      "Queue a draft for sync only when the response is ready for review or publishing.",
    ],
    naturalPrompts: [
      "zpracuj review otazky",
      "ukaz prvni otazku",
      "co si myslis o druhe otazce",
      "navrhni odpoved na treti otazku a uloz draft",
      "zaloz novou lokalni otazku k edge case",
    ],
    files: {
      briefMarkdown: context.briefMarkdownPath || "",
      briefJson: context.briefJsonPath || "",
      threadsMarkdown: context.threadsMarkdownPath || "",
      draftsMarkdown: context.draftsMarkdownPath || "",
      syncStatusMarkdown: context.syncStatusMarkdownPath || "",
      database: context.databasePath || "",
      cli: context.cliPath || "",
    },
    env: {
      STRIDETERM_REVIEW_PROVIDER: requireReviewProvider(context.provider).id,
      STRIDETERM_REVIEW_PR_KEY: context.prKey || "",
      STRIDETERM_REVIEW_ROOT: context.rootPath || "",
      STRIDETERM_REVIEW_DB: context.databasePath || "",
      STRIDETERM_REVIEW_STORE_DIR: context.exportDir || "",
      STRIDETERM_REVIEW_EXPORT_DIR: context.exportDir || "",
      STRIDETERM_REVIEW_BRIEF_MD: context.briefMarkdownPath || "",
      STRIDETERM_REVIEW_BRIEF_JSON: context.briefJsonPath || "",
      STRIDETERM_REVIEW_CLI: context.cliPath || "",
    },
  };
}
