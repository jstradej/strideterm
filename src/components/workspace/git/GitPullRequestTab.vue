<template>
  <div class="git-section git-pr-tab" data-testid="pr-tab-panel">
    <article v-if="linkedGitHubPr || savedGitHubPrLink" class="git-card">
      <div v-if="linkedGitHubPr" class="git-pr-head">
        <h3>PR #{{ linkedGitHubPr.number || linkedGitHubPr.id }}</h3>
        <span class="workspace-chip">{{ linkedGitHubPr.status }}</span>
        <div v-if="linkedGitHubPr.webUrl" class="git-pr-head__actions">
          <a
            class="button button--ghost button--small"
            :href="linkedGitHubPr.webUrl"
            @click.prevent="openExternal(linkedGitHubPr.webUrl)"
          >
            Open on GitHub
          </a>
          <button
            v-if="canOpenBrowserTab"
            type="button"
            class="button button--ghost button--small"
            @click="openLinkedPullRequestTab(linkedGitHubPr.webUrl)"
          >
            Open in browser tab
          </button>
          <button
            type="button"
            class="button button--ghost button--small"
            @click="copyLinkedPullRequest(linkedGitHubPr.webUrl)"
          >
            Copy link
          </button>
        </div>
      </div>
      <p v-else-if="savedGitHubPrLink?.requiresVerification" class="git-card__hint">
        The GitHub connection for this checkout changed. Click Verify pull request to confirm the link still applies.
      </p>
      <p v-else class="git-card__hint">
        The linked pull request belongs to a different repository or GitHub connection than this checkout.
      </p>
      <div v-if="linkedGitHubPr?.source && linkedGitHubPr.target" class="git-pr-meta">
        <p class="git-card__hint">Source {{ linkedGitHubPr.source }}</p>
        <p class="git-card__hint">Target {{ linkedGitHubPr.target }}</p>
        <p v-if="linkedGitHubPr.checks" class="git-card__hint">
          Checks · {{ linkedGitHubPr.checks.passed }} passed · {{ linkedGitHubPr.checks.failed }} failed ·
          {{ linkedGitHubPr.checks.pending }} pending<span v-if="linkedGitHubPr.checks.incomplete"> · Incomplete</span>
        </p>
      </div>
      <div v-if="savedGitHubPrLink && api.changeGitHubWorkspacePullRequest" class="git-operation-actions">
        <button
          v-if="linkedGitHubPr || savedGitHubPrLink.requiresVerification"
          type="button"
          class="button button--ghost button--small"
          :disabled="linkActionBusy"
          @click="changeWorkspacePullRequest('refresh')"
        >
          {{ savedGitHubPrLink.requiresVerification ? "Verify pull request" : "Refresh status" }}
        </button>
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="linkActionBusy"
          @click="changeWorkspacePullRequest('unlink')"
        >
          Unlink pull request
        </button>
      </div>
    </article>
    <article v-else class="git-card">
      <div class="section-head">
        <div>
          <p class="eyebrow">Create {{ prNounTitle }}</p>
          <h3>{{ snapshot.branch }} &rarr; {{ prTargetBranch || "?" }}</h3>
        </div>
      </div>
      <div v-if="hasNoRemote" class="git-card__hint git-card__hint--warning" style="margin-bottom: 8px">
        This repo has no remote. Add a remote before connecting a PR provider.
      </div>
      <div v-else-if="!provider" class="git-card__hint git-card__hint--warning" style="margin-bottom: 8px">
        Connect Azure DevOps, GitHub or GitLab to create pull or merge requests. Use the credentials dropdown in the
        toolbar.
      </div>
      <template v-else>
        <p class="git-card__hint" style="margin-bottom: 8px">
          {{ providerLabel }} connection: <strong>{{ connectionLabel }}</strong>
          <template v-if="githubRepository"> · {{ selectedCreateTargetRepository }}</template>
        </p>
        <div class="git-pr-form">
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Source branch</span>
            <input
              class="git-pr-form__input"
              type="text"
              :value="
                githubForkTarget
                  ? `${githubForkTarget.sourceRepository}:${githubForkTarget.sourceBranch}`
                  : snapshot.branch
              "
              disabled
            />
          </label>
          <label v-if="createTargetRepositoryOptions.length > 1" class="git-pr-form__field">
            <span class="git-pr-form__label">PR target repository</span>
            <CustomSelect
              v-model="selectedCreateTargetRepository"
              aria-label="PR target repository"
              :options="createTargetRepositoryOptions"
              :disabled="!!gitUi.busyAction"
            />
          </label>
          <section v-if="jiraCandidateKeys.length" class="git-pr-jira-link" aria-label="Verify Jira issue candidate">
            <label class="git-pr-jira-field">
              <span class="git-pr-form__label">Jira candidate</span>
              <CustomSelect
                v-model="jiraCandidateSelection"
                placeholder="Choose key"
                :options="jiraCandidateKeys.map((key) => ({ value: key, label: key }))"
              />
            </label>
            <label v-if="jiraCandidateSelection" class="git-pr-jira-field">
              <span class="git-pr-form__label">Connection</span>
              <CustomSelect
                v-model="jiraCandidateConnection"
                placeholder="Choose connection"
                :options="jiraCandidateRoutes.map((route) => ({ value: route.connectionId, label: route.label }))"
              />
            </label>
            <div class="git-pr-jira-actions">
              <button
                class="button button--ghost"
                :class="{ 'button--pending': jiraVerifyBusy }"
                type="button"
                :aria-busy="jiraVerifyBusy ? 'true' : 'false'"
                :disabled="!jiraCandidateSelection || !jiraCandidateConnection || jiraVerifyBusy"
                @click="verifyJiraCandidate"
              >
                <span>Verify issue</span>
              </button>
            </div>
            <p v-if="verifiedJiraCandidate" class="git-pr-jira-note">
              Verified: {{ verifiedJiraCandidate.ref.issueKey }} · {{ verifiedJiraCandidate.summary }}
            </p>
            <p v-if="jiraVerifyMessage" class="git-pr-jira-note" role="status">{{ jiraVerifyMessage }}</p>
          </section>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Target branch</span>
            <CustomSelect
              v-model="prTargetBranch"
              class="git-branch-select"
              aria-label="Target branch"
              placeholder="-- select target --"
              :options="prTargetOptionsList"
            />
            <button
              v-if="!remoteBranchesLoading"
              type="button"
              class="button button--ghost button--small git-pr-form__field-action"
              @click="loadRemoteBranches"
            >
              Load remote branches
            </button>
            <span v-else class="git-pr-form__field-action git-pr-form__loading">Loading...</span>
          </label>
          <label v-if="remoteTargetProjects.length > 1" class="git-pr-form__field" data-testid="pr-target-project">
            <span class="git-pr-form__label">Target project</span>
            <CustomSelect
              v-model="prTargetProjectId"
              :options="remoteTargetProjects.map((project) => ({ value: project.id, label: project.label }))"
            />
          </label>
          <section
            v-if="githubRepository && api.searchGitHubPullRequests && api.lookupGitHubPullRequest"
            class="git-pr-jira-link"
          >
            <label v-if="branchSearchRepositoryOptions.length > 1" class="git-pr-form__field">
              <span class="git-pr-form__label">Search target repository</span>
              <CustomSelect
                v-model="branchSearchRepository"
                aria-label="Search target repository"
                :options="branchSearchRepositoryOptions"
              />
            </label>
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="!branchSearchRequest || branchSearchBusy || branchCandidateBusy"
              @click="findBranchPullRequests"
            >
              {{ branchSearchBusy ? "Searching…" : "Find open PRs for these branches" }}
            </button>
            <p v-if="branchSearchError" class="git-card__hint git-card__hint--warning" role="alert">
              {{ branchSearchError }}
            </p>
            <template v-if="branchSearchResult">
              <p v-if="branchSearchResult.partial" class="git-card__hint" role="status">
                Showing partial search results.
              </p>
              <p v-if="branchSearchResult.nextPage" class="git-card__hint">
                Showing the first page of matching pull requests.
              </p>
              <p v-if="!branchSearchResult.items.length" class="git-card__hint">
                No open pull requests found for these branches.
              </p>
              <ul v-else class="plain-list">
                <li v-for="candidate in branchSearchResult.items" :key="candidate.webUrl">
                  <button
                    type="button"
                    class="button button--ghost button--small"
                    :disabled="branchCandidateBusy"
                    @click="verifyBranchCandidate(candidate)"
                  >
                    PR #{{ candidate.number }} · {{ candidate.title }}
                  </button>
                </li>
              </ul>
              <p v-if="branchCandidateBusy" class="git-card__hint" role="status">Verifying pull request…</p>
              <div v-if="verifiedBranchCandidate" class="git-card__hint">
                <p>
                  <strong>#{{ verifiedBranchCandidate.number }} · {{ verifiedBranchCandidate.title }}</strong>
                </p>
                <p>Source {{ verifiedBranchCandidate.sourceRepository }}:{{ verifiedBranchCandidate.sourceBranch }}</p>
                <p v-if="!githubTrackingSource">
                  This branch has no upstream branch, so the pull request can't be linked. Push it with an upstream (git
                  push -u) first.
                </p>
                <p>Target {{ verifiedBranchCandidate.repository }}:{{ verifiedBranchCandidate.targetBranch }}</p>
                <div class="git-operation-actions">
                  <a
                    class="button button--ghost button--small"
                    :href="verifiedBranchCandidate.webUrl"
                    @click.prevent="openExternal(verifiedBranchCandidate.webUrl)"
                  >
                    Open verified PR on GitHub
                  </a>
                  <button
                    v-if="api.changeGitHubWorkspacePullRequest && githubTrackingSource"
                    type="button"
                    class="button button--ghost button--small"
                    :disabled="linkActionBusy"
                    @click="changeWorkspacePullRequest('link')"
                  >
                    Link pull request
                  </button>
                </div>
              </div>
            </template>
          </section>
          <section v-if="githubRepository && !githubForkTarget && api.previewGitHubStackBase" class="git-pr-jira-link">
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="!prTargetBranch || stackBaseBusy"
              title="Checks whether the target branch belongs to an open pull request in a stack, so a new pull request can be added on top of it."
              @click="checkStackBase"
            >
              {{ stackBaseBusy ? "Checking stack…" : "Check stack" }}
            </button>
            <p
              v-if="stackBasePreview?.status === 'create' || stackBasePreview?.status === 'append'"
              class="git-card__hint"
            >
              <template v-if="stackBasePreview.status === 'append'">
                Stack #{{ stackBasePreview.stackNumber }} · {{ stackBasePreview.trunk }}
              </template>
              <template v-else>Stack base · {{ stackBasePreview.trunk }}</template>
              <a
                class="git-pr-link"
                :href="stackBasePreview.parentUrl"
                @click.prevent="openExternal(stackBasePreview.parentUrl)"
              >
                Parent PR #{{ stackBasePreview.parentNumber }}
              </a>
            </p>
            <label
              v-if="
                (stackBasePreview?.status === 'create' || stackBasePreview?.status === 'append') &&
                stackBasePreview.confirmation
              "
              class="git-pr-jira-check check-label"
            >
              <input v-model="registerStack" type="checkbox" /> Register in stack after creating the PR
            </label>
            <p v-if="stackBaseMessage" class="git-card__hint" role="status">{{ stackBaseMessage }}</p>
          </section>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Title</span>
            <input v-model="prTitle" class="git-pr-form__input" type="text" :placeholder="`${prNounSentence} title`" />
          </label>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Description</span>
            <textarea
              v-model="prDescription"
              class="git-pr-form__input git-pr-form__textarea"
              placeholder="Optional description"
              rows="4"
            ></textarea>
          </label>
          <div
            v-if="api.githubGetPullRequestTemplate && githubRepositoryUrl && activeConnectionId"
            class="git-pr-form__aside"
          >
            <button
              v-if="!templateOptions.length"
              type="button"
              class="button button--ghost button--small"
              :disabled="templateLoading || !!prDescription.trim() || !!gitUi.busyAction"
              @click="loadPullRequestTemplate()"
            >
              {{ templateLoading ? "Loading template…" : "Use repository template" }}
            </button>
            <template v-else>
              <CustomSelect
                v-model="selectedTemplate"
                aria-label="Pull request template"
                placeholder="Choose a template"
                :options="templateOptions"
                :disabled="templateLoading || !!prDescription.trim() || !!gitUi.busyAction"
              />
              <button
                type="button"
                class="button button--ghost button--small"
                :disabled="!selectedTemplate || templateLoading || !!prDescription.trim() || !!gitUi.busyAction"
                @click="loadPullRequestTemplate(selectedTemplate)"
              >
                {{ templateLoading ? "Loading template…" : "Insert template" }}
              </button>
            </template>
            <p v-if="templateListPartial" class="git-card__hint" role="status">
              More templates may be available on GitHub.
            </p>
            <p v-if="templateMessage" class="git-card__hint" role="status">{{ templateMessage }}</p>
          </div>
          <label v-if="githubRepository" class="git-pr-jira-check check-label git-pr-form__aside">
            <input v-model="prDraft" type="checkbox" /> Create as draft
          </label>
          <label v-if="!githubForkTarget && githubClosingIssues.length" class="git-pr-form__field">
            <span class="git-pr-form__label">Close a linked GitHub issue</span>
            <CustomSelect
              v-model="githubClosingIssue"
              aria-label="Close a linked GitHub issue"
              :options="[{ value: '', label: 'No linked issue' }, ...githubClosingIssues]"
            />
            <span v-if="githubClosingLine" class="git-card__hint git-pr-form__note">
              <code>{{ githubClosingLine }}</code> will appear in the description. GitHub closes the issue on merge when
              the PR targets the repository’s default branch.
            </span>
          </label>
          <p v-if="remoteBranchesError" class="git-card__hint git-card__hint--warning" role="alert">
            {{ remoteBranchesError }}
          </p>
          <section v-if="jiraLinkIssues.length" class="git-pr-jira-link">
            <label v-if="canCreateJiraLink" class="git-pr-jira-check check-label"
              ><input v-model="addJiraLink" type="checkbox" /> Add a Jira link after the {{ prNounShort }} is
              created</label
            >
            <p v-else class="git-card__hint">Jira write actions are available in the desktop app.</p>
            <label v-if="jiraLinkIssues.length > 1" class="git-pr-jira-field">
              <span class="git-pr-form__label">Issue</span>
              <CustomSelect v-model="jiraIssueRefKey" placeholder="Choose a linked issue" :options="jiraLinkOptions" />
            </label>
            <p v-else class="git-pr-jira-note">
              {{ jiraLinkIssues[0].ref.issueKey }} · {{ jiraLinkIssues[0].summary }}
            </p>
            <p class="git-pr-jira-note">
              Only issues already linked to this workspace are available here. Jira linking is a separate confirmed
              action.
            </p>
            <p v-if="jiraLinkPhase === 'preview'" class="git-pr-jira-status" role="status">
              <Spinner size="sm" label="Preparing Jira link preview" /> Preparing Jira link preview…
            </p>
          </section>
          <div class="git-operation-actions git-operation-actions--end">
            <button
              type="button"
              class="button"
              :disabled="
                !prCanSubmit || !!gitUi.busyAction || snapshot.aheadCount > 0 || !snapshot.upstream || snapshot.dirty
              "
              :title="
                !snapshot.upstream
                  ? `Publish the branch first before creating a ${prNounShort}`
                  : snapshot.dirty
                    ? `Commit or stash changes before creating a ${prNounShort}`
                    : snapshot.aheadCount > 0
                      ? `Push your commits first — the ${prNounShort} is created from the branch on the remote`
                      : ''
              "
              @click="onCreatePr"
            >
              {{ gitUi.busyAction === "create-pr" ? "Creating…" : `Create ${prNounTitle}` }}
            </button>
          </div>
          <p v-if="prResult" :class="['git-card__hint', prResult.ok ? '' : 'git-card__hint--warning']">
            {{ prResult.summary || (prResult.ok ? "Pull request created." : "Failed to create pull request.") }}
            <a
              v-if="prResult.url"
              :href="prResult.url"
              style="color: var(--accent); text-decoration: underline"
              @click.prevent="openExternal(prResult.url)"
              >{{ prResult.ok ? "Open in browser" : "Check on GitHub" }}</a
            >
          </p>
          <GitHubPrCreationRecovery
            v-if="prResult?.operationId"
            :key="prResult.operationId"
            :operation-id="prResult.operationId"
            :discard="api.discardOperation"
            @cleared="prResult = null"
          />
          <div
            v-if="jiraLinkConfirmation"
            class="git-pr-jira-confirm"
            role="dialog"
            aria-label="Confirm Jira pull request link"
          >
            <p>PR creation succeeded. Confirm the separate Jira link.</p>
            <p>
              The link is added to the Jira issue by
              {{ jiraLinkConfirmation.account?.displayName || "the connected Jira account" }}.
            </p>
            <pre>{{ jiraLinkConfirmation.preview }}</pre>
            <div class="git-pr-jira-actions">
              <button
                class="button"
                :class="{ 'button--pending': jiraLinkPhase === 'execute' }"
                type="button"
                :aria-busy="jiraLinkPhase === 'execute' ? 'true' : 'false'"
                :disabled="jiraLinkBusy"
                @click="confirmJiraLink"
              >
                <span>Confirm Jira link</span>
              </button>
              <button
                class="button button--ghost"
                type="button"
                :disabled="jiraLinkBusy"
                @click="jiraLinkConfirmation = null"
              >
                Cancel
              </button>
            </div>
          </div>
          <p
            v-if="jiraLinkResult"
            class="git-card__hint"
            :class="{ 'git-card__hint--warning': !jiraLinkResult.ok }"
            role="status"
          >
            {{ jiraLinkResult.message }}
          </p>
        </div>
      </template>
    </article>
    <p v-if="linkActionMessage" class="git-card__hint" role="status">{{ linkActionMessage }}</p>
    <GitHubPrMetadata
      v-if="canChangePullRequest && api.githubUpdatePullRequestLabels && metadataTarget"
      :key="JSON.stringify(metadataTarget)"
      :target="metadataTarget"
      field="labels"
      :update-labels="api.githubUpdatePullRequestLabels"
    />
    <GitHubPrMetadata
      v-if="canChangePullRequest && api.githubUpdatePullRequestAssignees && metadataTarget"
      :key="`assignees:${JSON.stringify(metadataTarget)}`"
      :target="metadataTarget"
      field="assignees"
      :update-assignees="api.githubUpdatePullRequestAssignees"
    />
    <GitHubPrMetadata
      v-if="canChangePullRequest && api.githubRequestPullRequestReviewer && metadataTarget"
      :key="`reviewer:${JSON.stringify(metadataTarget)}`"
      :target="metadataTarget"
      field="reviewer"
      :request-reviewer="api.githubRequestPullRequestReviewer"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useGitUiStore } from "../../../stores/git-ui.js";
