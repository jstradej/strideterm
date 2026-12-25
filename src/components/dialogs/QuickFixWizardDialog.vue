<template>
  <div class="dialog qf-dialog" :aria-busy="isBatch && busy ? 'true' : undefined">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">{{ providerLabel }}</p>
        <h2>
          {{
            isBatch
              ? `Start development on ${githubBatchIssues.length} issues`
              : source
                ? "Start development"
                : "New Branch"
          }}
        </h2>
        <p v-if="isBatch" class="qf-source">
          <strong>{{ gitHubIssue?.ref.repository }}</strong>
          <span>{{ githubBatchIssues.map(({ ref }) => `#${ref.number}`).join(", ") }}</span>
        </p>
        <template v-else-if="gitHubIssue">
          <p class="qf-source">
            <strong>{{ gitHubIssue.summary }}</strong>
            <span
              >Issue {{ gitHubIssue.ref.repository }}#{{ gitHubIssue.ref.number }} · {{ gitHubIssue.ref.origin }}</span
            >
          </p>
        </template>
        <template v-else-if="gitLabIssue">
          <p class="qf-source">
            <strong>{{ gitLabIssue.title }}</strong>
            <span>GitLab issue {{ gitLabIssue.project }}#{{ gitLabIssue.iid }} · {{ gitLabIssue.webUrl }}</span>
          </p>
        </template>
        <p v-else-if="giteaIssue" class="qf-source">
          <strong>{{ giteaIssue.title }}</strong>
          <span>Issue {{ giteaIssue.repository }}#{{ giteaIssue.number }} · {{ source?.origin }}</span>
        </p>
        <template v-else-if="gitHubPullRequest">
          <p>Pull request · {{ gitHubPullRequest.repository }}#{{ gitHubPullRequest.number }} · {{ source?.origin }}</p>
          <p>{{ gitHubPullRequest.title }}</p>
          <p>
            {{ gitHubPullRequest.sourceRepository || gitHubPullRequest.repository }}:{{
              gitHubPullRequest.sourceBranch
            }}
            → {{ gitHubPullRequest.targetBranch }}
          </p>
        </template>
        <template v-else-if="gitHubProjectDraft">
          <p>Draft issue in a GitHub project · {{ gitHubProjectDraft.origin }}</p>
          <p>{{ gitHubProjectDraft.title }}</p>
        </template>
      </div>
    </div>
    <!-- Step indicator; a source (issue, pull request, draft) goes straight to one page with a Change button. -->
    <div v-if="!source" style="display: flex; gap: 4px; margin-top: 8px">
      <span
        v-for="(s, i) in visibleSteps"
        :key="s.id"
        :class="['workspace-chip', currentVisibleIndex >= i && 'workspace-chip--active']"
        style="font-size: 12px"
        >{{ s.label }}</span
      >
    </div>

    <div class="qf-body" :inert="isBatch && busy">
      <div v-if="linkedWorkspaces.length" class="form" style="margin-bottom: 12px">
        <p class="eyebrow">
          {{
            source?.label === "issue"
              ? "Workspaces linked to this issue"
              : gitHubProjectDraft
                ? "Workspaces started from this draft"
                : "Workspaces started from this pull request"
          }}
        </p>
        <div class="nb-list">
          <button
            v-for="workspace in linkedWorkspaces"
            :key="workspace.id"
            type="button"
            class="nb-item"
            :title="`Switch to the workspace ${workspace.name}`"
            :disabled="busy"
            @click="resumeLinkedWorkspace(workspace.id)"
          >
            <span class="nb-item__name">Open {{ workspace.name }}</span>
          </button>
        </div>
      </div>

      <!-- Step: Connection -->
      <div v-if="currentStep === 'connection'">
        <p class="eyebrow">Select connection</p>
        <div class="nb-list">
          <button
            v-for="conn in connections"
            :key="conn.id"
            :class="['nb-item', selected.connectionId === conn.id && 'nb-item--active']"
            :title="connectionCopy.title(conn)"
            @click="selectConnection(conn)"
          >
            <span class="nb-item__name">{{ conn.label || conn.orgUrl || conn.hostUrl }}</span>
            <small class="nb-item__hint">{{ connectionCopy.hint(conn) }}</small>
          </button>
        </div>
      </div>

      <!-- Step: Project (Azure only) -->
      <div v-if="currentStep === 'project'">
        <p class="eyebrow">Select project</p>
        <p v-if="loading" style="color: var(--muted)">Loading projects…</p>
        <div v-else class="nb-list">
          <button
            v-for="proj in projects"
            :key="proj.id"
            :class="['nb-item', selected.projectName === proj.name && 'nb-item--active']"
            :title="`Pick the Azure DevOps project '${proj.name}'. The next step will list its repositories.`"
            @click="selectProject(proj)"
          >
            <span class="nb-item__name">{{ proj.name }}</span>
          </button>
        </div>
      </div>

      <!-- Step: Repository -->
      <div v-if="currentStep === 'repo'">
        <p class="eyebrow">Select {{ repoNoun }}</p>
        <p v-if="loading" style="color: var(--muted)">Loading {{ repoNounPlural }}…</p>
        <div v-else>
          <p v-if="sourceRepositoryHint" class="git-card__hint" role="status">{{ sourceRepositoryHint }}</p>
          <input
            v-if="repoSearchMode === 'server'"
            v-model="repoSearch"
            type="search"
            placeholder="Search projects…"
            aria-label="Search projects"
            style="width: 100%; margin-bottom: 8px"
            title="Search the projects you can push to on the GitLab server by name or path."
            @input="scheduleProjectSearch"
          />
          <input
            v-else-if="repoSearchMode === 'local'"
            v-model="repoSearch"
            placeholder="Filter repositories…"
            style="width: 100%; margin-bottom: 8px"
            title="Filter the list below by repository name. Matching is case-insensitive substring."
          />
          <p
            v-if="repoSearchMode === 'server' && repositoriesPartial"
            class="field-hint"
            data-testid="qf-repos-partial"
          >
            The project list is incomplete. Type in the search box to find the project.
          </p>
          <div class="nb-list">
            <button
              v-for="repo in sortedRepositories"
              :key="repo.id || repo.fullName"
              :class="['nb-item', isRepositorySelected(repo) && 'nb-item--active']"
              :title="`Pick ${repoNoun} ${repo.fullName || repo.name}${repo.defaultBranch ? ' (default branch: ' + repo.defaultBranch + ')' : ''}. The next step will list its branches so you can pick a base.`"
              @click="selectRepository(repo)"
            >
              <span class="nb-item__name">{{ repo.fullName || repo.name }}</span>
              <small v-if="repo.defaultBranch" class="nb-item__hint">default: {{ repo.defaultBranch }}</small>
            </button>
          </div>
        </div>
      </div>

      <!-- Step: Branch -->
      <div v-if="currentStep === 'branch'">
        <div v-if="selectedRepositoryName" class="qf-repository" data-testid="qf-repository">
          <div class="qf-repository__name">
            <span class="eyebrow">{{ repoNounTitle }}</span>
            <strong>{{ selectedRepositoryName }}</strong>
            <small v-if="source">{{ selectedHost }}</small>
          </div>
          <button
            v-if="!requiresSourceRepository"
            type="button"
            class="button button--ghost button--small"
            :disabled="loading || busy"
            :title="`Choose another ${repoNoun} for the workspace and its pull request.`"
            @click="changeRepository"
          >
            Change…
          </button>
        </div>
        <div v-if="source && differentRepository" class="qf-notice" role="note">
          <span class="qf-notice__icon" aria-hidden="true">⚠</span>
          <div>
            <strong class="qf-notice__title">Different {{ repoNoun }} than the {{ sourceNoun }}</strong>
            <p>
              Branch and {{ prNoun }} go to <strong>{{ selected.fullName }}</strong>. The {{ sourceNoun }} stays in
              <strong>{{ source.repository || source.origin }}</strong>{{
                source.label === "issue" ? " and is linked to the workspace" : ""
              }}.
            </p>
          </div>
        </div>
        <label v-if="issueDevelopment && gitHubIssue && differentRepository && !loading" class="qf-confirm">
          <input v-model="confirmDifferentRepository" type="checkbox" :disabled="busy" />
          Use {{ selectedRepositoryName }} for development
        </label>
        <p v-if="loading" style="color: var(--muted)">Loading branches…</p>
        <div v-else-if="emptyRepository" class="qf-empty" data-testid="qf-no-branches">
          <p class="qf-notice" role="note">
            <span class="qf-notice__icon" aria-hidden="true">ℹ</span>
            <span>
              <strong class="qf-notice__title">{{ selectedRepositoryName }} is empty</strong>
              The workspace starts its first commit on the branch below.
            </span>
          </p>
          <label class="form qf-field">
            <span class="qf-label">First branch</span>
            <input
              v-model="initialBranch"
              class="input"
              autocomplete="off"
              spellcheck="false"
              title="The branch that holds the first commit; it usually becomes the repository's default branch."
              @keydown.enter.prevent="canCreate && handleCreate()"
            />
            <small v-if="validationError" style="color: var(--danger); font-size: 12px">{{ validationError }}</small>
          </label>
        </div>
        <!-- Two-column layout so the base-branch combo and new-branch composer
             sit side-by-side instead of each spanning the whole 680 px dialog
             (5.2). The grid collapses to a single column on narrow widths. -->
        <div v-else class="form qf-branch-grid" style="margin-top: 8px">
          <label>
            <span>Base branch</span>
            <div class="nb-combo" @keydown.escape.stop="branchDropdownOpen = false">
              <input
                ref="baseBranchInputRef"
                v-model="baseBranchSearch"
                placeholder="Search branches…"
                autocomplete="off"
                title="Type to filter the list of remote branches. The new branch will be created off whichever branch you pick here (typically your team's main / develop / release line)."
                @focus="branchDropdownOpen = true"
                @input="branchDropdownOpen = true"
              />
              <div
                v-if="selected.baseBranch && !branchDropdownOpen"
                class="nb-combo__selected"
                title="Click to re-open the branch picker and choose a different base."
                @click="
                  branchDropdownOpen = true;
                  $nextTick(() => baseBranchInputRef?.focus());
                "
              >
                {{ selected.baseBranch }}
              </div>
              <div v-if="branchDropdownOpen" class="nb-combo__dropdown">
                <button
                  v-for="b in filteredBranches"
                  :key="b"
                  :class="['nb-combo__option', selected.baseBranch === b && 'nb-combo__option--active']"
                  :title="`Use ${b} as the base branch — the new branch will be cut from its tip.`"
                  @mousedown.prevent="selectBaseBranch(b)"
                >
                  {{ b }}
                </button>
                <div v-if="!filteredBranches.length" class="nb-combo__empty">No matching branches</div>
              </div>
            </div>
          </label>
          <label>
            <span>{{ isBatch ? `Branch for #${gitHubIssue?.ref.number}` : "New branch name" }}</span>
            <div class="qf-branch-name">
              <input
                v-model="branchPrefix"
                placeholder="fix/"
                class="qf-branch-name__prefix"
                title="Branch prefix (e.g. fix/, feature/, chore/). Saved per user — the next time you open this wizard the same prefix is filled in."
                @change="savePrefixPreference"
              />
              <input
                ref="branchNameRef"
                v-model="branchSuffix"
                placeholder="my-branch-name"
                class="qf-branch-name__suffix"
                title="Use lowercase and separate words with dashes. The full branch name is shown below."
                @keydown.enter.prevent="canCreate && handleCreate()"
              />
            </div>
            <small v-if="validationError" style="color: var(--danger); font-size: 12px">{{ validationError }}</small>
            <small v-else style="color: var(--muted); font-size: 12px">{{
              fullBranchName ? `Branch: ${fullBranchName}` : "Type a branch name suffix"
            }}</small>
          </label>
        </div>
      </div>

      <IssueDevelopmentAgentFields
        v-if="issueDevelopment && currentStep === 'branch' && !loading && hasIssueAgentOptions"
        v-model="developmentChoices"
        :templates="agentTemplates"
        :disabled="busy"
      />

      <label v-if="!isBatch && showSaveIssueContext && currentStep === 'branch' && !loading" class="form">
        <span class="check-label"
          ><input v-model="storeIssueContext" type="checkbox" :disabled="busy" /> Save the issue title and description
          as a local file</span
        >
        <small class="qf-hint">The file is ignored by Git and can be opened from the workspace.</small>
      </label>

      <template
        v-if="
          !issueDevelopment &&
          gitHubIssue &&
          currentStep === 'branch' &&
          storeIssueContext &&
          gitHubIssueAgentOptions.length
        "
      >
        <div class="form qf-field">
          <span class="qf-label">Agent for the new workspace</span>
          <CustomSelect
            :model-value="issueAgent"
            :options="[{ value: '', label: 'Create without an agent' }, ...gitHubIssueAgentOptions]"
            :disabled="busy"
            aria-label="Agent for the new workspace"
            @update:model-value="issueAgent = $event as JiraDevelopmentAgent | ''"
          />
        </div>
        <details v-if="issueAgent" class="disclosure qf-prompt">
          <summary>Prompt sent on startup</summary>
          <pre>{{ gitHubIssueDevelopmentPrompt() }}</pre>
        </details>
      </template>

      <!-- Error -->
      <p v-if="isBatch && currentStep === 'branch' && batchUnavailable" class="qf-hint" role="status">
        {{ batchUnavailable }}
      </p>
      <p v-if="errorMessage" class="qf-error" role="alert">{{ errorMessage }}</p>
    </div>

    <footer class="dialog__footer qf-footer">
      <button
        v-if="canGoBack"
        :disabled="loading || busy"
        type="button"
        class="button button--ghost"
        title="Return to the previous step. Your selections so far are preserved."
        @click="goBack"
      >
        Back
      </button>
      <span style="flex: 1"></span>
      <button
        type="button"
        class="button button--ghost"
        :disabled="Boolean(source && busy)"
        title="Discard your selections and close the wizard."
        @click="requestClose"
      >
        Cancel
      </button>
      <IssueBatchConfirm
        v-if="isBatch && currentStep === 'branch' && batchIssueInputs.length"
        :items="batchIssueInputs"
        :disabled="busy || Boolean(batchUnavailable)"
        @busy-change="busy = $event"
        @started="completeBatch"
      />
      <button
        v-else-if="!isBatch && currentStep === 'branch'"
        type="button"
        :class="['button', busy && 'button--busy']"
        :disabled="!canCreate || busy"
        :title="
          !canCreate
            ? emptyRepository
              ? 'Type a valid name for the first branch to enable.'
              : 'Pick a base branch and type a valid branch name to enable.'
            : emptyRepository
              ? `Clone the empty repository and open a workspace whose first commit goes on '${branchToCreate}'.`
              : `Clone (or reuse a cached clone of) the repository, create the branch '${fullBranchName}' off the chosen base, and open it as a new strIDEterm workspace.`
        "
        @click="handleCreate"
      >
        {{
          busy && !openingLinkedWorkspace
            ? sendDevelopmentOperation
              ? "Starting…"
              : "Creating…"
            : sendDevelopmentOperation && developmentChoices.agent
              ? "Start development"
              : "Create workspace"
        }}
      </button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import type { GitHubProjectDraftIdentity } from "../../../electron/shared/github-project.js";
