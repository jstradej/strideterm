<template>
  <div class="git-view review-shell" style="overflow-y: auto">
    <div style="padding: 16px 20px; max-width: 720px">
      <div class="section-head">
        <div>
          <p class="eyebrow">New Branch</p>
          <h3>{{ gitSnapshot?.branch || "Working branch" }}</h3>
          <p v-if="workspaceRepository" class="nb-repository" data-testid="pre-pr-repository">
            <span>{{ titleCase(providerInfo?.repoNoun || "repository") }}</span>
            <strong>{{ workspaceRepository.name }}</strong>
            <span v-if="workspaceRepository.host">· {{ workspaceRepository.host }}</span>
          </p>
        </div>
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="busyAction === 'refresh'"
          title="Read the branch, its commits and its changes again"
          @click="handleRefresh"
        >
          {{ busyAction === "refresh" ? "Refreshing…" : "↻ Refresh" }}
        </button>
      </div>

      <section v-if="workspace?.giteaIssue" class="nb-issue" aria-label="Linked Gitea issue">
        <div class="nb-issue__text">
          <p class="eyebrow">Gitea issue</p>
          <strong>{{ workspace.giteaIssue.repository }}#{{ workspace.giteaIssue.number }}</strong>
          <span> · {{ workspace.giteaIssue.title }}</span>
        </div>
        <a
          class="button button--ghost button--small"
          :href="workspace.giteaIssue.url"
          @click.prevent="openExternal(workspace.giteaIssue.url)"
          >Open in Gitea ↗</a
        >
      </section>

      <section v-for="item in linkedIssues" :key="item.ref.issueId" class="nb-issue" aria-label="Linked Jira issue">
        <div class="nb-issue__text">
          <p class="eyebrow">Jira issue</p>
          <strong>{{ item.ref.issueKey }}</strong>
          <span v-if="item.summary"> · {{ item.summary }}</span>
          <span v-if="item.status" class="nb-issue__status">{{ item.status }}</span>
        </div>
        <div class="nb-issue__actions">
          <button
            type="button"
            class="button button--ghost button--small"
            :title="`Open ${item.ref.issueKey} in the Jira inbox of this profile.`"
            @click="openIssueInJira(item.ref)"
          >
            Open in Jira
          </button>
          <a
            v-if="jiraIssueWebUrl(item.ref)"
            class="button button--ghost button--small"
            :href="jiraIssueWebUrl(item.ref)!"
            :title="`Open ${item.ref.issueKey} in the browser. Change its status there or in the Jira inbox.`"
            :aria-label="`Open ${item.ref.issueKey} in Jira in the browser`"
            @click.prevent="openExternal(jiraIssueWebUrl(item.ref)!)"
            >Open in Jira ↗</a
          >
          <button
            type="button"
            class="button button--ghost button--small"
            :title="`Open the copy of ${item.ref.issueKey} that Start development put into ${issueFilePath(item.ref.issueKey)}.`"
            @click="openIssueFile(item.ref.issueKey)"
          >
            Issue file
          </button>
        </div>
      </section>

      <section
        v-for="item in githubWorkItems"
        :key="gitHubItemKey(item)"
        class="nb-issue nb-issue--github"
        aria-label="Linked GitHub issue"
      >
        <div class="nb-issue__text">
          <p class="eyebrow">GitHub issue</p>
          <strong>{{ item.ref.repository }}#{{ item.ref.number }}</strong>
          <span v-if="gitHubView(item).title"> · {{ gitHubView(item).title }}</span>
          <span
            class="nb-issue__state"
            :data-github-state="gitHubView(item).status"
            :data-github-status-category="gitHubView(item).pill.category"
            :title="gitHubView(item).pill.title"
            >{{ gitHubView(item).pill.label }}</span
          >
        </div>
        <div class="nb-issue__actions">
          <template v-if="gitHubStatusConfirm[gitHubItemKey(item)]">
            <span class="nb-issue__confirm">
              Set {{ item.ref.repository }}#{{ item.ref.number }} to "{{
                gitHubStatusConfirm[gitHubItemKey(item)]!.name
              }}"? This closes the issue.
            </span>
            <button
              type="button"
              class="button button--ghost button--small"
              title="Keep the issue as it is"
              @click="delete gitHubStatusConfirm[gitHubItemKey(item)]"
            >
              Cancel
            </button>
            <button
              type="button"
              class="button button--small"
              data-testid="github-issue-status-confirm"
              @click="changeGitHubIssueStatus(item, gitHubStatusConfirm[gitHubItemKey(item)]!)"
            >
              Set status
            </button>
          </template>
          <template v-else-if="gitHubConfirm[gitHubItemKey(item)]">
            <span class="nb-issue__confirm">
              {{ gitHubConfirmLabel(item, gitHubConfirm[gitHubItemKey(item)]!) }}
            </span>
            <button
              type="button"
              class="button button--ghost button--small"
              title="Keep the issue as it is"
              @click="delete gitHubConfirm[gitHubItemKey(item)]"
            >
              Cancel
            </button>
            <button
              type="button"
              class="button button--small"
              data-testid="github-issue-confirm"
              @click="changeGitHubIssueState(item, gitHubConfirm[gitHubItemKey(item)]!)"
            >
              {{ gitHubConfirm[gitHubItemKey(item)] === "reopen" ? "Reopen issue" : "Close issue" }}
            </button>
          </template>
          <template v-else>
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
              title="Show the issue in the Issues tab of the GitHub inbox of this profile."
              @click="openGitHubIssueInInbox(item)"
            >
              Open in inbox
            </button>
            <a
              v-if="gitHubWorkItemUrl(item, item.ref.origin)"
              class="button button--ghost button--small"
              :href="gitHubWorkItemUrl(item, item.ref.origin)"
              :title="`Open ${item.ref.repository}#${item.ref.number} on GitHub`"
              :aria-label="`Open ${item.ref.repository}#${item.ref.number} on GitHub`"
              @click.prevent="openExternal(gitHubWorkItemUrl(item, item.ref.origin)!)"
              >↗</a
            >
            <!-- With statuses, the picker replaces Close and Reopen: a status can close or reopen too. -->
            <CustomSelect
              v-if="gitHubStatusChoices(item).length"
              class="nb-issue__status-select"
              aria-label="Issue status"
              :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
              :model-value="gitHubCurrentStatusId(item)"
              :placeholder="gitHubBusy[gitHubItemKey(item)] === 'status' ? 'Changing status…' : 'Change status'"
              :options="gitHubStatusChoices(item).map((option) => ({ value: option.id, label: option.name }))"
              @update:model-value="chooseGitHubIssueStatus(item, $event)"
            />
            <template v-else-if="canChangeGitHubState">
              <template v-if="gitHubView(item).status === 'closed'">
                <button
                  type="button"
                  class="button button--ghost button--small"
                  :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
                  title="Reopen the issue on GitHub"
                  @click="gitHubConfirm[gitHubItemKey(item)] = 'reopen'"
                >
                  {{ gitHubBusy[gitHubItemKey(item)] === "state" ? "Reopening…" : "Reopen" }}
                </button>
              </template>
              <template v-else>
                <button
                  type="button"
                  class="button button--ghost button--small"
                  :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
                  title="Close the issue on GitHub as completed"
                  @click="gitHubConfirm[gitHubItemKey(item)] = 'completed'"
                >
                  {{ gitHubBusy[gitHubItemKey(item)] === "state" ? "Closing…" : "Close as completed" }}
                </button>
                <button
                  type="button"
                  class="button button--ghost button--small"
                  :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
                  title="Close the issue on GitHub as not planned"
                  @click="gitHubConfirm[gitHubItemKey(item)] = 'not_planned'"
                >
                  Close as not planned
                </button>
              </template>
            </template>
            <button
              v-if="typeof api?.unlinkGitHubIssue === 'function'"
              type="button"
              class="button button--ghost button--small"
              :disabled="Boolean(gitHubBusy[gitHubItemKey(item)])"
              title="Remove the link between this workspace and the issue. The issue itself is not changed."
              @click="unlinkGitHubIssue(item)"
            >
              {{ gitHubBusy[gitHubItemKey(item)] === "unlink" ? "Unlinking…" : "Unlink" }}
            </button>
          </template>
        </div>
      </section>

      <section v-if="sourcePullRequest" class="nb-issue" aria-label="Source pull request">
        <div class="nb-issue__text">
          <p class="eyebrow">Source pull request</p>
          <a :href="gitHubWorkspacePullRequestUrl(sourcePullRequest)" target="_blank" rel="noopener noreferrer">
            {{ sourcePullRequest.repository }}#{{ sourcePullRequest.number }}
          </a>
        </div>
      </section>

      <section v-if="sourceDraft" class="nb-issue" aria-label="Source project draft">
        <div class="nb-issue__text">
          <p class="eyebrow">GitHub project draft</p>
          <strong v-if="sourceDraftTarget">{{ sourceDraftTarget.project.title }}</strong>
          <span v-else>Source project unavailable</span>
        </div>
        <button
          v-if="sourceDraftTarget"
          type="button"
          :class="['button', 'button--ghost', 'button--small', openingSourceDraft && 'button--busy']"
          :disabled="openingSourceDraft"
          title="Open the project draft this workspace was started from in the GitHub inbox"
          @click="openSourceDraft"
        >
          {{ openingSourceDraft ? "Opening…" : "Open source draft" }}
        </button>
      </section>

      <section
        v-if="isGitHub && workspace?.quickfix?.hasGitHubIssueContext"
        class="nb-issue"
        aria-label="GitHub issue context"
      >
        <p class="eyebrow">GitHub issue context</p>
        <div class="nb-issue__actions">
          <button
            type="button"
            class="button button--ghost button--small"
            title="Open the copy of the issue that Start development saved in this checkout"
            @click="openGitHubIssueContext"
          >
            Open issue context
          </button>
          <button
            type="button"
            class="button button--ghost button--small"
            title="Show the prompt that tells an agent to use the issue, and copy it"
            @click="previewGitHubIssuePrompt"
          >
            Preview agent prompt
          </button>
        </div>
      </section>

      <!-- Workflow steps -->
      <div style="margin-top: 16px; display: grid; gap: 8px">
        <div :class="['nb-step', hasDirtyOrCommits && 'nb-step--done', !hasDirtyOrCommits && 'nb-step--active']">
          <span class="nb-step__check">{{ hasDirtyOrCommits ? "✅" : "⬜" }}</span>
          <div>
            <strong>1. Implement your changes</strong>
            <p>Use the terminal tabs to write code, run tests, and verify your work.</p>
          </div>
        </div>
        <div :class="['nb-step', hasCommits && 'nb-step--done', hasDirtyOrCommits && !hasCommits && 'nb-step--active']">
          <span class="nb-step__check">{{ hasCommits ? "✅" : "⬜" }}</span>
          <div>
            <strong>2. Commit your changes</strong>
            <p>
              {{
                gitSnapshot?.dirty
                  ? `You have ${gitSnapshot.dirtyCount} uncommitted file(s).`
                  : hasCommits
                    ? unpushedCount > 0
                      ? `${unpushedCount} commit(s) ready to push.`
                      : `${branchCommitCount} commit(s), all pushed.`
                    : "Working tree is clean. Make some changes first."
              }}
            </p>
          </div>
        </div>
        <div
          :class="[
            'nb-step',
            initialCommitDone && 'nb-step--done',
            hasCommits && !initialCommitDone && 'nb-step--active',
          ]"
        >
          <span class="nb-step__check">{{ initialCommitDone ? "✅" : "⬜" }}</span>
          <div>
            <strong>{{ isInitialCommit ? "3. Publish the first commit" : `3. Create a ${prNoun}` }}</strong>
            <p v-if="isInitialCommit">
              {{
                initialCommitDone
                  ? `${gitSnapshot?.branch || "The branch"} is published in the repository.`
                  : initialCommitPublished && hasCommits
                    ? `Push ${unpushedCount} commit(s) to ${gitSnapshot?.branch || "the branch"}.`
                    : hasCommits
                      ? `Publish ${gitSnapshot?.branch || "the branch"} below; it creates the branch in the repository.`
                      : "Commit your changes first, then publish them."
              }}
            </p>
            <p v-else>
              {{
                hasCommits
                  ? `Fill in the form below and create your ${prNounShort}.`
                  : `Commit your changes first, then create a ${prNounShort}.`
              }}
            </p>
          </div>
        </div>
      </div>

      <!-- Commits -->
      <div v-if="hasCommits" style="margin-top: 20px">
        <p class="eyebrow">
          Commits ({{ isInitialCommit ? branchCommitCount : `${branchCommitCount} ahead of base` }})
        </p>
        <div class="review-commits-panel">
          <GitCommitLog
            :commits="recentCommits"
            :ahead-count="unpushedCount"
            selected-commit=""
            @show-info="onShowCommitInfo"
          />
        </div>
      </div>

      <!-- The first commit of an empty repository: there is no branch to merge into, so it is published instead. -->
      <section
        v-if="isInitialCommit"
        class="nb-publish"
        data-testid="pre-pr-initial-commit"
        aria-label="Publish the first commit"
      >
        <p class="eyebrow">First commit</p>
        <template v-if="!initialCommitPublished">
          <h3>Publish as {{ gitSnapshot?.branch || "the first branch" }}</h3>
          <p class="nb-publish__text">
            {{ workspaceRepository?.name || "The repository" }} was empty. Publishing pushes this branch and creates it
            there. A {{ prNoun }} needs a branch to merge into, so the first commit has none; later work starts from
            this branch with New Branch.
          </p>
          <button
            type="button"
            class="button"
            :disabled="!hasCommits || publishingInitialCommit"
            :title="
              hasCommits
                ? `Push ${gitSnapshot?.branch || 'the branch'} and create it in the repository`
                : 'Commit your changes first'
            "
            @click="publishInitialCommit"
          >
            {{ publishingInitialCommit ? "Publishing…" : `Publish as ${gitSnapshot?.branch || "branch"}` }}
          </button>
        </template>
        <template v-else>
          <h3>{{ gitSnapshot?.branch }} is published</h3>
          <p class="nb-publish__text">
            {{
              unpushedCount > 0
                ? `${unpushedCount} commit(s) are not pushed yet; push them from the Git tab.`
                : `Start the next change from ${gitSnapshot?.branch} with New Branch; it gets a ${prNoun} as usual.`
            }}
          </p>
        </template>
      </section>

      <!-- PR creation form -->
      <div v-else style="margin-top: 20px; border-top: 1px solid var(--border); padding-top: 16px">
        <p class="eyebrow">Create {{ titleCase(prNoun) }}</p>
        <h3 style="margin-top: 4px">
          {{ gitSnapshot?.branch || "?" }} &rarr;
          <template v-if="workspaceRepository">{{ workspaceRepository.name }} : </template
          >{{ prFormTarget || baseBranch || "?" }}
        </h3>
        <div class="git-pr-form" style="margin-top: 12px">
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Source branch</span>
            <input class="git-pr-form__input" type="text" :value="gitSnapshot?.branch || ''" disabled />
          </label>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Target branch</span>
            <CustomSelect
              v-model="prFormTarget"
              class="git-branch-select"
              placeholder="-- select target --"
              :options="prFormTargetOptions"
            />
            <button
              v-if="!prFormLoadingBranches"
              type="button"
              class="button button--ghost button--small"
              style="margin-left: 6px"
              title="Read the branches of the remote repository for the target list"
              @click="loadPrBranches"
            >
              Load remote branches
            </button>
            <span v-else style="font-size: 12px; color: var(--muted); margin-left: 6px">Loading...</span>
          </label>
          <p v-if="prFormBranchesError" class="git-pr-form__error" role="alert">{{ prFormBranchesError }}</p>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Title</span>
            <input
              v-model="prFormTitle"
              class="git-pr-form__input"
              type="text"
              :placeholder="`${capFirst(prNoun)} title`"
            />
          </label>
          <label class="git-pr-form__field">
            <span class="git-pr-form__label">Description</span>
            <textarea
              v-model="prFormDescription"
              class="git-pr-form__input git-pr-form__textarea"
              placeholder="Optional description"
              rows="4"
            ></textarea>
          </label>
          <label class="git-pr-form__field" style="flex-direction: row; align-items: center; gap: 8px">
            <input v-model="prFormDraft" type="checkbox" />
            <span>Create as draft</span>
          </label>
          <div class="git-operation-actions">
            <button
              type="button"
              class="button"
              :disabled="!prFormCanSubmit || prFormBusy"
              :title="
                prFormCanSubmit
                  ? `Create the ${prNoun} from this branch into the target branch`
                  : `Choose a target branch and enter a title to create the ${prNoun}`
              "
              @click="handleCreatePr"
            >
              {{
                prFormBusy
                  ? "Creating…"
                  : prFormDraft
                    ? `Create Draft ${titleCase(prNoun)}`
                    : `Create ${titleCase(prNoun)}`
              }}
            </button>
          </div>
          <p v-if="prFormResult" :class="['git-card__hint', prFormResult.ok ? '' : 'git-card__hint--warning']">
            {{ prFormResult.summary }}
            <a
              v-if="prFormResult.url"
              :href="prFormResult.url"
              style="color: var(--accent); text-decoration: underline"
              @click.prevent="openExternal(prFormResult.url)"
              >{{ prFormResult.ok ? "Open in browser" : "Check on GitHub" }}</a
            >
          </p>
          <GitHubPrCreationRecovery
            v-if="prFormResult?.operationId"
            :key="prFormResult.operationId"
            :operation-id="prFormResult.operationId"
            :discard="api.discardOperation"
            @cleared="prFormResult = null"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, inject, watch, onMounted } from "vue";
