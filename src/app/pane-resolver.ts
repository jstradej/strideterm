import { defineAsyncComponent, type Component } from "vue";
import { jiraViewIdFromTab } from "./jira-view-tabs.js";
import PaneLoading from "../components/workspace/PaneLoading.vue";
import {
  REVIEW_PROVIDERS,
  providerFromWorkspaceKind,
  type ReviewWorkspaceKind,
} from "../../electron/shared/review-providers.js";

// A pane's chunk can take a moment on first open (the Files pane pulls in Monaco); show a spinner rather than an
// empty panel. The short delay keeps a cached chunk from flashing it.
const lazyPane = (loader: () => Promise<Component>) =>
  defineAsyncComponent({ loader, loadingComponent: PaneLoading, delay: 150 });

const GitPane = lazyPane(() => import("../components/workspace/GitPane.vue"));
const DockerPane = lazyPane(() => import("../components/workspace/DockerPane.vue"));
const InboxPane = lazyPane(() => import("../components/workspace/InboxPane.vue"));
const JiraInboxPane = lazyPane(() => import("../components/workspace/JiraInboxPane.vue"));
const AzureReviewPane = lazyPane(() => import("../components/workspace/AzureReviewPane.vue"));
const BrowserPane = lazyPane(() => import("../components/workspace/BrowserPane.vue"));
const FileManagerPane = lazyPane(() => import("../components/workspace/FileManagerPane.vue"));
const SftpBrowserPane = lazyPane(() => import("../components/workspace/SftpBrowserPane.vue"));
const AutomationDashboardPane = lazyPane(() => import("../components/workspace/AutomationDashboardPane.vue"));
const TaskDashboardPane = lazyPane(() => import("../components/workspace/TaskDashboardPane.vue"));
const HeadlessJudgePane = lazyPane(() => import("../components/workspace/HeadlessJudgePane.vue"));

/** The inbox pane of every provider workspace kind; a new kind fails typecheck until it has a pane. */
const PROVIDER_INBOX_PANES: Record<ReviewWorkspaceKind, unknown> = {
  azure: InboxPane,
  github: InboxPane,
  gitlab: InboxPane,
  gitea: InboxPane,
};

const PANE_COMPONENTS: Record<string, unknown> = {
  git: GitPane,
  docker: DockerPane,
  ...PROVIDER_INBOX_PANES,
  review: AzureReviewPane,
  jira: JiraInboxPane,
  browser: BrowserPane,
  files: FileManagerPane,
  sftp: SftpBrowserPane,
  "task-dashboard": TaskDashboardPane,
  "automation-dashboard": AutomationDashboardPane,
  "headless-judge": HeadlessJudgePane,
};

export function resolvePaneComponent(type: string): unknown {
  return PANE_COMPONENTS[type] ?? null;
}

export function resolvePaneProps(type: string, viewId: string, workspaceId: string): Record<string, unknown> {
  if (type === "browser") return { workspaceId, panelId: viewId.replace(/^browser:/, "") };
  if (type === "git") return { workspaceId: viewId.replace(/^git:/, "") };
  if (type === "docker") return { workspaceId: viewId.replace(/^docker:/, "") };
  const provider = providerFromWorkspaceKind(type);
  if (provider) {
    const { viewPrefix, workspaceKind } = REVIEW_PROVIDERS[provider];
    return {
      workspaceId: viewId.startsWith(viewPrefix) ? viewId.slice(viewPrefix.length) : viewId,
      provider: workspaceKind,
    };
  }
  if (type === "jira") {
    const jiraViewId = jiraViewIdFromTab(viewId, workspaceId) || "issues";
    return { workspaceId, jiraViewId };
  }
  if (type === "review") return { workspaceId: viewId.replace(/^review:/, "") };
  if (type === "files") return { workspaceId: viewId.replace(/^files:/, "") };
  if (type === "sftp") return { workspaceId, panelId: viewId.replace(/^sftp:/, "") };
  if (type === "automation-dashboard") return { workspaceId };
  if (type === "task-dashboard") return { workspaceId: viewId.replace(/^task-dashboard:/, "") };
  if (type === "headless-judge") return { sessionId: viewId };
  return {};
}