import type { GitHubPullRequestLookup } from "../../../electron/shared/github-pr-lookup.js";
import type { GitLabIssue } from "../../../electron/shared/gitlab-issues.js";
import { ref, computed, inject, onMounted, onBeforeUnmount, nextTick, useAttrs } from "vue";
import { parseAgentCommand } from "../../../electron/shared/agent-ssh.js";
import { isValidModelId } from "../../../electron/shared/agent-provider-catalog.js";
import { gitHubIssueDevelopmentPrompt } from "../../../electron/shared/github-issue.js";
import type { JiraDevelopmentAgent } from "../../../electron/shared/jira-development.js";
import type { StartIssueDevelopmentInput } from "../../../electron/shared/issue-development.js";
import { apiKey } from "../../types/keys.js";
import { gitHubWorkItemOrigin, type GitHubWorkItem } from "../../../electron/shared/github-work-item.js";
import type { Transport } from "../../transport.js";
import {
  REVIEW_PROVIDERS,
  assertNever,
  providerFromWorkspaceKind,
  type ReviewProviderId,
  type ReviewProviderInfo,
} from "../../../electron/shared/review-providers.js";
import CustomSelect from "../common/CustomSelect.vue";
import IssueBatchConfirm from "../common/IssueBatchConfirm.vue";
import IssueDevelopmentAgentFields from "../common/IssueDevelopmentAgentFields.vue";
import { userFacingMessage } from "../../lib/error-message.js";
import {
  issueDevelopmentAgentInput,
  issueDevelopmentAgentOptions,
  issueDevelopmentBranchSuffix,
  loadIssueDevelopmentChoices,
  saveIssueDevelopmentChoices,
  type IssueDevelopmentTemplate,
} from "../../lib/issue-development.js";
import { readableGitHubFailure } from "../../lib/github-failure.js";
import { rlog } from "../../lib/renderer-log.js";
import { useNotificationStore } from "../../stores/notifications.js";