import { apiKey } from "../../../types/keys.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { useGitUiStore } from "../../../stores/git-ui.js";
import GitCommitLog from "../git/GitCommitLog.vue";
import GitHubPrCreationRecovery from "../git/GitHubPrCreationRecovery.vue";
import CustomSelect from "../../common/CustomSelect.vue";
import { openPathInFilesTab } from "../../../app/open-in-files-tab.js";
import {
  gitHubWorkItemOrigin,
  gitHubWorkItemUrl,
  type GitHubWorkItem,
} from "../../../../electron/shared/github-work-item.js";
import type { GitHubIssue } from "../../../../electron/shared/github-issue.js";
import { useGitHubIssuesNavigation } from "../../../stores/github-issues-navigation.js";
import { useJiraIssueLinkRoutes } from "../../../composables/useJiraIssueLinkRoutes.js";
import { jiraIssueUrl } from "../../../lib/jira-issue-links.js";
import type { GitHubConnection } from "../../../../electron/shared/types/state.js";
import { useGitHubProjectsNavigation } from "../../../stores/github-projects-navigation.js";
import { gitHubWorkspacePullRequestUrl } from "../../../../electron/shared/github-workspace-pr.js";
import {
  gitHubIssueContextPath,
  gitHubIssueDevelopmentPrompt,
  gitHubIssuePill,
  isGitHubDuplicateStatus,
  type GitHubIssueFilterOptions,
  type GitHubIssueStatusOption,
} from "../../../../electron/shared/github-issue.js";
import { jiraIssueFilePath } from "../../../../electron/shared/jira-development.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { reviewProviderInfo, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import { canRunRepositoryActions, lostAnswerAs } from "../../../lib/repository-actions.js";

