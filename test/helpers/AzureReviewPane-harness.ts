/**
 * Component-level tests for AzureReviewPane mobile/responsive behaviour.
 *
 * AzureReviewPane is provider-aware (it handles both Azure and GitHub
 * reviews via review.provider on the workspace). These tests verify that
 * the same .review-shell popover triggers we wired up for the inbox
 * panes also fire correctly on the review pane in mobile mode, no dev
 * server required.
 */
/**
 * Shared set-up for the `AzureReviewPane*.test.ts` files: the payload builder, the pane mount and the per-test reset.
 */
import { beforeEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import AzureReviewPane from "../../src/components/workspace/AzureReviewPane.vue";
import { apiKey } from "../../src/types/keys.js";
import { useAppStore } from "../../src/stores/app.js";
import type { StatePayload } from "../../electron/shared/types/state.js";

export function buildPayload(provider: "azure-devops" | "github" | "gitea" = "azure-devops"): StatePayload {
  const prKey = { github: "github:42", "azure-devops": "ado:1", gitea: "gitea-1:team/repo:42" }[provider];
  const connectionId = { github: "gh-1", "azure-devops": "ado-1", gitea: "gitea-1" }[provider];
  const detail = {
    pullRequest: {
      id: provider === "github" ? 42 : 1,
      number: provider === "github" ? 42 : undefined,
      title: "Sample review PR",
      isDraft: false,
      sourceRefName: provider === "github" ? "feature/x" : "refs/heads/feature/x",
      targetRefName: provider === "github" ? "main" : "refs/heads/main",
      sourceCommitId: "source-commit-sha",
      targetCommitId: "target-commit-sha",
      url: "",
      webUrl: "",
      mergeStatus: "succeeded",
    },
    project: { name: "MockProject" },
    repository: provider === "github" ? { fullName: "mock-org/repo" } : { name: "platform-api" },
    role: "reviewer",
    hasAttention: false,
    attentionReason: "",
    reviewerSummary: { reviewers: [] },
    checks: { failedCount: 0, pendingCount: 0, passedCount: 1, checks: [] },
    changedFiles: [],
    threads: [],
    issueComments: [],
  };
  return {
    appState: {
      activeWorkspaceId: "ws-review",
      activeViewId: "review:ws-review",
      activeProfileId: "default",
      workspaces: [
        {
          id: "ws-review",
          name: "Review WS",
          kind: "terminal",
          activeViewId: "review:ws-review",
          panels: [],
          profileId: "default",
          review: { provider, connectionId, prKey },
        },
      ],
      profiles: [{ id: "default", name: "Default", color: "", workspaceIds: ["ws-review"] }],
    },
    workspace: {
      workspace: {
        id: "ws-review",
        name: "Review WS",
        kind: "terminal",
        panels: [],
        profileId: "default",
        review: { provider, connectionId, prKey },
      },
      project: null,
      sessions: [],
    },
    azureDevops: provider === "azure-devops" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    github: provider === "github" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    gitea: provider === "gitea" ? { pullRequests: { [prKey]: detail } } : { pullRequests: {} },
    reviewBridge: { pullRequests: {}, agentPrompts: [], syncQueue: [] },
    git: { workspaces: {} },
  } as unknown as StatePayload;
}

export function mountPane(
  provider: "azure-devops" | "github" | "gitea" = "azure-devops",
  options: {
    includeComments?: boolean;
    payload?: StatePayload;
    includeProviderActions?: boolean;
    includeChecks?: boolean;
  } = {},
) {
  const appStore = useAppStore();
  appStore.payload = options.payload || buildPayload(provider);
  // Stub the network-bound store actions the component fires from
  // mounted/watch hooks so they don't blow up against the null _api.
  const noop = () => Promise.resolve();
  for (const fn of [
    "refreshAzure",
    "refreshGitHub",
    "markAzurePrSeen",
    "markGitHubPrSeen",
    "markAzurePullRequestSeen",
    "refreshReviewCheckout",
    "openExternal",
  ]) {
    if (typeof (appStore as unknown as Record<string, unknown>)[fn] === "function") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (vi.spyOn(appStore as any, fn as any) as any).mockImplementation(noop);
    }
  }
  return mount(AzureReviewPane, {
    props: { workspaceId: "ws-review" },
    global: {
      stubs: {
        PaneShell: true,
        DiffViewer: true,
        GitCommitLog: true,
        MonacoDiffPanel: true,
        ReviewSummaryTab: options.includeProviderActions
          ? { template: '<div><slot name="provider-actions" /></div>' }
          : true,
        ReviewCommentsTab: options.includeComments ? false : true,
        ReviewAgentTab: true,
        ReviewPipelinesTab: !options.includeChecks,
        CustomSelect: true,
      },
      provide: {
        [apiKey]: {
          azureListRemoteBranches: () => Promise.resolve({ branches: [] }),
          githubListRemoteBranches: () => Promise.resolve({ branches: [] }),
        },
      },
    },
  });
}

/** Call once at the top level of every test file of this suite. */
export function registerAzureReviewPaneHooks(): void {
  beforeEach(() => {
    window.localStorage.clear();
    setActivePinia(createPinia());
    // The notification store persists its threads; each no-tab error has its own thread, so a previous test's
    // failure would otherwise still be listed here.
    localStorage.clear();
  });
}