defineOptions({ inheritAttrs: false });

interface Connection {
  id: string;
  label?: string;
  orgUrl?: string;
  hostUrl?: string;
  currentUserLogin?: string;
}

interface ProjectEntry {
  id: string;
  name: string;
}

interface RepositoryEntry {
  id?: string | number;
  name: string;
  fullName?: string;
  owner?: string;
  remoteUrl?: string;
  defaultBranch?: string;
}

interface WizardSource {
  connectionId: string;
  origin: string;
  label: "issue" | "pr" | "draft";
  title: string;
  repository: string;
  number?: number;
}

interface Props {
  connections?: Connection[];
  /** Workspace kind of the provider; required, so an omitted value is an error and never Azure DevOps. */
  provider: "azure" | "github" | "gitlab" | "gitea";
  gitHubIssue?: GitHubWorkItem;
  githubBatchIssues?: GitHubWorkItem[];
  gitLabIssue?: GitLabIssue;
  giteaIssue?: { connectionId: string; repository: string; number: number; title: string; url: string };
  issueDevelopment?: boolean;
  agentTemplates?: IssueDevelopmentTemplate[];
  gitHubPullRequest?: GitHubPullRequestLookup & { connectionId: string };
  gitHubProjectDraft?: GitHubProjectDraftIdentity & { viewId?: string; title: string };
  getLinkedWorkspaces?: () => Array<{ id: string; name: string }>;
  openLinkedWorkspace?: (workspaceId: string) => Promise<void>;
}

const props = withDefaults(defineProps<Props>(), {
  connections: () => [],
  githubBatchIssues: () => [],
});

const emit = defineEmits<{
  cancel: [];
}>();
const attrs = useAttrs();

const api = inject<Transport>(apiKey);

const providerId: ReviewProviderId = (() => {
  const id = providerFromWorkspaceKind(props.provider);
  if (!id) throw new Error(`Unknown quick-fix provider: ${String(props.provider)}`);
  return id;
})();
const providerInfo = REVIEW_PROVIDERS[providerId];
const providerLabel = providerInfo.label;
const hasProjectStep = providerInfo.capabilities.hasProjectLevel;
const repoNoun = providerInfo.repoNoun;
const REPO_NOUN_PLURAL: Record<ReviewProviderInfo["repoNoun"], string> = {
  repository: "repositories",
  project: "projects",
};
const repoNounPlural = REPO_NOUN_PLURAL[repoNoun];
const repoNounTitle = repoNoun.charAt(0).toUpperCase() + repoNoun.slice(1);
const STEPS = computed(() =>
  hasProjectStep ? ["connection", "project", "repo", "branch"] : ["connection", "repo", "branch"],
);

/** How the repository step narrows its list: the server searches (GitLab), a local filter, or not at all. */
const REPO_SEARCH_MODE: Record<ReviewProviderId, "server" | "local" | "none"> = {
  "azure-devops": "none",
  github: "local",
  gitlab: "server",
  gitea: "local",
};
const repoSearchMode = REPO_SEARCH_MODE[providerId];

/** Connection-list copy: Azure DevOps connections are identified by organization URL, the others by host URL. */
const CONNECTION_COPY: Record<
  ReviewProviderId,
  { title: (conn: Connection) => string; hint: (conn: Connection) => string }