const props = defineProps<{ workspaceId: string }>();

const appStore = useAppStore();
const notifications = useNotificationStore();
const gitUiStore = useGitUiStore();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = inject<any>(apiKey);

const workspace = computed(() =>
  (appStore.payload?.appState?.workspaces || []).find((ws) => ws.id === props.workspaceId),
);
// Per-provider calls, one entry per registry provider. An unknown provider has no entry: creating a pull request
// then fails with a message instead of silently using Azure's endpoints.
const providerInfo = computed(() => reviewProviderInfo(workspace.value?.review?.provider));
const prNoun = computed(() => providerInfo.value?.prNoun ?? "pull request");
const prNounShort = computed(() => providerInfo.value?.prNounShort ?? "PR");
const capFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const titleCase = (text: string) => text.replace(/\b\w/g, (c) => c.toUpperCase());
function providerCalls() {
  const id = providerInfo.value?.id;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const calls: Record<ReviewProviderId, any> = {
    "azure-devops": {
      listBranches: api.azureListRemoteBranches,
      create: api.azureCreatePullRequest,
      refresh: () => appStore.refreshAzure(),
      markSeen: (key: string) => appStore.markAzurePrSeen(key),
    },
    github: {
      listBranches: api.githubListRemoteBranches,
      create: api.githubCreatePullRequest,
      refresh: () => appStore.refreshGitHub(),
      markSeen: (key: string) => appStore.markGitHubPrSeen(key),
    },
    gitea: {
      listBranches: () =>
        appStore.giteaRequest({
          operation: "branches",
          connectionId: String(workspace.value?.review?.connectionId || ""),
          repository: String(workspace.value?.review?.repository?.fullName || ""),
        }),
      create: async (input: {
        workspaceId: string;
        title: string;
        description: string;
        targetBranch: string;
        isDraft: boolean;
      }) => ({
        result: await appStore.giteaRequest({
          operation: "create-pull",
          connectionId: String(workspace.value?.review?.connectionId || ""),
          repository: String(workspace.value?.review?.repository?.fullName || ""),
          workspaceId: input.workspaceId,
          title: input.title,
          body: input.description,
          targetBranch: input.targetBranch,
          draft: input.isDraft,
        }),
      }),
      refresh: () => appStore.refreshGitea(),
      markSeen: (key: string) => appStore.markGiteaPrSeen(key),
    },
    gitlab: {
      listBranches: api.gitlabListRemoteBranches,
      create: api.gitlabCreatePullRequest,
      refresh: () => appStore.refreshGitLab(),
      markSeen: (key: string) => appStore.markGitLabPrSeen(key),
    },
  };
  if (!id) throw new Error(`Unsupported review provider: ${String(workspace.value?.review?.provider)}`);
  // eslint-disable-next-line security/detect-object-injection -- id is a registry provider id
  return calls[id];
}
const sourcePullRequest = computed(() => workspace.value?.quickfix?.githubPullRequestSource);
const sourceDraft = computed(() => workspace.value?.quickfix?.githubProjectDraftSource);
const openingSourceDraft = ref(false);
const sourceDraftTarget = computed(() => {
  const source = sourceDraft.value;
  const profileId = appStore.myActiveProfileId || "default";
  if (!source || (workspace.value?.profileId || "default") !== profileId) return undefined;
  const connections = (appStore.payload?.github?.connections || []) as Array<
    GitHubConnection & { accessDenied?: boolean }
  >;
  const account = connections.find(
    (connection) =>
      connection.id === source.connectionId &&
      connection.enabled !== false &&
      connection.accessDenied !== true &&
      (connection.profileId || "default") === profileId &&
      gitHubWorkItemOrigin(connection.hostUrl || "https://github.com") === source.origin,
  );
  const project = account?.projects?.find(
    (item) => item.projectId === source.projectId && gitHubWorkItemOrigin(item.url) === source.origin,
  );
  const inbox = appStore.payload?.appState?.workspaces.find(
    (item) => item.kind === "github" && (item.profileId || "default") === profileId,
  );
  return project && inbox ? { source, project, inboxId: inbox.id } : undefined;
});

