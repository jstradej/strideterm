<template>
  <div class="dialog github-issue-detail">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">GitHub issue</p>
        <h2>{{ url ? issue?.title || `${issueRef.repository}#${issueRef.number}` : "Linked issue unavailable" }}</h2>
      </div>
      <button type="button" class="button button--ghost" title="Close this dialog" @click="store.closeDialog()">
        Close
      </button>
    </div>
    <div class="form">
      <p v-if="!url" role="status" class="github-issue-detail__meta">
        {{ unavailableText }}
      </p>
      <p v-else-if="loading" role="status" class="github-issue-detail__meta">Loading issue…</p>
      <GitHubFailureCallout v-else-if="error" lead="The issue could not be loaded." :message="error">
        <template #actions>
          <button
            type="button"
            class="button button--ghost"
            title="Load the issue from GitHub again"
            @click="retryLoad"
          >
            Retry
          </button>
        </template>
      </GitHubFailureCallout>
      <template v-else-if="issue">
        <div>
          <p class="github-issue-detail__meta">
            {{ issue.repository }}#{{ issue.number }} · {{ issue.state }}
            <template v-if="issue.author"> · Opened by {{ issue.author }}</template>
          </p>
          <p v-if="issue.labels?.length" class="github-issue-detail__meta">Labels · {{ issue.labels.join(", ") }}</p>
        </div>
        <pre v-if="issue.body" class="github-issue-detail__body">{{ issue.body }}</pre>
        <IssueAttachmentStrip
          v-if="issue.body"
          :connection-id="issue.connectionId"
          :repository="issue.repository"
          :issue-number="issue.number"
          :text="issue.body"
          :host="webHost"
          label="Attachments in the description"
        />
        <p v-if="issue.bodyTruncated" class="github-issue-detail__meta">The description is truncated.</p>
      </template>
      <footer v-if="url" class="dialog__footer dialog__footer--end">
        <a
          class="button button--ghost github-issue-detail__link"
          :href="url"
          target="_blank"
          rel="noopener noreferrer"
          title="Open this issue on GitHub in the browser"
          >Open on GitHub</a
        >
        <button
          v-if="canStartDevelopment"
          type="button"
          class="button"
          title="Create a branch and a workspace for this issue"
          @click="startDevelopment"
        >
          Start development
        </button>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { GitHubIssue } from "../../../electron/shared/github-issue.js";
import type { GitHubConnection } from "../../../electron/shared/types/state.js";
import {
  gitHubWorkItemUrl,
  sameGitHubIssueRef,
  type GitHubWorkItem,
} from "../../../electron/shared/github-work-item.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { canStartProviderIssueDevelopment } from "../../lib/issue-development.js";
import { useAppStore } from "../../stores/app.js";
import { rlog } from "../../lib/renderer-log.js";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import IssueAttachmentStrip from "../common/IssueAttachmentStrip.vue";

const props = defineProps<{ workspaceId: string; issueRef: GitHubWorkItem["ref"] }>();
const store = useAppStore();
const issue = ref<GitHubIssue>();
const loading = ref(false);
const error = ref("");
const loadAttempt = ref(0);
function retryLoad(): void {
  loadAttempt.value++;
}
const profileId = computed(() => store.myActiveProfileId || "default");
const link = computed(() => {
  const workspace = store.payload?.appState?.workspaces?.find(
    (workspace) => workspace.id === props.workspaceId && (workspace.profileId || "default") === profileId.value,
  );
  return workspace?.githubWorkItems?.find(
    ({ ref }) => ref.origin === props.issueRef.origin && sameGitHubIssueRef(ref, props.issueRef),
  );
});
type IssueConnection = GitHubConnection & {
  accessDenied?: boolean;
  connectionScopeRevision?: number;
  hostUrl?: string;
  apiBaseUrl?: string;
  currentUserLogin?: string;
  tokenRef?: string;
  repositoryFilters?: string[];
  ownerFilters?: string[];
};
const connection = computed(() => {
  const connections = store.payload?.github?.connections as IssueConnection[] | undefined;
  return connections?.find(
    (connection) =>
      connection.id === props.issueRef.connectionId &&
      connection.enabled !== false &&
      connection.accessDenied !== true &&
      (connection.profileId || "default") === profileId.value,
  );
});
const accountScope = computed(() => {
  const account = connection.value;
  return JSON.stringify([
    profileId.value,
    account?.connectionScopeRevision,
    account?.apiBaseUrl,
    account?.currentUserLogin,
    account?.tokenRef,
    account?.repositoryFilters,
    account?.ownerFilters,
  ]);
});
const url = computed(() =>
  link.value && connection.value
    ? gitHubWorkItemUrl(link.value, connection.value.hostUrl || "https://github.com")
    : undefined,
);

// Why the issue cannot be opened: the link is gone, the connection is off or lost access, or the connection now
// points at another GitHub server than the one the issue was linked on.
const unavailableText = computed(() => {
  if (!link.value) return "This issue link is no longer available in this workspace.";
  if (!connection.value)
    return "The GitHub connection for this issue is turned off or lost access. Open the GitHub workspace and check Connections → Edit.";
  return "This issue was linked on a different GitHub server than this connection now uses. Open the GitHub workspace and check Connections → Edit.";
});

const webHost = computed(() => (url.value ? URL.parse(url.value)?.host : undefined) || "github.com");

const canStartDevelopment = computed(() =>
  Boolean(
    url.value &&
    issue.value &&
    !loading.value &&
    !error.value &&
    canStartProviderIssueDevelopment("github", store.getApi(), store.payload),
  ),
);

function startDevelopment() {
  const detail = issue.value;
  if (detail && canStartDevelopment.value) store.openGitHubIssueDevelopment(detail);
}

watch(
  [url, accountScope, () => props.issueRef, loadAttempt],
  async ([query, _scope, ref], _previous, onCleanup) => {
    issue.value = undefined;
    error.value = "";
    loading.value = Boolean(query);
    if (!query) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    try {
      const result = await store.getApi()?.searchGitHubIssues?.(
        {
          connectionId: ref.connectionId,
          query,
          expectedIssueId: ref.issueId,
          includeBody: true,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const detail = result?.issues[0];
      if (
        !result?.exact ||
        result.issues.length !== 1 ||
        !detail ||
        detail.url.toLowerCase() !== query.toLowerCase() ||
        !sameGitHubIssueRef({ ...detail, issueId: detail.id }, ref)
      ) {
        throw new Error("GitHub did not return this issue.");
      }
      issue.value = detail;
    } catch (cause) {
      if (!controller.signal.aborted) {
        error.value = userFacingMessage(cause, "GitHub could not load this issue.");
        rlog("warn", "[github-issue] linked issue could not be loaded", {
          repository: props.issueRef.repository,
          number: props.issueRef.number,
          message: error.value,
        });
      }
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  },
  { immediate: true, flush: "sync" },
);
</script>

<style scoped>
.github-issue-detail__meta {
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.github-issue-detail__body {
  max-height: 50vh;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.github-issue-detail__link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
}
</style>