> = {
  "azure-devops": {
    title: (conn) =>
      `Use the Azure DevOps connection at ${conn.orgUrl}. The next steps will list projects visible to its PAT.`,
    hint: (conn) => conn.orgUrl ?? "",
  },
  github: {
    title: (conn) => `Use the ${providerLabel} connection at ${conn.hostUrl} (signed in as ${conn.currentUserLogin}).`,
    hint: (conn) => `${conn.currentUserLogin} · ${conn.hostUrl}`,
  },
  gitea: {
    title: (conn) => `Use the Gitea connection at ${conn.hostUrl}.`,
    hint: (conn) => `${conn.currentUserLogin} · ${conn.hostUrl}`,
  },
  gitlab: {
    title: (conn) => `Use the ${providerLabel} connection at ${conn.hostUrl} (signed in as ${conn.currentUserLogin}).`,
    hint: (conn) => `${conn.currentUserLogin} · ${conn.hostUrl}`,
  },
};
const connectionCopy = CONNECTION_COPY[providerId];

function isRepositorySelected(repo: RepositoryEntry): boolean {
  switch (providerId) {
    case "azure-devops":
      return selected.value.repositoryId === repo.id;
    case "github":
    case "gitea":
    case "gitlab":
      return selected.value.fullName === repo.fullName;
    default:
      return assertNever(providerId, "Unhandled quick-fix provider");
  }
}

const PREFIX_STORAGE_KEY = "strideterm:newbranch:prefix";

const currentStep = ref("connection");
const loading = ref(false);
const busy = ref(false);
function requestClose() {
  if (!source.value || !busy.value) emit("cancel");
}
defineExpose({ requestClose });
const errorMessage = ref("");
const linkedWorkspaces = computed(() => props.getLinkedWorkspaces?.() || []);
const openingLinkedWorkspace = ref(false);
async function resumeLinkedWorkspace(workspaceId: string) {
  if (busy.value || !props.openLinkedWorkspace) return;
  busy.value = true;
  openingLinkedWorkspace.value = true;
  errorMessage.value = "";
  try {
    await props.openLinkedWorkspace(workspaceId);
  } catch (error) {
    errorMessage.value = readableGitHubFailure(userFacingMessage(error, "Could not open the linked workspace."));
    // Raised by the app (for example "no longer linked to the source"), not by an IPC handler: log it here.
    rlog("warn", "[quick-fix] could not open the linked workspace", { message: userFacingMessage(error, "") });
  } finally {
    busy.value = false;
    openingLinkedWorkspace.value = false;
  }
}
const repoSearch = ref("");
// The issue's or pull request's own repository is missing from the connection's repository list.
const sourceRepositoryHint = ref("");

const projects = ref<ProjectEntry[]>([]);
const repositories = ref<RepositoryEntry[]>([]);
// GitLab: set when the backend cut the project list short; the search box then finds the rest.
const repositoriesPartial = ref(false);
const branches = ref<string[]>([]);
const branchesLoadFailed = ref(false);
/** The branch of the first commit in an empty repository; the provider's default branch name to begin with. */
const initialBranch = ref("");

const branchPrefix = ref(loadPrefixPreference());
const source = computed<WizardSource | undefined>(() => {
  if (props.giteaIssue) {
    return { ...props.giteaIssue, label: "issue", origin: gitHubWorkItemOrigin(props.giteaIssue.url) || "" };
  }
  if (props.gitHubIssue) {
    return { ...props.gitHubIssue.ref, label: "issue", title: props.gitHubIssue.summary };
  }
  if (props.gitLabIssue) {
    return {
      connectionId: props.gitLabIssue.connectionId,
      origin: gitHubWorkItemOrigin(props.gitLabIssue.webUrl) || "",
      label: "issue",
      title: props.gitLabIssue.title,
      repository: props.gitLabIssue.project,
      number: props.gitLabIssue.iid,
    };
  }
  if (props.gitHubProjectDraft) {
    return { ...props.gitHubProjectDraft, label: "draft", repository: "", number: undefined };
  }
  const pr = props.gitHubPullRequest;
  return pr ? { ...pr, origin: gitHubWorkItemOrigin(pr.webUrl) || "", label: "pr" } : undefined;
});
const branchSuffix = ref(
  source.value?.label === "issue" && source.value.number
    ? issueDevelopmentBranchSuffix(source.value.number, source.value.title)
    : source.value
      ? [
          source.value.number ? `${source.value.label}-${source.value.number}` : source.value.label,
          ...(source.value.title.toLowerCase().match(/[a-z0-9]+/g) || []),
        ]
          .join("-")
          .slice(0, 64)
          .replace(/-+$/, "")
      : "",
);
const isBatch = computed(() => props.githubBatchIssues.length > 1);
const storeIssueContext = ref(false);
const issueAgent = ref<JiraDevelopmentAgent | "">("");
const issuePreferenceKey =
  source.value?.label === "issue"
    ? JSON.stringify([
        providerId,
        source.value.connectionId,
        source.value.origin,
        props.gitLabIssue?.projectId ?? source.value.repository.toLowerCase(),
      ])
    : "";
const developmentChoices = ref(loadIssueDevelopmentChoices(issuePreferenceKey, props.agentTemplates));
const hasIssueAgentOptions = computed(() => issueDevelopmentAgentOptions(props.agentTemplates).length > 0);
const sendDevelopmentOperation = computed(() =>
  Boolean(
    props.issueDevelopment &&
    (api?.isRemote ||
      developmentChoices.value.agent ||
      (providerId === "github" && !api?.githubQuickFixCreate) ||
      (providerId === "gitlab" && !api?.gitlabQuickFixCreate)),
  ),
);
const showSaveIssueContext = computed(() => props.gitHubIssue && !sendDevelopmentOperation.value);
const requiresSourceRepository = computed(() => props.issueDevelopment && (props.gitLabIssue || props.giteaIssue));
const confirmDifferentRepository = ref(false);
const gitHubIssueAgentOptions = computed(() => {
  const available: JiraDevelopmentAgent[] = ["claude", "codex", "copilot", "opencode"];
  const templates = props.agentTemplates || [];
  return available.flatMap((provider) => {
    const template = templates.find(
      (item) =>
        !("launch" in item) && item.sshMcpEnabled !== true && parseAgentCommand(item.command)?.provider === provider,
    );
    return template ? [{ value: provider, label: template.title || provider }] : [];
  });
});
const branchNameRef = ref<HTMLInputElement | null>(null);
const baseBranchInputRef = ref<HTMLInputElement | null>(null);
const baseBranchSearch = ref("");
const branchDropdownOpen = ref(false);