async function openSourceDraft() {
  const target = sourceDraftTarget.value;
  if (!target || openingSourceDraft.value) return;
  openingSourceDraft.value = true;
  try {
    await notifications.runWithToast("Could not open GitHub project draft", async () => {
      await useGitHubProjectsNavigation().open(
        {
          workspaceId: target.inboxId,
          connectionId: target.source.connectionId,
          projectId: target.project.projectId,
          viewId: target.project.viewId,
          repository: "",
          draftItemId: target.source.itemId,
        },
        appStore.activateWorkspace,
      );
    });
  } finally {
    openingSourceDraft.value = false;
  }
}
const isGitHub = computed(() => workspace.value?.review?.provider === "github");
const prKey = computed(() => workspace.value?.review?.prKey || "");
// This component is only mounted while the workspace has no PR yet (see
// AzureReviewPane's `v-if="!detail && isPrePrWorkspace"`), so this is always
// true for the lifetime of the instance — kept as its own computed (rather
// than assumed) so the watches below read the same way they did before the
// extraction.
const isPrePrWorkspace = computed(() => !workspace.value?.review?.prKey && !!providerInfo.value);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const gitSnapshot = computed(() => appStore.getGitSnapshot(props.workspaceId) as Record<string, any> | null);
const aheadCount = computed(() => gitSnapshot.value?.aheadCount || 0);
const baseBranch = computed(() => workspace.value?.quickfix?.baseBranch || "");
/**
 * The repository this workspace's branch and pull request belong to, from what its creation recorded: GitHub keeps
 * owner and repo, GitLab the project path, Azure DevOps project and repository; the remote URL is the fallback.
 */
