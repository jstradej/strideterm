import { computed, ref } from "vue";
import { type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import {
  gitlabMergeLabel,
  normalizeGitLabCheckItem,
  normalizeGitLabPullRequest,
  normalizeGitLabThreads,
} from "./gitlabReview.js";
import type { ComputedRef } from "vue";
import type { useAppStore } from "../../../stores/app.js";
import type { useIsNarrow } from "../../../composables/useIsNarrow.js";
import type { reviewProviderInfo } from "../../../../electron/shared/review-providers.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = Record<string, any>;

/** GitHub keeps PR-level comments apart from review threads; merge them so useReviewComments sees both. */
function normalizeGitHubDetail(raw: Loose): Loose {
  const issueThreads = (raw.issueComments || []).map((c: Loose) => ({
    id: c.id,
    commentKind: "github-issue-comment",
    status: "active",
    isDeleted: false,
    filePath: "",
    lineStart: null,
    lineEnd: null,
    publishedDate: c.createdAt || null,
    lastUpdatedDate: c.updatedAt || c.createdAt || null,
    comments: [
      {
        id: c.id,
        parentCommentId: 0,
        content: c.body || "",
        reactions: c.reactions,
        publishedDate: c.createdAt || null,
        lastUpdatedDate: c.updatedAt || null,
        commentType: "text",
        author: c.author || {},
      },
    ],
  }));
  return {
    ...raw,
    threads: [
      ...(raw.threads || []).map((thread: Record<string, unknown>) => ({
        ...thread,
        commentKind: "github-review-comment",
        comments: Array.isArray(thread.comments)
          ? thread.comments.map((comment: Record<string, unknown>) => ({
              ...comment,
              content: comment.body ?? comment.content ?? "",
              publishedDate: comment.createdAt ?? comment.publishedDate ?? null,
              lastUpdatedDate: comment.updatedAt ?? comment.lastUpdatedDate ?? null,
            }))
          : [],
      })),
      ...issueThreads,
    ],
  };
}

interface ServerMerge {
  /** The provider's raw status word, shown when it blocks the merge. */
  status: string;
  conflicts: boolean;
  blocked: boolean;
  /** GitLab's own readiness text (`null` for providers that report a status word instead). */
  readiness: string | null;
}

/**
 * How each provider's payload is shaped. Plain facts (nouns, id prefix, head-commit field) are read from the
 * registry; the record is exhaustive, so a provider added there fails typecheck here. Unknown providers never
 * reach it: the pane shows its error state instead.
 */
interface PaneShape {
  normalizeDetail: (raw: Loose) => Loose;
  normalizePullRequest: (pr: Loose, detail: Loose | null) => Loose;
  normalizeChecks: (raw: Loose) => Loose;
  serverMerge: (pr: Loose, detail: Loose | null) => ServerMerge;
  /** Inline review drafts: never (GitHub), only for files the provider shows (GitLab), or always. */
  inlineComments: "never" | "unless-blocked" | "always";
  /** The `owner/repo` full name is on `repository.fullName`; otherwise `project.name / repository.name`. */
  repoFullName: boolean;
  /** GitLab-only review tools: publish operations and panel, partial-data notice, file badges, timeline. */
  gitlabTools: boolean;
}

const AZURE_BLOCKED_STATUSES = ["rejectedByPolicy", "renamedSourceBranch", "manualMergeRequired"];

const PANE_SHAPES: Record<ReviewProviderId, PaneShape> = {
  "azure-devops": {
    normalizeDetail: (raw) => raw,
    normalizePullRequest: (pr) => pr,
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => {
      const status = String(pr.mergeStatus || "");
      return {
        status,
        conflicts: status === "conflicts",
        blocked: AZURE_BLOCKED_STATUSES.includes(status),
        readiness: null,
      };
    },
    inlineComments: "always",
    repoFullName: false,
    gitlabTools: false,
  },
  github: {
    normalizeDetail: normalizeGitHubDetail,
    normalizePullRequest: (pr) => ({ ...pr, id: pr.number || pr.id, isDraft: pr.draft || pr.isDraft }),
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => {
      const status = String(pr.mergeableState || "");
      return { status, conflicts: status === "dirty", blocked: false, readiness: null };
    },
    inlineComments: "never",
    repoFullName: true,
    gitlabTools: false,
  },
  gitea: {
    normalizeDetail: (raw) => raw,
    normalizePullRequest: (pr) => ({ ...pr, id: pr.number || pr.id, isDraft: pr.draft === true }),
    normalizeChecks: (raw) => raw,
    serverMerge: (pr) => ({
      status: pr.mergeable === false && !pr.draft ? "Merge is currently unavailable" : "",
      conflicts: false,
      blocked: false,
      readiness: null,
    }),
    inlineComments: "always",
    repoFullName: true,
    gitlabTools: false,
  },
  gitlab: {
    // Discussion threads are already in the normalised model; system notes stay in `timeline` (Comments tab, collapsed).
    normalizeDetail: (raw) => ({ ...raw, threads: normalizeGitLabThreads(raw.threads) }),
    normalizePullRequest: (pr, detail) => normalizeGitLabPullRequest({ ...pr, headSha: pr.headSha || detail?.headSha }),
    normalizeChecks: (raw) => ({ ...raw, items: ((raw.items || []) as Loose[]).map(normalizeGitLabCheckItem) }),
    // GitLab: conflicts and readiness come from the summary's `hasConflicts` / `mergeReadiness`, not from a status string.
    serverMerge: (_pr, detail) => {
      const merge = gitlabMergeLabel(detail);
      return { status: "", conflicts: merge.conflicts, blocked: false, readiness: merge.text };
    },
    inlineComments: "unless-blocked",
    repoFullName: true,
    gitlabTools: true,
  },
};

export function normalizeReviewPath(value: unknown): string {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
}

export type ReviewBridgeDraft = {
  draftId?: string;
  commentKey?: string;
  authorAgent?: string;
  updatedAt?: string;
  body?: string;
  status?: string;
  [key: string]: unknown;
};

export type ReviewThread = {
  // Azure DevOps thread ids and GitHub review/issue comment ids are both
  // numeric; reviewBridgeDraftCommentSchema refuses anything else.
  id: number;
  filePath?: string;
  lineStart?: number | null;
  lineSide?: string;
  side?: string;
  lineIsStale?: boolean;
  status?: string;
  comments?: Array<{
    id?: number;
    author?: { displayName?: string; login?: string };
    content?: string;
    body?: string;
  }>;
};

type Deps = {
  appStore: ReturnType<typeof useAppStore>;
  isPortrait: ReturnType<typeof useIsNarrow>["isPortrait"];
  prKey: ComputedRef<string>;
  providerInfo: ComputedRef<ReturnType<typeof reviewProviderInfo>>;
  reviewProvider: ComputedRef<ReviewProviderId | null>;
};

/** The review's payload, normalised to the shape the pane reads. */
export function useReviewPaneShape(deps: Deps) {
  const { appStore, isPortrait, prKey, providerInfo, reviewProvider } = deps;
  const paneShape = computed(() => {
    const id = reviewProvider.value;
    // eslint-disable-next-line security/detect-object-injection -- id is a registry id
    return id ? PANE_SHAPES[id] : null;
  });
  const gitlabTools = computed(() => paneShape.value?.gitlabTools === true);
  const detail = computed(() => {
    const key = prKey.value;
    const info = providerInfo.value;
    const shape = paneShape.value;
    if (!key || !info || !shape) return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = (appStore.providerPrDetail(info.workspaceKind, key) as any) || null;
    return raw ? shape.normalizeDetail(raw) : null;
  });
  // On a phone the Sync failed list starts collapsed in landscape, where every row would come out of
  // the little height the tab content has; tapping the count toggles it.
  const syncFailedExpanded = ref<boolean | null>(null);
  const syncFailedListOpen = computed(() => syncFailedExpanded.value ?? isPortrait.value);
  const pullRequestRaw = computed(() => detail.value?.pullRequest || {});

  return { paneShape, gitlabTools, detail, syncFailedExpanded, syncFailedListOpen, pullRequestRaw };
}