const selected = ref({
  connectionId: "",
  connectionLabel: "",
  // Azure fields
  projectName: "",
  repositoryId: "",
  repositoryName: "",
  // GitLab fields (the numeric project id is the identity, fullName is path_with_namespace)
  projectId: "",
  // GitHub fields
  owner: "",
  repo: "",
  fullName: "",
  // Shared
  remoteUrl: "",
  baseBranch: "",
});

function loadPrefixPreference() {
  try {
    return localStorage.getItem(PREFIX_STORAGE_KEY) || "fix/";
  } catch {
    return "fix/";
  }
}

function savePrefixPreference() {
  try {
    localStorage.setItem(PREFIX_STORAGE_KEY, branchPrefix.value);
  } catch {}
}

// --- Branch name validation ---
const BRANCH_INVALID_CHARS = /[\x00-\x1f\x7f ~^:?*[\]\\{}@]/;
const BRANCH_INVALID_PATTERNS = /\.\.|\/\/|^[./]|[./]$|\.lock$/;

const validationError = computed(() => {
  const name = branchToCreate.value;
  if (!name) return "";
  if (BRANCH_INVALID_CHARS.test(name)) return "Contains invalid characters for a git branch name.";
  if (BRANCH_INVALID_PATTERNS.test(name))
    return "Invalid branch name pattern (no .., //, leading/trailing dots or slashes).";
  if (/\s/.test(name)) return "Branch name cannot contain spaces.";
  return "";
});

const fullBranchName = computed(() => {
  const suffix = branchSuffix.value.trim();
  if (!suffix) return "";
  return `${branchPrefix.value}${suffix}`;
});

const selectedHost = computed(() =>
  gitHubWorkItemOrigin(
    props.connections.find(({ id }) => id === selected.value.connectionId)?.hostUrl || "https://github.com",
  ),
);
/** What the workspace starts from, as the notice names it. */
const sourceNoun = computed(() =>
  source.value?.label === "issue" ? "issue" : source.value?.label === "pr" ? "pull request" : "draft",
);
const prNoun = providerInfo.prNoun;
const differentRepository = computed(() =>
  Boolean(
    source.value &&
    ((source.value.repository && selected.value.fullName.toLowerCase() !== source.value.repository.toLowerCase()) ||
      selectedHost.value !== source.value.origin),
  ),
);
/**
 * A repository whose branch list loaded empty: the workspace starts its first commit instead of a branch off a base.
 * The backend checks the remote again before it creates anything.
 */
const emptyRepository = computed(
  () => currentStep.value === "branch" && !loading.value && !branchesLoadFailed.value && !branches.value.length,
);
const branchToCreate = computed(() => (emptyRepository.value ? initialBranch.value.trim() : fullBranchName.value));
// The first commit's branch is its own base: there is nothing to start from.
const baseForCreate = computed(() => (emptyRepository.value ? branchToCreate.value : selected.value.baseBranch));
const canCreate = computed(
  () =>
    !loading.value &&
    !branchesLoadFailed.value &&
    baseForCreate.value &&
    branchToCreate.value &&
    !validationError.value &&
    (!props.issueDevelopment ||
      ((!props.gitHubIssue || !differentRepository.value || confirmDifferentRepository.value) &&
        (!developmentChoices.value.agent || isValidModelId(developmentChoices.value.model.trim())))),
);
const batchIssueInputs = computed<StartIssueDevelopmentInput[]>(() => {
  if (!isBatch.value || emptyRepository.value || !developmentChoices.value.agent) return [];
  const initial = buildIssueDevelopmentInput();
  if (!initial || initial.source.provider !== "github" || initial.target.provider !== "github") return [];
  return props.githubBatchIssues.map((issue, index) => {
    if (index === 0) return initial;
    return {
      ...initial,
      source: { provider: "github", ...issue.ref },
      target: {
        ...initial.target,
        newBranchName: `${branchPrefix.value}${issueDevelopmentBranchSuffix(issue.ref.number, issue.summary)}`,
      },
      idempotencyKey: `${initial.idempotencyKey}-${issue.ref.number}`,
    };
  });
});
const batchUnavailable = computed(() => {
  if (emptyRepository.value) return "An empty repository needs its first commit before you can start a batch.";
  if (!developmentChoices.value.agent && !loading.value) return "Choose an agent to start a batch.";
  if (new Set(batchIssueInputs.value.map(({ target }) => target.newBranchName)).size !== batchIssueInputs.value.length)
    return "Each issue needs a different branch name.";
  return "";
});

// --- Branch filtering ---
const filteredBranches = computed(() => {
  const query = baseBranchSearch.value.toLowerCase().trim();
  const sorted = [...branches.value].sort((a, b) => {
    const mainBranches = ["develop", "main", "master"];
    const aMain = mainBranches.indexOf(a);
    const bMain = mainBranches.indexOf(b);
    if (aMain >= 0 && bMain < 0) return -1;
    if (bMain >= 0 && aMain < 0) return 1;
    if (aMain >= 0 && bMain >= 0) return aMain - bMain;
    return a.localeCompare(b);
  });
  if (!query) return sorted;
  return sorted.filter((b) => b.toLowerCase().includes(query));
});

function selectBaseBranch(name: string) {
  selected.value.baseBranch = name;
  baseBranchSearch.value = "";
  branchDropdownOpen.value = false;
}

const sortedRepositories = computed(() => {
  const sorted = [...repositories.value].sort((a, b) => (a.fullName || a.name).localeCompare(b.fullName || b.name));
  if (repoSearchMode === "local" && repoSearch.value.trim()) {
    const q = repoSearch.value.toLowerCase().trim();
    return sorted.filter((r) => (r.fullName || r.name).toLowerCase().includes(q));
  }
  return sorted;
});

const visibleSteps = computed(() => {
  const steps = [];
  if (props.connections.length > 1) steps.push({ id: "connection", label: "Connection" });
  if (hasProjectStep) steps.push({ id: "project", label: "Project" });
  steps.push({ id: "repo", label: repoNounTitle });
  steps.push({ id: "branch", label: "Branch" });
  return steps;
});

const currentVisibleIndex = computed(() => visibleSteps.value.findIndex((s) => s.id === currentStep.value));
// A source flow leaves the branch page through "Change…", not Back.
const canGoBack = computed(
  () => STEPS.value.indexOf(currentStep.value) > 0 && !(source.value && currentStep.value === "branch"),
);
/** The chosen repository as the branch page names it (Azure DevOps repositories have no owner path). */
const selectedRepositoryName = computed(() => selected.value.fullName || selected.value.repositoryName);
function changeRepository(): void {
  errorMessage.value = "";
  currentStep.value = "repo";
}

function goBack() {
  // From "Change…" back to the branch page, keeping the repository and branch already chosen.
  if (source.value && currentStep.value === "repo" && selectedRepositoryName.value && selected.value.baseBranch) {
    currentStep.value = "branch";
    errorMessage.value = "";
    return;
  }
  const idx = STEPS.value.indexOf(currentStep.value);
  if (idx > 0) {
    currentStep.value = STEPS.value[idx - 1];
    errorMessage.value = "";
  }
}