const workspaceRepository = computed(() => {
  const quickfix = workspace.value?.quickfix as
    | (NonNullable<NonNullable<typeof workspace.value>["quickfix"]> & { owner?: string; repo?: string })
    | null
    | undefined;
  if (!quickfix) return null;
  const remote = URL.parse(quickfix.remoteUrl || "");
  const fromRemote = remote?.pathname.replace(/^\/+|\.git$|\/+$/g, "") || "";
  const name =
    (quickfix.owner && quickfix.repo && `${quickfix.owner}/${quickfix.repo}`) ||
    // A GitLab project path already holds its namespace; an Azure DevOps repository name does not.
    (quickfix.repositoryName?.includes("/") && quickfix.repositoryName) ||
    (quickfix.projectName && quickfix.repositoryName && `${quickfix.projectName}/${quickfix.repositoryName}`) ||
    quickfix.repositoryName ||
    fromRemote;
  return name ? { name, host: remote?.host || "" } : null;
});
// A gone upstream (configured, but the remote branch does not exist yet) counts as none for an initial commit.
const initialCommitUnpublished = computed(
  () =>
    workspace.value?.quickfix?.initialCommit === true &&
    (!gitSnapshot.value?.upstream || gitSnapshot.value?.upstreamGone === true),
);
// aheadCount is measured against the upstream, which an unpublished branch does not have (it reads 0 there).
// Commits made on this branch are measured against its base; the unpushed ones against the upstream when there is one.
const branchCommitCount = computed(() =>
  // The first commit of an empty repository has no base: every commit on the branch is its own, also after
  // publishing, when its base (the same branch on the remote) would compare it with itself.
  workspace.value?.quickfix?.initialCommit === true
    ? Number(gitSnapshot.value?.commitCount || 0)
    : Math.max(Number(gitSnapshot.value?.compareWithBase?.aheadCount || 0), aheadCount.value),
);
const unpushedCount = computed(() =>
  gitSnapshot.value?.upstream && !initialCommitUnpublished.value ? aheadCount.value : branchCommitCount.value,
);
/** Started in an empty repository (recorded at creation); what Git does still comes from the checkout. */
const isInitialCommit = computed(() => workspace.value?.quickfix?.initialCommit === true);
const initialCommitPublished = computed(() => isInitialCommit.value && !initialCommitUnpublished.value);
const initialCommitDone = computed(
  () => initialCommitPublished.value && !gitSnapshot.value?.dirty && unpushedCount.value === 0,
);
const publishingInitialCommit = ref(false);
async function publishInitialCommit() {
  if (publishingInitialCommit.value) return;
  publishingInitialCommit.value = true;
  try {
    // An ordinary push of a branch with no upstream: it creates the branch on the remote, and fails if it appeared.
    await notifications.runWithToast("Could not publish the first commit", async () => {
      const pushed = await gitUiStore.resolveLongGitAction(
        appStore,
        await api.gitPush({ workspaceId: props.workspaceId, rootPath: "" }),
      );
      if (pushed?.result?.ok === false) throw new Error(String(pushed.result.summary || "Push failed."));
    });
  } finally {
    publishingInitialCommit.value = false;
  }
}
const hasDirtyOrCommits = computed(() => !!(gitSnapshot.value?.dirty || branchCommitCount.value > 0));
const hasCommits = computed(() => branchCommitCount.value > 0);
const recentCommits = computed(() => {
  const log = gitSnapshot.value?.log || [];
  return log;
});
const aheadCommits = computed(() => {
  const log = gitSnapshot.value?.log || [];
  return log.slice(0, branchCommitCount.value);
});

type LinkedIssue = {
  ref: { connectionId: string; issueId: string; issueKey: string };
  summary?: string;
  status?: string;
};
const linkedIssues = computed<LinkedIssue[]>(() =>
  ((workspace.value as { workItems?: LinkedIssue[] } | undefined)?.workItems || []).filter((item) => item?.ref),
);
const issueFilePath = jiraIssueFilePath;

function openIssueInJira(ref: LinkedIssue["ref"]) {
  const profileId = String(workspace.value?.profileId || "default");
  const inbox = (appStore.payload?.appState?.workspaces || []).find(
    (item) => item.kind === "jira" && (item.profileId || "default") === profileId,
  );
  if (!inbox) {
    notifications.showError("Could not open the Jira issue", "This profile has no Jira inbox workspace.");
    return;
  }
  appStore.requestJiraIssueOpen(inbox.id, ref);
  void notifications.runWithToast("Could not open the Jira inbox", () => appStore.activateWorkspace(inbox.id));
}

const jiraRoutes = useJiraIssueLinkRoutes(
  {
    listJiraConnections: () =>
      typeof api?.listJiraConnections === "function" ? api.listJiraConnections() : Promise.resolve([]),
  },
  computed(() => String(workspace.value?.profileId || "default")),
);
function jiraIssueWebUrl(ref: LinkedIssue["ref"]): string | null {
  const route = jiraRoutes.routes.value.find((item) => item.connectionId === ref.connectionId);
  return route ? jiraIssueUrl(route, ref.issueKey) : null;
}

// GitHub issues linked to this workspace. They can live in any repository the connection reaches, so nothing here
// compares the issue's repository with the one of the workspace.
const githubWorkItems = computed<GitHubWorkItem[]>(() =>
  (workspace.value?.githubWorkItems || []).filter((item) => item?.ref),
);
const gitHubItemKey = (item: GitHubWorkItem) => `${item.ref.origin}|${item.ref.connectionId}|${item.ref.issueId}`;
// What one read of the issue returned when the pane opened; it overrides the stored title and state for display only.
const gitHubLive = reactive<Record<string, GitHubIssue>>({});
const gitHubBusy = reactive<Record<string, "state" | "status" | "unlink" | undefined>>({});
// The statuses of each linked issue's repository, read with the filter options; absent where GitHub has none.
const gitHubRepositoryStatuses = reactive<Record<string, GitHubIssueStatusOption[]>>({});
const gitHubStatusConfirm = reactive<Record<string, GitHubIssueStatusOption | undefined>>({});
const gitHubRepositoryKey = (item: GitHubWorkItem) => `${item.ref.connectionId}|${item.ref.repository.toLowerCase()}`;
const gitHubConfirm = reactive<Record<string, "completed" | "not_planned" | "reopen" | undefined>>({});
// Closing and reopening are edits on GitHub, so they exist on the desktop and on a paired phone.
const canChangeGitHubState = computed(
  () => canRunRepositoryActions("mobileRepositoryActions", api) && typeof api?.updateGitHubIssue === "function",
);

function gitHubView(item: GitHubWorkItem) {
  const live = gitHubLive[gitHubItemKey(item)];
  const status = live?.state ?? item.status;
  // The stored item has no GitHub status; it shows only once the fresh read has returned one.
  return {
    title: live?.title ?? item.summary,
    status,
    pill: gitHubIssuePill({ state: status === "closed" ? "closed" : "open", status: live?.status }),
  };
}
/**
 * The statuses to offer for a linked issue: only where it may be changed, and only when the repository has statuses. Whether
 * the account may set them is not known here (the pane reads no permissions), so GitHub's refusal comes back as a toast.
 */
function gitHubStatusChoices(item: GitHubWorkItem): GitHubIssueStatusOption[] {
  if (!canChangeGitHubState.value || typeof api?.setGitHubIssueStatus !== "function") return [];
  return (gitHubRepositoryStatuses[gitHubRepositoryKey(item)] ?? []).filter(
    (option) => !isGitHubDuplicateStatus(option),
  );
}
/** The current status as the picker's value: the list then marks it like every selected option in the app. */
function gitHubCurrentStatusId(item: GitHubWorkItem): string {
  if (gitHubBusy[gitHubItemKey(item)] === "status") return "";
  const name = gitHubLive[gitHubItemKey(item)]?.status?.name;
  return gitHubStatusChoices(item).find((option) => option.name === name)?.id ?? "";
}
function gitHubConfirmLabel(item: GitHubWorkItem, action: "completed" | "not_planned" | "reopen") {
  const name = `${item.ref.repository}#${item.ref.number}`;
  if (action === "reopen") return `Reopen ${name}?`;
  return `Close ${name} as ${action === "completed" ? "completed" : "not planned"}?`;
}