import { useAppStore } from "../../../stores/app.js";
import CustomSelect from "../../common/CustomSelect.vue";
import Spinner from "../../common/Spinner.vue";
import GitHubPrCreationRecovery from "./GitHubPrCreationRecovery.vue";
import GitHubPrMetadata from "./GitHubPrMetadata.vue";
import { submitPullRequest } from "./pull-request-submit.js";
import { REVIEW_PROVIDERS, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import type { StatePayload } from "../../../../electron/shared/types/state.js";
import type {
  GitHubWorkspacePullRequest,
  GitHubWorkspacePullRequestChange,
} from "../../../../electron/shared/github-workspace-pr.js";
import {
  gitHubPullRequestSearchBranchPattern,
  type GitHubPullRequestSearchResult,
  type GitHubPullRequestLookup,
  type GitHubStackBasePreview,
} from "../../../../electron/shared/github-pr-lookup.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { rlog } from "../../../lib/renderer-log.js";
import { jiraFailureCode } from "../jira/pane/jira-failure.js";
import {
  githubWorkItemRepository,
  gitHubWorkItemOrigin,
  gitHubWorkItemUrl,
  type GitHubWorkItem,
} from "../../../../electron/shared/github-work-item.js";
import { canRunRepositoryActions } from "../../../lib/repository-actions.js";

const props = withDefaults(
  defineProps<{
    workspaceId: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    snapshot: Record<string, any>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    gitUi: Record<string, any>;
    baseBranch?: string;
    hasNoRemote?: boolean;
    /** The review provider that owns the remote (registry id); `null` when no connection matches. */
    reviewProvider?: ReviewProviderId | null;
    reviewConnectionId?: string;
    activeConnectionId?: string;
    activeConnectionLabel?: string;
    githubRepository?: string;
    githubRepositoryUrl?: string;
    githubLinkRootPath?: string;
    githubTrackingSource?: { repository: string; branch: string };
    githubSearchRepositories?: Array<{ value: string; label: string }>;
    linkedGitHubPr?: {
      number?: number | string;
      id?: number | string;
      status?: string;
      webUrl?: string;
      source?: string;
      target?: string;
      checks?: GitHubWorkspacePullRequest["checks"];
    };
    savedGitHubPrLink?: GitHubWorkspacePullRequest;
    jiraRoutes?: Array<{ connectionId: string; label: string; webUrl: string; issueKeyPrefixes: string[] }>;
  }>(),
  {
    baseBranch: "",
    hasNoRemote: false,
    reviewProvider: null,
    reviewConnectionId: "",
    activeConnectionId: "",
    activeConnectionLabel: "",
    jiraRoutes: () => [],
  },
);

const gitUiStore = useGitUiStore();
const appStore = useAppStore();
const api = appStore.getApi();
const canChangePullRequest = computed(() => canRunRepositoryActions("mobileRepositoryActions", api));
const prDraft = ref(true);
async function loadRemoteBranches() {
  const fork = githubForkTarget.value;
  if (fork) {
    if (!api.githubListRemoteBranches) return;
    const rootPath = gitUiStore.getActiveRoot(props.workspaceId);
    const generation = ++forkBranchesGeneration;
    forkBranchesLoading.value = true;
    forkBranchesError.value = "";
    forkBranches.value = [];
    try {
      const result = (await api.githubListRemoteBranches({
        workspaceId: props.workspaceId,
        rootPath,
        githubForkTarget: fork,
      })) as { branches?: string[] };
      if (generation === forkBranchesGeneration && rootPath === gitUiStore.getActiveRoot(props.workspaceId))
        forkBranches.value = result?.branches || [];
    } catch (error) {
      if (generation === forkBranchesGeneration && rootPath === gitUiStore.getActiveRoot(props.workspaceId))
        forkBranchesError.value = userFacingMessage(error, "Failed to load remote branches.");
    } finally {
      if (generation === forkBranchesGeneration) forkBranchesLoading.value = false;
    }
    return;
  }
  if (provider.value) await gitUiStore.listRemoteBranches(props.workspaceId, provider.value);
}
const jiraRoutes = computed(() => props.jiraRoutes || []);
// A GitHub repository the pane resolved against the profile's GitHub accounts wins over the backend's remote lookup.
const provider = computed<ReviewProviderId | null>(() =>
  props.githubRepository && props.activeConnectionId ? "github" : props.reviewProvider,
);
const providerInfo = computed(() => (provider.value ? REVIEW_PROVIDERS[provider.value] : null));
const providerLabel = computed(() => providerInfo.value?.label ?? "");
const prNounShort = computed(() => providerInfo.value?.prNounShort ?? "PR");
const prNounSentence = computed(() => {
  const noun = providerInfo.value?.prNoun ?? "pull request";
  return noun.charAt(0).toUpperCase() + noun.slice(1);
});
const prNounTitle = computed(() => {
  const noun = providerInfo.value?.prNoun ?? "pull request";
  return noun.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
});
const connectionLabel = computed(() => props.activeConnectionLabel || props.reviewConnectionId || "auto-detected");
const jiraCandidateKeys = computed(() => {
  const candidateText = [props.snapshot?.branch || "", prTitle.value, prDescription.value]
    .join(" ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/\bhttps?:\/\/\S+/gi, " ");
  const matches = [...candidateText.matchAll(/(^|[^A-Z0-9_:.])([A-Z][A-Z0-9_]{0,19}-[1-9][0-9]*)(?![A-Z0-9_])/gi)].map(
    (match) => match[2],
  );
  return [...new Set(matches.map((key) => key.toUpperCase()))].filter((key) =>
    jiraRoutes.value.some((route) =>
      route.issueKeyPrefixes.some((prefix) => prefix.toUpperCase() === key.split("-")[0]),
    ),
  );
});
const jiraCandidateSelection = ref("");
const jiraCandidateConnection = ref("");
const jiraCandidateRoutes = computed(() => {
  const prefix = jiraCandidateSelection.value.split("-")[0].toUpperCase();
  return jiraRoutes.value.filter((route) => route.issueKeyPrefixes.some((item) => item.toUpperCase() === prefix));
});
const jiraVerifyBusy = ref(false);
let jiraVerifyGeneration = 0;
const jiraVerifyMessage = ref("");
type VerifiedJiraIssue = {
  ref: {
    provider?: string;
    connectionId?: string;
    issueId?: string;
    issueKey?: string;
  };
  summary?: string;
  title?: string;
  status?: string;
  ownIdentity?: { displayName: string };
};
const verifiedJiraCandidate = ref<VerifiedJiraIssue | null>(null);
async function verifyJiraCandidate() {
  const key = jiraCandidateSelection.value;
  const route = jiraRoutes.value.find((item) => item.connectionId === jiraCandidateConnection.value);
  if (!key || !route || !api.searchJiraIssues || !api.getJiraIssue) return;
  const generation = ++jiraVerifyGeneration;
  try {
    jiraVerifyBusy.value = true;
    jiraVerifyMessage.value = "";
    const result = (await api.searchJiraIssues({
      connectionId: route.connectionId,
      jql: `key = "${key}"`,
      limit: 5,
    })) as unknown;
    const issues: unknown[] = Array.isArray(result)
      ? result
      : result && typeof result === "object" && "issues" in result && Array.isArray(result.issues)
        ? result.issues
        : [];
    const issue = issues.find(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        "ref" in entry &&
        entry.ref !== null &&
        typeof entry.ref === "object" &&
        (entry as { ref: { connectionId?: unknown; issueKey?: unknown } }).ref.connectionId === route.connectionId &&
        typeof (entry as { ref: { issueKey?: unknown } }).ref.issueKey === "string" &&
        (entry as { ref: { issueKey: string } }).ref.issueKey.toUpperCase() === key.toUpperCase(),
    );
    const issueRef: { issueId?: unknown } | null =
      issue && typeof issue === "object" && "ref" in issue && issue.ref && typeof issue.ref === "object"
        ? (issue as { ref: { issueId?: unknown } }).ref
        : null;
    if (!issueRef || typeof issueRef.issueId !== "string")
      throw new Error("No matching issue found on this connection.");
    const verified = await api.getJiraIssue({
      connectionId: route.connectionId,
      issueId: issueRef.issueId,
    });
    if (
      !verified ||
      typeof verified !== "object" ||
      !("ref" in verified) ||
      !verified.ref ||
      typeof verified.ref !== "object"
    )
      throw new Error("Jira returned an invalid issue reference.");
    const verifiedRef = verified.ref as { connectionId?: unknown; issueKey?: unknown };
    if (verifiedRef.connectionId !== route.connectionId || typeof verifiedRef.issueKey !== "string")
      throw new Error("Jira returned an issue from a different connection.");
    if (generation !== jiraVerifyGeneration) return;
    verifiedJiraCandidate.value = verified as VerifiedJiraIssue;
    jiraVerifyMessage.value = "Issue verified. This does not create a workspace or Jira association.";
  } catch (cause) {
    if (generation !== jiraVerifyGeneration) return;
    verifiedJiraCandidate.value = null;
    jiraVerifyMessage.value = userFacingMessage(cause, "Could not verify Jira issue.");
    rlog("warn", "[jira] PR tab issue verification failed", {
      connectionId: route.connectionId,
      issueKey: key,
      code: jiraFailureCode(cause),
    });
  } finally {
    if (generation === jiraVerifyGeneration) jiraVerifyBusy.value = false;
  }
}
const canCreateJiraLink = computed(
  () => typeof api.previewJiraWrite === "function" && typeof api.executeJiraWrite === "function",
);

const prTitle = ref<string>("");
const prDescription = ref<string>("");
const templateLoading = ref(false);
const templateMessage = ref("");
const templateOptions = ref<{ value: string; label: string }[]>([]);
const selectedTemplate = ref("");
const templateListPartial = ref(false);
const defaultTemplate = ref<{ path: string; body: string } | null>(null);
const prTargetBranch = ref<string>("");
// GitLab fork: the projects a merge request can target (filled by the remote-branch load); the first is the default.
const remoteTargetProjects = computed<{ id: string; label: string }[]>(() => props.gitUi.remoteTargetProjects || []);
const prTargetProjectId = ref<string>("");
watch(
  remoteTargetProjects,
  (projects) => {
    if (!projects.some((project) => project.id === prTargetProjectId.value))
      prTargetProjectId.value = projects[0]?.id ?? "";
  },
  { immediate: true },
);
const selectedBranchSearchRepository = ref("");
const branchSearchRepositoryOptions = computed(() => {
  const repository = props.githubRepository;
  if (!repository) return [];
  const options = (props.githubSearchRepositories || []).map((option) =>
    option.value.toLowerCase() === repository.toLowerCase() ? { ...option, value: repository } : option,
  );
  return options.some((option) => option.value === repository)
    ? options
    : [{ value: repository, label: repository }, ...options];
});
const branchSearchRepository = computed({
  get: () =>
    branchSearchRepositoryOptions.value.find((option) => option.value === selectedBranchSearchRepository.value)
      ?.value ||
    props.githubRepository ||
    "",
  set: (value: string) => {
    selectedBranchSearchRepository.value = value;
  },
});
const createTargetRepositoryOptions = computed(() => {
  const primary = props.githubRepository;
  const tracking = props.githubTrackingSource;
  if (!primary || !tracking || !props.githubRepositoryUrl || !api.githubListRemoteBranches) return [];
  return branchSearchRepositoryOptions.value.filter(
    (option) => option.value === primary || option.value.toLowerCase() !== tracking.repository.toLowerCase(),
  );
});
const createTargetRepository = ref("");
const selectedCreateTargetRepository = computed({
  get: () =>
    createTargetRepositoryOptions.value.find(({ value }) => value === createTargetRepository.value)?.value ||
    props.githubRepository ||
    "",
  set: (value: string) => {
    createTargetRepository.value = value;
  },
});
const githubForkTarget = computed(() => {
  const source = props.githubTrackingSource;
  const repository = selectedCreateTargetRepository.value;
  if (!source || !repository || repository === props.githubRepository) return undefined;
  return { repository, sourceRepository: source.repository, sourceBranch: source.branch };
});
const forkBranches = ref<string[]>([]);
const forkBranchesLoading = ref(false);
const forkBranchesError = ref("");
let forkBranchesGeneration = 0;
const remoteBranchesLoading = computed(() =>
  githubForkTarget.value ? forkBranchesLoading.value : props.gitUi.remoteBranchesLoading,
);
const remoteBranchesError = computed(() =>
  githubForkTarget.value ? forkBranchesError.value : props.gitUi.remoteBranchesError,
);
const templateRequest = computed(() => {
  const { workspaceId, activeConnectionId, githubRepositoryUrl } = props;
  if (!githubRepositoryUrl || !activeConnectionId) return null;
  return {
    workspaceId,
    rootPath: gitUiStore.getActiveRoot(workspaceId),
    connectionId: activeConnectionId,
    expectedGitHubRepositoryUrl: githubRepositoryUrl,
    ...(githubForkTarget.value && { githubForkTarget: githubForkTarget.value }),
  };
});
let templateGeneration = 0;
let appliedTemplate = "";
watch([templateRequest, () => props.snapshot.branch, () => appStore.myActiveProfileId], () => {
  templateGeneration++;
  templateLoading.value = false;
  templateMessage.value = "";
  templateOptions.value = [];
  selectedTemplate.value = "";
  defaultTemplate.value = null;
  templateListPartial.value = false;
  if (appliedTemplate && prDescription.value === appliedTemplate) prDescription.value = "";
  appliedTemplate = "";
});

async function loadPullRequestTemplate(path?: string) {
  const request = templateRequest.value;
  if (!request || !api.githubGetPullRequestTemplate || templateLoading.value || prDescription.value.trim()) return;
  const generation = ++templateGeneration;
  const original = prDescription.value;
  templateLoading.value = true;
  templateMessage.value = "";
  try {
    const saved = defaultTemplate.value;
    const { template, alternatives } =
      path && path === saved?.path
        ? { template: saved, alternatives: undefined }
        : await api.githubGetPullRequestTemplate({
            ...request,
            ...(path ? { templatePath: path } : { includeAlternatives: true }),
          });
    if (generation !== templateGeneration || original !== prDescription.value) return;
    if (!path) templateListPartial.value = alternatives?.partial ?? false;
    if (!path && alternatives?.paths.length) {
      defaultTemplate.value = template?.body.trim() ? template : null;
      const options = defaultTemplate.value
        ? [{ value: defaultTemplate.value.path, label: `Default · ${defaultTemplate.value.path}` }]
        : [];
      templateOptions.value = [...options, ...alternatives.paths.map((name) => ({ value: name, label: name }))];
      if (templateOptions.value.length === 1) selectedTemplate.value = templateOptions.value[0].value;
      return;
    }
    if (!template?.body.trim()) {
      templateMessage.value = "No repository template found.";
      return;
    }
    appliedTemplate = template.body;
    prDescription.value = appliedTemplate;
    if (path) templateListPartial.value = false;
    templateOptions.value = [];
    selectedTemplate.value = "";
  } catch (error) {
    if (generation === templateGeneration)
      templateMessage.value = userFacingMessage(error, "Could not load the repository template.");
  } finally {
    if (generation === templateGeneration) templateLoading.value = false;
  }
}
watch([() => props.workspaceId, () => props.githubRepositoryUrl, () => props.activeConnectionId], () => {
  selectedBranchSearchRepository.value = "";
  createTargetRepository.value = "";
});

const branchSearchRequest = computed(() => {
  const repository = branchSearchRepository.value;
  const connectionId = props.activeConnectionId;
  const head = props.githubTrackingSource?.branch || props.snapshot.branch;
  const base = prTargetBranch.value;
  if (
    !repository ||
    !connectionId ||
    typeof head !== "string" ||
    !gitHubPullRequestSearchBranchPattern.test(head) ||
    !gitHubPullRequestSearchBranchPattern.test(base)
  )
    return null;
  return { connectionId, repository, query: "", state: "open" as const, head, base };
});
const branchSearchResult = ref<GitHubPullRequestSearchResult | null>(null);
const branchSearchBusy = ref(false);
const branchSearchError = ref("");
const branchCandidateBusy = ref(false);
const verifiedBranchCandidate = ref<GitHubPullRequestLookup | null>(null);
let branchSearchGeneration = 0;
watch(
  [
    branchSearchRequest,
    () => props.workspaceId,
    () => props.githubRepositoryUrl,
    () => props.githubTrackingSource?.repository,
    () => props.snapshot.branch,
    () => appStore.myActiveProfileId,
  ],
  () => {
    branchSearchGeneration++;
    branchSearchResult.value = null;
    branchSearchBusy.value = false;
    branchCandidateBusy.value = false;
    verifiedBranchCandidate.value = null;
    branchSearchError.value = "";
  },
);

async function findBranchPullRequests() {
  const request = branchSearchRequest.value;
  const origin = gitHubWorkItemOrigin(props.githubRepositoryUrl);
  if (!request || !origin || !api.searchGitHubPullRequests || branchSearchBusy.value || branchCandidateBusy.value)
    return;
  const generation = ++branchSearchGeneration;
  branchSearchBusy.value = true;
  verifiedBranchCandidate.value = null;
  branchSearchResult.value = null;
  branchSearchError.value = "";
  try {
    const result = await api.searchGitHubPullRequests(request);
    if (generation !== branchSearchGeneration) return;
    const items = result.items.filter(
      (item) =>
        item.repository.toLowerCase() === request.repository.toLowerCase() &&
        Number.isSafeInteger(item.number) &&
        item.number > 0 &&
        item.webUrl.toLowerCase() === `${origin}/${request.repository}/pull/${item.number}`.toLowerCase(),
    );
    branchSearchResult.value = { ...result, items, partial: result.partial || items.length !== result.items.length };
  } catch (error) {
    if (generation === branchSearchGeneration) {
      branchSearchError.value = userFacingMessage(error, "GitHub pull request search failed.");
      rlog("warn", "Could not search GitHub pull requests", {
        workspaceId: props.workspaceId,
        message: userFacingMessage(error, "unknown error"),
      });
    }
  } finally {
    if (generation === branchSearchGeneration) branchSearchBusy.value = false;
  }
}

async function verifyBranchCandidate(candidate: GitHubPullRequestSearchResult["items"][number]) {
  const request = branchSearchRequest.value;
  if (!request || !api.lookupGitHubPullRequest || branchCandidateBusy.value) return;
  const generation = branchSearchGeneration;
  branchCandidateBusy.value = true;
  verifiedBranchCandidate.value = null;
  branchSearchError.value = "";
  try {
    const result = await api.lookupGitHubPullRequest({
      connectionId: request.connectionId,
      repository: request.repository,
      reference: candidate.webUrl,
    });
    if (generation !== branchSearchGeneration) return;
    if (
      result.number !== candidate.number ||
      result.repository.toLowerCase() !== request.repository.toLowerCase() ||
      result.webUrl.toLowerCase() !== candidate.webUrl.toLowerCase() ||
      result.state !== "open" ||
      result.sourceBranch !== request.head ||
      result.targetBranch !== request.base
    ) {
      throw new Error("The pull request no longer matches these branches.");
    }
    if (!result.sourceRepository || !githubWorkItemRepository.test(result.sourceRepository)) {
      throw new Error("GitHub could not verify the pull request’s source repository.");
    }
    const trackingRepository = props.githubTrackingSource?.repository;
    if (trackingRepository && result.sourceRepository.toLowerCase() !== trackingRepository.toLowerCase()) {
      throw new Error("The pull request comes from a different repository than this branch’s tracking remote.");
    }
    verifiedBranchCandidate.value = result;
  } catch (error) {
    if (generation === branchSearchGeneration) {
      branchSearchError.value = userFacingMessage(error, "GitHub pull request verification failed.");
      rlog("warn", "Could not verify GitHub pull request", {
        workspaceId: props.workspaceId,
        message: userFacingMessage(error, "unknown error"),
      });
    }
  } finally {
    if (generation === branchSearchGeneration) branchCandidateBusy.value = false;
  }
}

const githubLinkRootPath = computed(() => props.githubLinkRootPath ?? gitUiStore.getActiveRoot(props.workspaceId));
const linkActionBusy = ref(false);
const linkActionMessage = ref("");
watch([() => props.workspaceId, () => githubLinkRootPath.value], () => {
  linkActionMessage.value = "";
});

async function changeWorkspacePullRequest(action: GitHubWorkspacePullRequestChange["action"]) {
  if (!api.changeGitHubWorkspacePullRequest || linkActionBusy.value) return;
  const workspaceId = props.workspaceId;
  const rootPath = githubLinkRootPath.value;
  let request: GitHubWorkspacePullRequestChange;
  if (action === "link") {
    const verified = verifiedBranchCandidate.value;
    const tracking = props.githubTrackingSource;
    const origin = gitHubWorkItemOrigin(props.githubRepositoryUrl);
    if (!verified?.sourceRepository || !tracking || !origin || !props.activeConnectionId) return;
    request = {
      action,
      workspaceId,
      rootPath,
      target: {
        connectionId: props.activeConnectionId,
        origin,
        repository: verified.repository,
        number: verified.number,
        ...(verified.pullRequestNodeId && { nodeId: verified.pullRequestNodeId }),
      },
      sourceRepository: verified.sourceRepository,
      sourceBranch: verified.sourceBranch,
      targetBranch: verified.targetBranch,
    };
  } else {
    const link = props.savedGitHubPrLink;
    if (!link) return;
    const { connectionId, origin, repository, number } = link;
    request = { action, workspaceId, rootPath, target: { connectionId, origin, repository, number } };
  }
  linkActionBusy.value = true;
  linkActionMessage.value = "";
  try {
    const payload = (await api.changeGitHubWorkspacePullRequest(request)) as StatePayload;
    appStore.adoptPayload(payload);
    if (action === "link") verifiedBranchCandidate.value = null;
  } catch (error) {
    if (workspaceId === props.workspaceId && rootPath === githubLinkRootPath.value)
      linkActionMessage.value = userFacingMessage(error, "Could not update the pull request link.");
  } finally {
    linkActionBusy.value = false;
  }
}

const canOpenBrowserTab = Boolean(window.strideterm?.openExternal);

async function openLinkedPullRequestTab(url: string) {
  try {
    await appStore.quickAddTemplateTab(url, `PR #${props.linkedGitHubPr?.number || props.linkedGitHubPr?.id}`, "", {
      workspaceId: props.workspaceId,
      isolatedBrowserSession: true,
    });
  } catch (error) {
    linkActionMessage.value = userFacingMessage(error, "Could not open the pull request tab.");
    rlog("warn", "Could not open the pull request tab", {
      workspaceId: props.workspaceId,
      message: userFacingMessage(error, "unknown error"),
    });
  }
}

async function copyLinkedPullRequest(url: string) {
  try {
    await navigator.clipboard.writeText(url);
    linkActionMessage.value = "Pull request link copied.";
  } catch (error) {
    linkActionMessage.value = userFacingMessage(error, "Could not copy the pull request link.");
    rlog("warn", "Could not copy the pull request link", {
      workspaceId: props.workspaceId,
      message: userFacingMessage(error, "unknown error"),
    });
  }
}

const stackBasePreview = ref<GitHubStackBasePreview>();
const stackBaseBusy = ref(false);
const registerStack = ref(false);
const stackBaseMessage = ref("");
let stackBaseGeneration = 0;
watch(
  [
    prTargetBranch,
    () => props.workspaceId,
    () => props.githubRepositoryUrl,
    () => props.activeConnectionId,
    () => props.snapshot?.branch,
    () => gitUiStore.getActiveRoot(props.workspaceId),
    () => appStore.myActiveProfileId,
  ],
  () => {
    stackBaseGeneration++;
    stackBasePreview.value = undefined;
    registerStack.value = false;
    stackBaseMessage.value = "";
    stackBaseBusy.value = false;
  },
);
async function checkStackBase() {
  if (!api.previewGitHubStackBase || !prTargetBranch.value || stackBaseBusy.value) return;
  const generation = ++stackBaseGeneration;
  stackBaseBusy.value = true;
  stackBasePreview.value = undefined;
  registerStack.value = false;
  stackBaseMessage.value = "";
  try {
    const preview = await api.previewGitHubStackBase({
      workspaceId: props.workspaceId,
      rootPath: gitUiStore.getActiveRoot(props.workspaceId),
      targetBranch: prTargetBranch.value,
    });
    if (generation !== stackBaseGeneration) return;
    stackBasePreview.value = preview;
    if (preview.status === "none") stackBaseMessage.value = "No open parent pull request uses this branch.";
    if (preview.status === "not-top")
      stackBaseMessage.value =
        "Another pull request is already stacked on top of the parent pull request. A new pull request can only be added at the top of a stack.";
    if (preview.status === "unsupported")
      stackBaseMessage.value = "This GitHub server does not support stacked pull requests.";
    if (preview.status === "unknown") stackBaseMessage.value = "GitHub could not verify a stack base for this branch.";
  } catch (error) {
    if (generation === stackBaseGeneration)
      stackBaseMessage.value = userFacingMessage(error, "Could not check the stack base.");
  } finally {
    if (generation === stackBaseGeneration) stackBaseBusy.value = false;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prResult = ref<Record<string, any> | null>(null);
const metadataTarget = computed(() => {
  const pullRequestUrl = props.linkedGitHubPr?.webUrl || (prResult.value?.ok ? prResult.value.url : "");
  if (!props.githubRepository || !props.activeConnectionId || typeof pullRequestUrl !== "string" || !pullRequestUrl)
    return null;
  return {
    workspaceId: props.workspaceId,
    rootPath: gitUiStore.getActiveRoot(props.workspaceId),
    connectionId: props.activeConnectionId,
    pullRequestUrl,
  };
});
type LinkedJiraIssue = {
  ref: { provider: "jira"; connectionId: string; issueId: string; issueKey: string };
  summary?: string;
  status?: string;
  ownIdentity?: { displayName: string };
};
const activeWorkspace = computed(() => {
  const workspace = appStore.payload?.appState?.workspaces?.find((item) => item.id === props.workspaceId);
  return (workspace?.profileId || "default") === appStore.myActiveProfileId ? workspace : undefined;
});
const linkedJiraIssues = computed<LinkedJiraIssue[]>(
  () => (activeWorkspace.value as { workItems?: LinkedJiraIssue[] } | undefined)?.workItems || [],
);
const githubClosingIssue = ref("");
const githubClosingIssues = computed(() => {
  const { githubRepository, githubRepositoryUrl } = props;
  if (!githubRepository || !githubRepositoryUrl) return [];
  const items = (activeWorkspace.value as { githubWorkItems?: GitHubWorkItem[] } | undefined)?.githubWorkItems || [];
  return items
    .filter((item) => item.status === "open" && gitHubWorkItemUrl(item, githubRepositoryUrl))
    .map(({ ref, summary }) => ({
      value: JSON.stringify([ref.connectionId, ref.issueId, ref.repository, ref.number]),
      label: `${ref.repository}#${ref.number} · ${summary}`,
      line:
        ref.repository.toLowerCase() === githubRepository.toLowerCase()
          ? `Fixes #${ref.number}`
          : `Fixes ${ref.repository}#${ref.number}`,
    }));
});
const githubClosingLine = computed(
  () => githubClosingIssues.value.find((issue) => issue.value === githubClosingIssue.value)?.line,
);
watch(
  [
    () => props.workspaceId,
    () => props.githubRepositoryUrl,
    () => props.activeConnectionId,
    () => props.snapshot?.branch,
  ],
  () => {
    githubClosingIssue.value = "";
  },
);
watch(githubClosingLine, (line) => {
  if (!line) githubClosingIssue.value = "";
});
const jiraLinkIssues = computed<LinkedJiraIssue[]>(() => {
  const verified = verifiedJiraCandidate.value;
  const ref = verified?.ref;
  if (
    !ref ||
    ref.provider !== "jira" ||
    typeof ref.connectionId !== "string" ||
    typeof ref.issueId !== "string" ||
    typeof ref.issueKey !== "string"
  )
    return linkedJiraIssues.value;
  const candidate: LinkedJiraIssue = {
    ref: ref as LinkedJiraIssue["ref"],
    summary: verified.summary || verified.title || "Verified Jira issue",
  };
  return linkedJiraIssues.value.some(
    (item) => item.ref.connectionId === ref.connectionId && item.ref.issueId === ref.issueId,
  )
    ? linkedJiraIssues.value
    : [...linkedJiraIssues.value, candidate];
});
const addJiraLink = ref(false);
const jiraIssueRefKey = ref("");
const jiraLinkPhase = ref<"preview" | "execute" | null>(null);
const jiraLinkBusy = computed(() => jiraLinkPhase.value !== null);
const jiraLinkConfirmation = ref<{
  token: string;
  intent: string;
  preview: string;
  account?: { displayName: string; purpose: string };
} | null>(null);
const jiraLinkResult = ref<{ ok: boolean; message: string } | null>(null);
const jiraIssueKey = (issue: LinkedJiraIssue) => `${issue.ref.connectionId}:${issue.ref.issueId}`;
const jiraLinkOptions = computed(() =>
  jiraLinkIssues.value.map((issue) => ({
    value: jiraIssueKey(issue),
    label: `${issue.ref.issueKey} · ${issue.summary || ""}`,
  })),
);
watch(
  jiraLinkIssues,
  (list) => {
    if (list.length === 1) jiraIssueRefKey.value = jiraIssueKey(list[0]);
    else if (!list.some((item) => jiraIssueKey(item) === jiraIssueRefKey.value)) jiraIssueRefKey.value = "";
  },
  { immediate: true },
);
const linkedJiraIssue = computed(
  () =>
    jiraLinkIssues.value.find((item) => jiraIssueKey(item) === jiraIssueRefKey.value) ||
    (!verifiedJiraCandidate.value && jiraLinkIssues.value.length === 1 ? jiraLinkIssues.value[0] : undefined),
);

const prTargetOptions = computed(() => {
  if (githubForkTarget.value) return forkBranches.value;
  const localBranches = (props.snapshot?.branchNames || []).filter(
    (n: string) => !n.startsWith("origin/") && n !== props.snapshot?.branch,
  );
  const remoteBranches = (props.gitUi.remoteBranches || []).filter((n: string) => n !== props.snapshot?.branch);
  const merged = [...new Set([...localBranches, ...remoteBranches])];
  const priority = ["develop", "main", "master"];
  merged.sort((a, b) => {
    const aIdx = priority.indexOf(a);
    const bIdx = priority.indexOf(b);
    if (aIdx >= 0 && bIdx >= 0) return aIdx - bIdx;
    if (aIdx >= 0) return -1;
    if (bIdx >= 0) return 1;
    return a.localeCompare(b);
  });
  return merged;
});

const prTargetOptionsList = computed(() => prTargetOptions.value.map((b) => ({ value: b, label: b })));
const prCanSubmit = computed(
  () =>
    prTitle.value.trim() &&
    prTargetBranch.value &&
    (!githubForkTarget.value || forkBranches.value.includes(prTargetBranch.value)),
);
watch(
  [githubForkTarget, () => gitUiStore.getActiveRoot(props.workspaceId), () => props.snapshot.branch],
  ([fork], [previousFork]) => {
    if (!fork && !previousFork) return;
    forkBranchesGeneration++;
    forkBranches.value = [];
    forkBranchesLoading.value = false;
    forkBranchesError.value = "";
    prResult.value = null;
    jiraLinkResult.value = null;
    jiraLinkConfirmation.value = null;
    githubClosingIssue.value = "";
    prTargetBranch.value = fork ? "" : (props.baseBranch || "").replace(/^origin\//, "");
    if (fork) void loadRemoteBranches();
  },
);

watch(
  () => props.baseBranch,
  (val) => {
    if (!githubForkTarget.value && !prTargetBranch.value && val) {
      prTargetBranch.value = val.replace(/^origin\//, "");
    }
  },
  { immediate: true },
);

async function onCreatePr() {
  if (!provider.value) return;
  prResult.value = null;
  jiraLinkResult.value = null;
  jiraLinkConfirmation.value = null;
  const closingLine = githubClosingLine.value;
  const description = prDescription.value.trim();
  const hasClosingLine = description
    .split(/\r?\n/)
    .some((line) => line.trim().toLowerCase() === closingLine?.toLowerCase());
  const base = stackBasePreview.value;
  const stackBaseConfirmation =
    !githubForkTarget.value && registerStack.value && (base?.status === "create" || base?.status === "append")
      ? base.confirmation
      : undefined;
  prResult.value = await submitPullRequest(
    gitUiStore,
    props.workspaceId,
    provider.value,
    {
      title: prTitle.value.trim(),
      description:
        closingLine && !hasClosingLine ? [description, closingLine].filter(Boolean).join("\n\n") : description,
      sourceBranch: props.snapshot?.branch || "",
      targetBranch: prTargetBranch.value,
      // A GitHub repository resolves its own account (GitPane passes it as the active connection).
      connectionId:
        (props.githubRepository ? props.activeConnectionId : props.reviewConnectionId || props.activeConnectionId) ||
        "",
      ...(remoteTargetProjects.value.length > 1 && prTargetProjectId.value
        ? { targetProjectId: prTargetProjectId.value }
        : {}),
      ...(props.githubRepository && {
        isDraft: prDraft.value,
        expectedGitHubRepositoryUrl: props.githubRepositoryUrl,
        ...(githubForkTarget.value && { githubForkTarget: githubForkTarget.value }),
      }),
      ...(stackBaseConfirmation && { stackBaseConfirmation }),
    },
    props.gitUi,
  );
  if (!prResult.value?.ok || !addJiraLink.value || !canCreateJiraLink.value) return;
  if (!linkedJiraIssue.value || !prResult.value.url) {
    jiraLinkResult.value = {
      ok: false,
      message: "Pull request created, but no linked Jira issue or PR URL was available for the separate Jira link.",
    };
    return;
  }
  try {
    jiraLinkPhase.value = "preview";
    const preview = (await api.previewJiraWrite?.({
      action: "remote-link",
      ref: linkedJiraIssue.value.ref,
      url: prResult.value.url,
      title: prTitle.value.trim(),
      globalId: prResult.value.url,
      intent: "Link the created pull request to this Jira issue",
    })) as
      | { token: string; intent: string; preview: string; account?: { displayName: string; purpose: string } }
      | undefined;
    if (!preview) throw new Error("Jira write preparation is unavailable.");
    jiraLinkConfirmation.value = preview;
  } catch (cause) {
    const reason = userFacingMessage(cause, "unknown error");
    rlog("warn", "[jira] PR link preview failed", {
      issueKey: linkedJiraIssue.value.ref.issueKey,
      code: jiraFailureCode(cause),
    });
    jiraLinkResult.value = {
      ok: false,
      message: `Pull request created, but Jira link preparation failed: ${reason}`,
    };
  } finally {
    jiraLinkPhase.value = null;
  }
}

async function confirmJiraLink() {
  if (!jiraLinkConfirmation.value || !linkedJiraIssue.value || !prResult.value?.url || !api.executeJiraWrite) return;
  const issueKey = linkedJiraIssue.value.ref.issueKey;
  const confirmation = jiraLinkConfirmation.value;
  try {
    jiraLinkPhase.value = "execute";
    const result = await api.executeJiraWrite({
      action: "remote-link",
      ref: linkedJiraIssue.value.ref,
      url: prResult.value.url,
      title: prTitle.value.trim(),
      globalId: prResult.value.url,
      confirmation,
    });
    jiraLinkConfirmation.value = null;
    if (!result.ok) {
      const error = result.error;
      const reason = userFacingMessage(error.message, "Jira did not accept the link.");
      rlog("warn", "[jira] PR link write failed", {
        issueKey,
        code: error.code,
        status: error.status,
        journalId: error.journalId,
      });
      jiraLinkResult.value = {
        ok: false,
        message:
          error.status === "unknown"
            ? `Pull request created, but the Jira link may have been added. Check ${issueKey} in Jira and reconcile before retrying. ${reason}`
            : `Pull request created, but Jira link failed: ${reason}`,
      };
      return;
    }
    jiraLinkResult.value = { ok: true, message: "Pull request created and Jira link added." };
  } catch (cause) {
    jiraLinkConfirmation.value = null;
    const reason = userFacingMessage(cause, "unknown error");
    rlog("warn", "[jira] PR link write failed", { issueKey, code: jiraFailureCode(cause) });
    jiraLinkResult.value = {
      ok: false,
      message: `Pull request created, but Jira link failed: ${reason}`,
    };
  } finally {
    jiraLinkPhase.value = null;
  }
}

watch(
  jiraCandidateKeys,
  (keys) => {
    if (keys.length === 1) jiraCandidateSelection.value = keys[0];
    else if (!keys.includes(jiraCandidateSelection.value)) jiraCandidateSelection.value = "";
  },
  { immediate: true },
);
watch(
  jiraCandidateRoutes,
  (routes) => {
    if (routes.length === 1) jiraCandidateConnection.value = routes[0].connectionId;
    else if (!routes.some((route) => route.connectionId === jiraCandidateConnection.value))
      jiraCandidateConnection.value = "";
  },
  { immediate: true },
);
watch(
  [jiraCandidateSelection, jiraCandidateConnection],
  () => {
    jiraVerifyGeneration++;
    jiraVerifyBusy.value = false;
    verifiedJiraCandidate.value = null;
    jiraVerifyMessage.value = "";
    if (jiraCandidateSelection.value && jiraCandidateConnection.value) void verifyJiraCandidate();
  },
  { immediate: true },
);

function openExternal(url: string) {
  if (window.strideterm?.openExternal) {
    window.strideterm.openExternal(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
</script>