async function selectConnection(conn: Connection) {
  selected.value.connectionId = conn.id;
  selected.value.connectionLabel = conn.label || conn.orgUrl || conn.hostUrl || "";
  errorMessage.value = "";
  if (hasProjectStep) {
    await loadProjects();
  } else {
    await loadRepositories();
  }
}

// --- Azure: project step ---
async function loadProjects() {
  loading.value = true;
  currentStep.value = "project";
  try {
    const result = (await api?.azureQuickFixListProjects?.({ connectionId: selected.value.connectionId })) as
      { projects?: ProjectEntry[] } | undefined;
    projects.value = result?.projects || [];
    if (projects.value.length === 1) {
      await selectProject(projects.value[0]);
      return;
    }
  } catch (err) {
    errorMessage.value = readableGitHubFailure(userFacingMessage(err, "Failed to load projects."));
  } finally {
    loading.value = false;
  }
}

async function selectProject(proj: ProjectEntry) {
  selected.value.projectName = proj.name;
  errorMessage.value = "";
  await loadRepositories();
}

// --- Repository step ---
async function loadRepositories() {
  loading.value = true;
  currentStep.value = "repo";
  try {
    let result: { repositories?: RepositoryEntry[]; partial?: boolean } | undefined;
    switch (providerId) {
      case "azure-devops":
        result = (await api?.azureQuickFixListRepositories?.({
          connectionId: selected.value.connectionId,
          projectName: selected.value.projectName,
        })) as { repositories?: RepositoryEntry[] } | undefined;
        break;
      case "gitea":
        result = (await api?.giteaRequest?.({
          operation: "repositories",
          connectionId: selected.value.connectionId,
        })) as typeof result;
        break;
      case "gitlab": {
        const search =
          repoSearch.value.trim() ||
          (requiresSourceRepository.value ? props.gitLabIssue?.project.split("/").at(-1) : "");
        result = (await api?.gitlabQuickFixListRepos?.({
          connectionId: selected.value.connectionId,
          ...(search ? { search } : {}),
        })) as { repositories?: RepositoryEntry[]; partial?: boolean } | undefined;
        break;
      }
      case "github":
        result = (await api?.githubQuickFixListRepos?.({ connectionId: selected.value.connectionId })) as
          { repositories?: RepositoryEntry[] } | undefined;
        break;
      default:
        return assertNever(providerId, "Unhandled quick-fix provider");
    }
    repositories.value = result?.repositories || [];
    repositoriesPartial.value = repoSearchMode === "server" && result?.partial === true;
    sourceRepositoryHint.value = "";
    let sourceRepo =
      source.value?.repository && selected.value.connectionId === source.value.connectionId
        ? repositories.value.find((repo) =>
            props.issueDevelopment && props.gitLabIssue
              ? String(repo.id) === String(props.gitLabIssue.projectId)
              : repo.fullName?.toLowerCase() === source.value?.repository.toLowerCase(),
          )
        : undefined;
    if (!sourceRepo && props.issueDevelopment && props.gitLabIssue) {
      // The project list may be partial. The issue's numeric project ID can go directly to the branch read.
      const { projectId, project } = props.gitLabIssue;
      sourceRepo = { id: projectId, name: project, fullName: project };
    }
    if (requiresSourceRepository.value) repositories.value = sourceRepo ? [sourceRepo] : [];
    if (
      !sourceRepo &&
      source.value?.repository &&
      selected.value.connectionId === source.value.connectionId &&
      providerId !== "azure-devops"
    ) {
      sourceRepositoryHint.value = `${source.value.repository} is not in this connection's repositories. Check the connection's owner and repository filters.`;
    }
    if (sourceRepo || (!source.value && repositories.value.length === 1 && !repoSearch.value.trim())) {
      await selectRepository(sourceRepo || repositories.value[0]);
      return;
    }
  } catch (err) {
    errorMessage.value = readableGitHubFailure(userFacingMessage(err, "Failed to load repositories."));
  } finally {
    loading.value = false;
  }
}

// GitLab lists can be huge: the server searches, the list is not filtered locally.
let searchTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleProjectSearch() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void searchProjects();
  }, 300);
}

async function searchProjects() {
  errorMessage.value = "";
  const query = repoSearch.value.trim();
  try {
    const result = (await api?.gitlabQuickFixListRepos?.({
      connectionId: selected.value.connectionId,
      ...(query ? { search: query } : {}),
    })) as { repositories?: RepositoryEntry[]; partial?: boolean } | undefined;
    // A newer keystroke owns the list; drop this stale answer.
    if (query !== repoSearch.value.trim()) return;
    repositories.value = result?.repositories || [];
    repositoriesPartial.value = result?.partial === true;
  } catch (err) {
    errorMessage.value = (err as Error)?.message || "Failed to search projects.";
  }
}

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
});

async function selectRepository(repo: RepositoryEntry) {
  confirmDifferentRepository.value = false;
  switch (providerId) {
    case "azure-devops":
      selected.value.repositoryId = repo.id === undefined ? "" : String(repo.id);
      selected.value.repositoryName = repo.name;
      selected.value.remoteUrl = repo.remoteUrl ?? "";
      break;
    case "gitea":
    case "gitlab":
      selected.value.projectId = repo.id === undefined ? "" : String(repo.id);
      selected.value.fullName = repo.fullName || repo.name;
      selected.value.remoteUrl = repo.remoteUrl ?? "";
      break;
    case "github":
      selected.value.owner = repo.owner || repo.fullName?.split("/")[0] || "";
      selected.value.repo = repo.name;
      selected.value.fullName = repo.fullName || `${selected.value.owner}/${repo.name}`;
      selected.value.remoteUrl = repo.remoteUrl ?? "";
      break;
    default:
      return assertNever(providerId, "Unhandled quick-fix provider");
  }
  errorMessage.value = "";
  const preferred = props.gitHubPullRequest && !differentRepository.value ? props.gitHubPullRequest.targetBranch : "";
  await loadBranches(preferred, repo.defaultBranch);
}