async function readGitHubIssue(item: GitHubWorkItem): Promise<GitHubIssue> {
  if (typeof api?.searchGitHubIssues !== "function") throw new Error("Reading GitHub issues is unavailable here.");
  const result = await api.searchGitHubIssues({
    connectionId: item.ref.connectionId,
    query: `${item.ref.repository}#${item.ref.number}`,
    expectedIssueId: item.ref.issueId,
  });
  const issue = result?.issues?.[0] as GitHubIssue | undefined;
  if (!issue || !result.exact || issue.id !== item.ref.issueId) throw new Error("This issue is no longer available.");
  return issue;
}

onMounted(() => {
  void jiraRoutes.refresh().catch(() => undefined);
});

// Each linked issue is read once, also one linked after the pane opened (Start development links it while the new
// workspace is already on screen). Background reads: a failure keeps the stored title and state.
const gitHubItemsRead = new Set<string>();
watch(
  () => githubWorkItems.value.map(gitHubItemKey).join("\n"),
  () => {
    for (const item of githubWorkItems.value) {
      if (gitHubItemsRead.has(gitHubItemKey(item))) continue;
      gitHubItemsRead.add(gitHubItemKey(item));
      void readGitHubIssue(item)
        .then((issue) => {
          gitHubLive[gitHubItemKey(item)] = issue;
        })
        .catch(() => undefined);
      const repositoryKey = gitHubRepositoryKey(item);
      if (typeof api?.setGitHubIssueStatus === "function" && typeof api.githubIssueFilterOptions === "function") {
        if (gitHubRepositoryStatuses[repositoryKey]) continue;
        gitHubRepositoryStatuses[repositoryKey] = [];
        // Optional: without the statuses the pane keeps Close and Reopen.
        void api
          .githubIssueFilterOptions({ connectionId: item.ref.connectionId, repository: item.ref.repository })
          .then((options: GitHubIssueFilterOptions) => {
            gitHubRepositoryStatuses[repositoryKey] = options.statuses ?? [];
          })
          .catch(() => undefined);
      }
    }
  },
  { immediate: true },
);

async function openGitHubIssueInInbox(item: GitHubWorkItem) {
  const profileId = String(workspace.value?.profileId || "default");
  const inbox = (appStore.payload?.appState?.workspaces || []).find(
    (candidate) => candidate.kind === "github" && (candidate.profileId || "default") === profileId,
  );
  if (!inbox) {
    notifications.showError("Could not open the GitHub issue", "This profile has no GitHub inbox workspace.");
    return;
  }
  await notifications.runWithToast("Could not open the GitHub inbox", async () => {
    const issue = gitHubLive[gitHubItemKey(item)] ?? (await readGitHubIssue(item));
    await useGitHubIssuesNavigation().open({ workspaceId: inbox.id, issue }, appStore.activateWorkspace);
  });
}

async function changeGitHubIssueState(item: GitHubWorkItem, action: "completed" | "not_planned" | "reopen") {
  const key = gitHubItemKey(item);
  delete gitHubConfirm[key];
  if (gitHubBusy[key] || typeof api?.updateGitHubIssue !== "function") return;
  gitHubBusy[key] = "state";
  try {
    const done = await notifications.runWithToast(
      action === "reopen" ? "Could not reopen the GitHub issue" : "Could not close the GitHub issue",
      async () => {
        // The write carries the version it was shown against, so it starts from a fresh read.
        const issue = await readGitHubIssue(item);
        const result = await api
          .updateGitHubIssue({
            connectionId: issue.connectionId,
            repository: issue.repository,
            number: issue.number,
            issueId: issue.id,
            ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
            expectedUpdatedAt: issue.updatedAt,
            ...(action === "reopen" ? { action: "reopen" } : { action: "close", reason: action }),
          })
          .catch(lostAnswerAs("The change may have reached GitHub. Refresh and check it before trying again."));
        if (result.state === "uncertain" || result.state === "posted") {
          throw new Error("GitHub did not confirm the change. Refresh the issue and check its state.");
        }
        gitHubLive[key] = { ...issue, ...result.issue };
      },
    );
    if (done && gitHubLive[key]) {
      // Linking an issue again stores its current title and state; the link is the existing write path.
      await notifications.runWithToast("The issue changed, but its stored link could not be refreshed", async () => {
        await api.linkGitHubIssue?.({
          workspaceId: props.workspaceId,
          ref: {
            connectionId: item.ref.connectionId,
            issueId: item.ref.issueId,
            repository: item.ref.repository,
            number: item.ref.number,
          },
        });
      });
    }
  } finally {
    gitHubBusy[key] = undefined;
  }
}

async function chooseGitHubIssueStatus(item: GitHubWorkItem, statusId: string | number) {
  const option = gitHubStatusChoices(item).find(({ id }) => id === statusId);
  if (!option || option.name === gitHubLive[gitHubItemKey(item)]?.status?.name) return;
  if (option.closes) {
    gitHubStatusConfirm[gitHubItemKey(item)] = option;
    return;
  }
  await changeGitHubIssueStatus(item, option);
}

async function changeGitHubIssueStatus(item: GitHubWorkItem, option: GitHubIssueStatusOption) {
  const key = gitHubItemKey(item);
  delete gitHubStatusConfirm[key];
  if (gitHubBusy[key] || typeof api?.setGitHubIssueStatus !== "function") return;
  gitHubBusy[key] = "status";
  try {
    await notifications.runWithToast("Could not change the status of the GitHub issue", async () => {
      // The write carries the version it was shown against, so it starts from a fresh read.
      const issue = await readGitHubIssue(item);
      const result = await api
        .setGitHubIssueStatus({
          connectionId: issue.connectionId,
          repository: issue.repository,
          number: issue.number,
          issueId: issue.id,
          ...(issue.nodeId && { expectedNodeId: issue.nodeId }),
          expectedUpdatedAt: issue.updatedAt,
          statusId: option.id,
        })
        .catch(lostAnswerAs("The change may have reached GitHub. Refresh and check it before trying again."));
      if (result.state === "confirmed" || result.state === "conflict") {
        gitHubLive[key] = { ...issue, ...result.issue };
      }
      // The stored link follows the new state in the backend, so nothing is linked again here.
      if (result.state === "rejected") throw new Error(result.message);
      if (result.state === "conflict") throw new Error("The issue changed on GitHub. Its current status is shown.");
      if (result.state !== "confirmed") {
        throw new Error("GitHub did not confirm the change. Refresh the issue and check its status.");
      }
    });
  } finally {
    gitHubBusy[key] = undefined;
  }
}