// --- Branch step ---
async function loadBranches(preferredBranch = "", defaultBranch = ""): Promise<void> {
  loading.value = true;
  branchesLoadFailed.value = false;
  currentStep.value = "branch";
  try {
    let result: { branches?: string[] } | undefined;
    switch (providerId) {
      case "azure-devops":
        result = (await api?.azureQuickFixListBranches?.({
          connectionId: selected.value.connectionId,
          projectName: selected.value.projectName,
          repositoryId: selected.value.repositoryId,
        })) as { branches?: string[] } | undefined;
        break;
      case "gitea":
        result = (await api?.giteaRequest?.({
          operation: "branches",
          connectionId: selected.value.connectionId,
          repository: selected.value.fullName,
        })) as typeof result;
        break;
      case "gitlab":
        result = (await api?.gitlabQuickFixListBranches?.({
          connectionId: selected.value.connectionId,
          projectId: selected.value.projectId,
        })) as { branches?: string[] } | undefined;
        break;
      case "github":
        result = (await api?.githubQuickFixListBranches?.({
          connectionId: selected.value.connectionId,
          owner: selected.value.owner,
          repo: selected.value.repo,
        })) as { branches?: string[] } | undefined;
        break;
      default:
        return assertNever(providerId, "Unhandled quick-fix provider");
    }
    branches.value = result?.branches || [];
    const preferred =
      (preferredBranch && branches.value.find((b) => b === preferredBranch)) ||
      (defaultBranch && branches.value.find((b) => b === defaultBranch)) ||
      branches.value.find((b) => b === "develop") ||
      branches.value.find((b) => b === "main") ||
      branches.value.find((b) => b === "master") ||
      branches.value[0] ||
      "";
    selected.value.baseBranch = preferred;
    initialBranch.value = branches.value.length ? "" : defaultBranch || "main";
  } catch (err) {
    branchesLoadFailed.value = true;
    errorMessage.value = readableGitHubFailure(userFacingMessage(err, "Failed to load branches."));
  } finally {
    loading.value = false;
    await nextTick();
    if (!props.issueDevelopment || !window.matchMedia?.("(max-width: 768px), (max-height: 500px)").matches)
      branchNameRef.value?.focus();
  }
}

// --- Create ---
let lastDevelopmentRequest: { signature: string; key: string } | undefined;

function buildIssueDevelopmentInput(): StartIssueDevelopmentInput | null {
  if (!props.issueDevelopment || !canCreate.value) return null;
  const { connectionId, owner, repo, fullName, projectId, remoteUrl } = selected.value;
  const branch = {
    connectionId,
    baseBranch: baseForCreate.value,
    newBranchName: branchToCreate.value,
    ...(emptyRepository.value && { initialCommit: true as const }),
  };
  let issueSource: StartIssueDevelopmentInput["source"];
  let target: StartIssueDevelopmentInput["target"];
  if (props.gitHubIssue) {
    issueSource = { provider: "github", ...props.gitHubIssue.ref };
    target = { provider: "github", ...branch, owner, repo, ...(remoteUrl && { remoteUrl }) };
  } else if (props.gitLabIssue) {
    const { connectionId: sourceConnectionId, projectId: sourceProjectId, iid, updatedAt } = props.gitLabIssue;
    issueSource = {
      provider: "gitlab",
      connectionId: sourceConnectionId,
      projectId: sourceProjectId,
      iid,
      ...(updatedAt && { expectedUpdatedAt: updatedAt }),
    };
    target = { provider: "gitlab", ...branch, projectId, projectPath: fullName, ...(remoteUrl && { remoteUrl }) };
  } else if (props.giteaIssue) {
    const { connectionId: sourceConnectionId, repository, number } = props.giteaIssue;
    issueSource = { provider: "gitea", connectionId: sourceConnectionId, repository, number };
    target = { provider: "gitea", ...branch, repository: fullName };
  } else {
    return null;
  }
  const request = {
    source: issueSource,
    target,
    ...issueDevelopmentAgentInput(developmentChoices.value),
    ...(confirmDifferentRepository.value && { confirmDifferentRepository: true }),
  };
  const signature = JSON.stringify(request);
  if (lastDevelopmentRequest?.signature !== signature) lastDevelopmentRequest = { signature, key: crypto.randomUUID() };
  return { ...request, idempotencyKey: lastDevelopmentRequest.key };
}

async function startIssueDevelopment() {
  const input = buildIssueDevelopmentInput();
  if (!api?.startIssueDevelopment || !input) throw new Error("Starting development is unavailable.");
  const started = await api.startIssueDevelopment(input);
  if (started.outcome && "error" in started.outcome) {
    lastDevelopmentRequest = undefined;
    throw new Error(started.outcome.error.message);
  }
  saveIssueDevelopmentChoices(issuePreferenceKey, developmentChoices.value);
  if (!started.outcome)
    useNotificationStore().pushEphemeralToast({
      title: "Preparing development workspace",
      body: "Follow the result in Notification Center.",
    });
  (attrs.onCreate as (() => void) | undefined)?.();
}

function completeBatch() {
  saveIssueDevelopmentChoices(issuePreferenceKey, developmentChoices.value);
  (attrs.onCreate as (() => void) | undefined)?.();
}

async function handleCreate() {
  if (!canCreate.value || busy.value || isBatch.value) return;
  busy.value = true;
  errorMessage.value = "";
  try {
    if (sendDevelopmentOperation.value) {
      await startIssueDevelopment();
      return;
    }
    let result: unknown;
    switch (providerId) {
      case "azure-devops":
        result = await api?.azureQuickFixCreate?.({
          connectionId: selected.value.connectionId,
          projectName: selected.value.projectName,
          repositoryId: selected.value.repositoryId,
          repositoryName: selected.value.repositoryName,
          remoteUrl: selected.value.remoteUrl,
          baseBranch: baseForCreate.value,
          newBranchName: branchToCreate.value,
          ...(emptyRepository.value && { initialCommit: true as const }),
        });
        break;
      case "gitea": {
        const created = (await api?.giteaRequest?.({
          operation: "quickfix",
          connectionId: selected.value.connectionId,
          repository: selected.value.fullName,
          baseBranch: baseForCreate.value,
          newBranchName: branchToCreate.value,
          initialCommit: emptyRepository.value,
          issueNumber:
            props.giteaIssue?.connectionId === selected.value.connectionId &&
            props.giteaIssue.repository.toLowerCase() === selected.value.fullName.toLowerCase()
              ? props.giteaIssue.number
              : undefined,
        })) as { payload?: unknown; workspaceId?: string } | undefined;
        if (!created?.payload && !created?.workspaceId) throw new Error("Gitea did not return a branch workspace.");
        result = created.payload ?? (await api?.getState?.());
        break;
      }
      case "gitlab":
        result = await api?.gitlabQuickFixCreate?.({
          connectionId: selected.value.connectionId,
          projectId: selected.value.projectId,
          projectPath: selected.value.fullName,
          remoteUrl: selected.value.remoteUrl,
          baseBranch: baseForCreate.value,
          newBranchName: branchToCreate.value,
          ...(emptyRepository.value && { initialCommit: true as const }),
          ...(props.gitLabIssue && {
            gitLabIssueRef: {
              connectionId: props.gitLabIssue.connectionId,
              projectId: props.gitLabIssue.projectId,
              iid: props.gitLabIssue.iid,
              expectedUpdatedAt: props.gitLabIssue.updatedAt,
            },
          }),
        });
        break;
      case "github":
        // The dialog's props come from reactive store state, and Electron's IPC can not clone a Vue proxy
        // ("An object could not be cloned"), so the request is sent as plain data.
        result = await api?.githubQuickFixCreate?.(
          JSON.parse(
            JSON.stringify({
              connectionId: selected.value.connectionId,
              owner: selected.value.owner,
              repo: selected.value.repo,
              remoteUrl: selected.value.remoteUrl,
              baseBranch: baseForCreate.value,
              newBranchName: branchToCreate.value,
              ...(emptyRepository.value && { initialCommit: true }),
              ...(props.gitHubIssue && {
                githubIssueRef: props.gitHubIssue.ref,
                ...(storeIssueContext.value && {
                  storeGitHubIssueContext: true,
                  ...(gitHubIssueAgentOptions.value.some(({ value }) => value === issueAgent.value) && {
                    githubIssueAgent: issueAgent.value || undefined,
                  }),
                }),
              }),
              ...(props.gitHubPullRequest && {
                githubPullRequestSource: {
                  connectionId: props.gitHubPullRequest.connectionId,
                  reference: props.gitHubPullRequest.webUrl,
                },
              }),
              ...(props.gitHubProjectDraft && {
                githubProjectDraftSource: {
                  connectionId: props.gitHubProjectDraft.connectionId,
                  projectId: props.gitHubProjectDraft.projectId,
                  viewId: props.gitHubProjectDraft.viewId,
                  itemId: props.gitHubProjectDraft.itemId,
                },
              }),
              ...(source.value && {
                // Picking another repository with "Change…" is the confirmation the backend asks for.
                confirmDifferentRepository: differentRepository.value,
              }),
            }),
          ),
        );
        break;
      default:
        return assertNever(providerId, "Unhandled quick-fix provider");
    }
    if (props.issueDevelopment) saveIssueDevelopmentChoices(issuePreferenceKey, developmentChoices.value);
    (attrs.onCreate as ((result: unknown) => void) | undefined)?.(result);
  } catch (err) {
    errorMessage.value = readableGitHubFailure(userFacingMessage(err, "Failed to create workspace."));
    // A failure raised in this window (before or instead of the IPC handler) is logged nowhere else.
    rlog("warn", "[quick-fix] creating the workspace failed", { provider: providerId, message: errorMessage.value });
    busy.value = false;
  }
}

onMounted(() => {
  const preferred = source.value && props.connections.find(({ id }) => id === source.value?.connectionId);
  if (preferred) {
    void selectConnection(preferred);
    return;
  }
  if (props.connections.length === 1) {
    selectConnection(props.connections[0]);
  }
});
</script>

<style scoped>
.qf-dialog {
  position: relative;
  z-index: 10;
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: 90dvh;
}

.qf-body {
  flex: 1 1 auto;
  min-height: 0;
  margin-top: 16px;
  overflow-y: auto;
}

.qf-confirm {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
  font-size: 13px;
}

.qf-source {
  display: grid;
  gap: 2px;
  margin-top: 4px;
  overflow-wrap: anywhere;
}

.qf-source strong {
  font-size: 15px;
}

.qf-source span {
  color: var(--muted);
  font-size: 12px;
}

.qf-repository {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: rgba(var(--tint), 0.03);
}

.qf-repository__name {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.qf-repository__name strong {
  overflow-wrap: anywhere;
  font-size: 14px;
}

.qf-repository__name small {
  color: var(--muted);
  font-size: 12px;
}

.qf-empty {
  display: grid;
  gap: 8px;
  margin-top: 8px;
}

.qf-notice {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  margin-bottom: 12px;
  padding: 8px 12px;
  border-left: 3px solid var(--accent, #ffa424);
  border-radius: 4px;
  background: color-mix(in srgb, var(--accent, #ffa424) 8%, transparent);
  font-size: 13px;
}

.qf-notice__icon {
  color: var(--accent, #ffa424);
  font-size: 14px;
  line-height: 1.4;
}

.qf-notice__title {
  display: block;
  font-size: 13px;
}

.qf-notice p {
  margin: 2px 0 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.qf-notice p strong {
  color: var(--text);
  font-weight: 600;
}

/* Secondary text and field labels at the sizes the branch fields use. */
.qf-hint {
  color: var(--muted);
  font-size: 12px;
}

.qf-field {
  display: grid;
  gap: 4px;
}

.qf-label {
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.qf-prompt {
  margin-top: 8px;
}

.qf-prompt pre {
  max-height: 160px;
  margin: 6px 0 0;
  padding: 8px 10px;
  overflow: auto;
  border-radius: 4px;
  background: rgba(var(--tint), 0.05);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.qf-error {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  color: var(--danger);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.qf-footer {
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}

.nb-list {
  display: grid;
  gap: 4px;
  margin-top: 8px;
}

.nb-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: rgba(var(--tint), 0.03);
  cursor: pointer;
  text-align: left;
  color: inherit;
  font: inherit;
}

.nb-item:hover {
  background: rgba(var(--tint), 0.07);
  border-color: var(--accent, #ffa424);
}

.nb-item--active {
  border-color: var(--accent, #ffa424);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.nb-item__name {
  font-weight: 600;
  font-size: 13px;
}

.nb-item__hint {
  font-size: 11px;
  color: var(--muted);
}

/* Combobox for branch selection.
   The parent <label> already supplies the 4px gap below the <span> caption,
   so this container intentionally has no margin-top — that previously made
   the base-branch input sit ~4px lower than the New branch name input on
   the right side of the two-column form, breaking row alignment. */
.nb-combo {
  position: relative;
}

.nb-combo input {
  width: 100%;
}

.nb-combo__selected {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  padding: 0 10px;
  cursor: pointer;
  font-weight: 600;
  font-size: 13px;
  background: var(--bg, #1a1e2e);
  border: 1px solid var(--accent, #ffa424);
  border-radius: 4px;
}

.nb-combo__dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  z-index: 20;
  margin-top: 2px;
  max-height: 220px;
  overflow-y: auto;
  background: var(--bg-elevated, #1e2233);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
}

.nb-combo__option {
  display: block;
  width: 100%;
  text-align: left;
  padding: 6px 12px;
  font: inherit;
  font-size: 13px;
  color: inherit;
  background: none;
  border: none;
  cursor: pointer;
}

.nb-combo__option:hover {
  background: rgba(var(--tint), 0.07);
}

.nb-combo__option--active {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  font-weight: 600;
}

.nb-combo__empty {
  padding: 12px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}

/* Branch step layout — two columns side-by-side instead of each label
   spanning the whole 680 px dialog (5.2: comboboxes were spreading
   full-width). Collapses to a single column under 540 px. */
.qf-branch-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}

@media (max-width: 540px) {
  .qf-branch-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.qf-branch-name {
  display: flex;
  gap: 6px;
  align-items: stretch;
}

.qf-branch-name__prefix {
  width: 90px;
  flex-shrink: 0;
}

.qf-branch-name__suffix {
  flex: 1;
  min-width: 0;
}
</style>