async function unlinkGitHubIssue(item: GitHubWorkItem) {
  const key = gitHubItemKey(item);
  if (gitHubBusy[key] || typeof api?.unlinkGitHubIssue !== "function") return;
  gitHubBusy[key] = "unlink";
  try {
    await notifications.runWithToast("Could not unlink the GitHub issue", () =>
      api.unlinkGitHubIssue({
        workspaceId: props.workspaceId,
        ref: {
          connectionId: item.ref.connectionId,
          issueId: item.ref.issueId,
          repository: item.ref.repository,
          number: item.ref.number,
        },
        origin: item.ref.origin,
      }),
    );
  } finally {
    gitHubBusy[key] = undefined;
  }
}

function previewGitHubIssuePrompt() {
  if (!isGitHub.value || !workspace.value?.quickfix?.hasGitHubIssueContext) return;
  appStore.openDialog("TextAreaDialog", {
    eyebrow: "GitHub issue",
    title: "Use the issue context with an agent",
    label: "Agent prompt",
    value: gitHubIssueDevelopmentPrompt(),
    submitLabel: "Copy prompt",
    onCancel: () => appStore.closeDialog(),
    onSubmit: async (content: string) => {
      if (
        await notifications.runWithToast("Could not copy the agent prompt", () =>
          navigator.clipboard.writeText(content),
        )
      ) {
        appStore.closeDialog();
      }
    },
  });
}

// Re-entry guards: a double click on a file link must not open the file twice.
let openingIssueContext = false;
let openingIssueFile = false;

async function openGitHubIssueContext() {
  if (openingIssueContext) return;
  openingIssueContext = true;
  try {
    await openGitHubIssueContextOnce();
  } finally {
    openingIssueContext = false;
  }
}

async function openGitHubIssueContextOnce() {
  const cwd = workspace.value?.cwd;
  const result = cwd ? await openPathInFilesTab(props.workspaceId, `${cwd}/${gitHubIssueContextPath}`) : "no-workspace";
  if (result !== "opened") {
    notifications.showError("Could not open the GitHub issue context", gitHubIssueContextPath);
  }
}

async function openIssueFile(issueKey: string) {
  if (openingIssueFile) return;
  openingIssueFile = true;
  try {
    await openIssueFileOnce(issueKey);
  } finally {
    openingIssueFile = false;
  }
}

async function openIssueFileOnce(issueKey: string) {
  const cwd = workspace.value?.cwd;
  const relative = jiraIssueFilePath(issueKey);
  const result = cwd ? await openPathInFilesTab(props.workspaceId, `${cwd}/${relative}`) : "no-workspace";
  if (result !== "opened")
    notifications.showError(
      "Could not open the issue file",
      `${relative} is written by Start development with an agent; this branch may have been created without it.`,
    );
}

const prFormTarget = ref<string>("");
const prFormTitle = ref<string>("");
const prFormDescription = ref<string>("");
const prFormBranches = ref<string[]>([]);
const prFormLoadingBranches = ref(false);
const prFormBranchesError = ref("");
const prFormBusy = ref(false);
const prFormResult = ref<{ ok: boolean; summary: string; url?: string; operationId?: string } | null>(null);
const prFormDraft = ref(false);
let prFormAutoFilled = false;

const prFormCanSubmit = computed(() => prFormTarget.value && prFormTitle.value.trim());

const prFormTargetOptions = computed(() => prFormBranches.value.map((b) => ({ value: b, label: b })));

function generatePrTitleAndDescription() {
  if (prFormAutoFilled) return;
  const commits = aheadCommits.value;
  if (!commits.length) return;

  const issue = linkedIssues.value[0];
  if (issue) {
    // A branch started from a Jira issue is about that issue: its key and summary name the PR.
    prFormTitle.value = `${issue.ref.issueKey}: ${issue.summary || ""}`.replace(/:\s*$/u, "");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prFormDescription.value = commits.map((c: any) => `- ${c.subject}`).join("\n");
  } else if (commits.length === 1) {
    // Single commit: use subject as title
    prFormTitle.value = commits[0].subject || "";
  } else {
    // Multiple commits: use branch name as title, list commits as description
    const branch = gitSnapshot.value?.branch || "";
    // Try to extract meaningful name from branch (e.g., "fix/ABC-12345-some-description" → "ABC-12345 some description")
    const branchSuffix = branch.includes("/") ? branch.split("/").slice(1).join("/") : branch;
    prFormTitle.value = branchSuffix.replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prFormDescription.value = commits.map((c: any) => `- ${c.subject}`).join("\n");
  }
  const linkedGiteaIssue = workspace.value?.giteaIssue;
  if (
    linkedGiteaIssue &&
    workspace.value?.review?.provider === "gitea" &&
    workspace.value.review.connectionId === linkedGiteaIssue.connectionId &&
    workspace.value.review.repository?.fullName?.toLowerCase() === linkedGiteaIssue.repository.toLowerCase()
  ) {
    prFormDescription.value = [prFormDescription.value, `Closes #${linkedGiteaIssue.number}`]
      .filter(Boolean)
      .join("\n\n");
  }
  prFormAutoFilled = true;
}

async function loadPrBranches() {
  prFormLoadingBranches.value = true;
  prFormBranchesError.value = "";
  try {
    const listFn = providerCalls().listBranches;
    const result = await listFn({ workspaceId: props.workspaceId });
    prFormBranches.value = result.branches || [];
    if (!prFormTarget.value) {
      prFormTarget.value =
        prFormBranches.value.find((b) => b === baseBranch.value) ||
        prFormBranches.value.find((b) => b === "develop") ||
        prFormBranches.value.find((b) => b === "main") ||
        prFormBranches.value[0] ||
        "";
    }
    generatePrTitleAndDescription();
  } catch (error) {
    prFormBranches.value = [];
    prFormBranchesError.value = userFacingMessage(error, "Failed to load remote branches.");
  } finally {
    prFormLoadingBranches.value = false;
  }
}

// Auto-load branches when pre-PR view is active
watch(
  isPrePrWorkspace,
  (active) => {
    if (active && !prFormBranches.value.length) {
      loadPrBranches();
    }
  },
  { immediate: true },
);

// Auto-generate title when commits change
watch(aheadCommits, () => {
  if (isPrePrWorkspace.value && !prFormAutoFilled) {
    generatePrTitleAndDescription();
  }
});

async function handleCreatePr() {
  if (!prFormCanSubmit.value || prFormBusy.value) return;
  prFormBusy.value = true;
  prFormResult.value = null;
  try {
    // A branch with no upstream reports 0 commits ahead, yet the provider cannot open a PR from a branch it has never seen.
    const unpublished = gitSnapshot.value?.upstream === "";
    if (aheadCount.value > 0 || unpublished) {
      const pushConfirmed = await appStore.confirmInApp({
        title: unpublished
          ? `Publish the branch before creating ${prNounShort.value}?`
          : `Push commits before creating ${prNounShort.value}?`,
        message: unpublished
          ? `This branch is not on the remote yet. Push it before creating the ${prNounShort.value}?`
          : `You have ${aheadCount.value} unpushed commit${aheadCount.value === 1 ? "" : "s"}. Push to remote before creating the ${prNounShort.value}?`,
        confirmLabel: "Push and create",
      });
      if (!pushConfirmed) {
        prFormResult.value = { ok: false, summary: "Push your commits to remote first, then try again." };
        return;
      }
      // No pull request exists yet, so there is no PR source ref to verify
      // against: this is an ordinary push of the branch (publishing it).
      // gitPush only starts the push and answers with an operation id; the PR needs the branch on the remote.
      const pushed = await gitUiStore.resolveLongGitAction(
        appStore,
        await api.gitPush({ workspaceId: props.workspaceId, rootPath: "" }),
      );
      if (pushed?.result?.ok === false) {
        throw new Error(String(pushed.result.summary || "Push failed."));
      }
    }

    const createFn = providerCalls().create;
    const { result } = await createFn({
      workspaceId: props.workspaceId,
      targetBranch: prFormTarget.value,
      title: prFormTitle.value.trim(),
      description: prFormDescription.value.trim(),
      isDraft: prFormDraft.value,
    });
    if (isGitHub.value && result.ok === false) {
      prFormResult.value = {
        ok: false,
        summary: result.summary,
        url: result.url,
        operationId: result.operationId,
      };
      return;
    }
    const prId = result.pullRequestNumber || result.pullRequestId || result.iid;
    prFormResult.value = {
      ok: true,
      summary: `${prNounShort.value} ${providerInfo.value?.prIdPrefix ?? "#"}${prId} created.`,
      url: result.url,
    };
    offerJiraUpdate({ url: result.url, number: prId, title: prFormTitle.value.trim() });
  } catch (err) {
    prFormResult.value = { ok: false, summary: userFacingMessage(err, `Failed to create ${prNoun.value}.`) };
  } finally {
    prFormBusy.value = false;
  }
}

/** Jira writes are confirmed, desktop-only actions; the dialog outlives this view, which unmounts once the PR exists. */
function offerJiraUpdate(pullRequest: { url?: string; number?: number | string; title: string }) {
  const issue = linkedIssues.value[0];
  if (!issue || !pullRequest.url || typeof api?.previewJiraWrite !== "function") return;
  try {
    appStore.openDialog("JiraUpdateDialog", {
      issue,
      pullRequest: { url: pullRequest.url, number: pullRequest.number, title: pullRequest.title },
      onClose: () => appStore.closeDialog(),
    });
  } catch (cause) {
    notifications.showError("Could not offer the Jira update", userFacingMessage(cause, "unknown error"));
  }
}

function openExternal(url: string) {
  if (api?.openExternal) api.openExternal(url);
  else window.open(url, "_blank");
}

const busyAction = ref<string>("");

async function handleRefresh() {
  busyAction.value = "refresh";
  try {
    await notifications.runWithToast("Refresh failed", async () => {
      const calls = providerCalls();
      await calls.refresh();
      if (prKey.value) await calls.markSeen(prKey.value);
    });
  } finally {
    busyAction.value = "";
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onShowCommitInfo(entry: any) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ws = workspace.value as any;
  const rootPath = ws?.cwd || (ws?.gitRoots?.[0] ?? "");
  appStore.openDialog("GitCommitInfoDialog", {
    workspaceId: props.workspaceId,
    rootPath,
    hash: entry?.shortHash || entry?.hash || "",
    seed: {
      shortHash: entry?.shortHash || "",
      hash: entry?.hash || entry?.shortHash || "",
      subject: entry?.subject || "",
      author: entry?.author || "",
      relativeDate: entry?.relativeDate || "",
      refs: entry?.refs || "",
    },
    onClose: () => appStore.closeDialog(),
  });
}
</script>

<style scoped>
.nb-publish {
  display: grid;
  gap: 8px;
  justify-items: start;
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.nb-publish h3,
.nb-publish p {
  margin: 0;
}

/* The same size as the steps' descriptions above, not the pane's larger base size. */
.nb-publish__text {
  max-width: 60ch;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.45;
}

.nb-repository {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  margin: 4px 0 0;
  color: var(--muted);
}

.nb-repository strong {
  color: var(--text);
  font-size: 15px;
  overflow-wrap: anywhere;
}

.nb-issue {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  margin-top: 12px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: rgba(var(--tint), 0.03);
  font-size: 13px;
}

.nb-issue .eyebrow {
  margin: 0 0 2px;
}

.nb-issue__status {
  margin-left: 8px;
  padding: 1px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted);
  font-size: 12px;
}

.nb-issue__state {
  margin-left: 8px;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
}

.nb-issue__state[data-github-state="open"] {
  background: color-mix(in srgb, #2da44e 18%, transparent);
  color: #2da44e;
}

.nb-issue__state[data-github-status-category]:not([data-github-status-category="started"]) {
  background: color-mix(in srgb, var(--muted) 14%, transparent);
  color: var(--muted);
}

.nb-issue__state[data-github-state="closed"] {
  background: color-mix(in srgb, #8250df 18%, transparent);
  color: #8250df;
}

.nb-issue__confirm {
  align-self: center;
}

.nb-issue__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Buttons keep their label on one line; the row wraps instead. */
.nb-issue__actions > .button {
  white-space: nowrap;
}

.nb-issue__status-select {
  width: auto;
  min-width: 0;
  max-width: 22ch;
}

/* As tall as the small buttons beside it (.button + .button--small). */
.nb-issue__status-select :deep(.custom-select__button) {
  gap: 6px;
  padding: 3px 8px;
  border-radius: 4px;
  font-size: 11px;
  line-height: normal;
}

.nb-step {
  display: flex;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: rgba(var(--tint), 0.03);
  font-size: 13px;
}

.nb-step strong {
  display: block;
}

.nb-step p {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.nb-step--done {
  opacity: 0.5;
}

.nb-step--active {
  border-color: var(--accent, #ffa424);
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}

.nb-step__check {
  font-size: 16px;
  flex-shrink: 0;
  line-height: 1.2;
}

/* Bound the commit list so a long history scrolls inside a panel instead of
   pushing the PR form far down the page. */
.review-commits-panel {
  margin-top: 6px;
  max-height: 320px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
}
</style>
