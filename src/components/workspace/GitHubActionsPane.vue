<template>
  <section class="github-actions-pane" aria-label="GitHub Actions">
    <div class="github-actions-pane__bar">
      <form class="github-actions-pane__toolbar pipeline-catalogue__toolbar" @submit.prevent="loadWorkflows(1)">
        <CustomSelect
          v-model="connectionId"
          class="github-actions-pane__account"
          aria-label="GitHub connection for Actions"
          placeholder="Choose a connection"
          :options="accountOptions"
          :disabled="controlsLocked"
        />
        <CustomSelect
          v-if="repositoryOptions.length"
          v-model="repository"
          class="github-actions-pane__repository"
          aria-label="Actions repository"
          placeholder="Choose a repository"
          :options="repositoryOptions"
          :disabled="controlsLocked"
        />
        <GitHubRepositoryCombobox
          v-else
          v-model.trim="repository"
          :connection-id="connectionId"
          class="github-actions-pane__repository github-actions-pane__repository-input"
          aria-label="Actions repository"
          placeholder="owner/repository"
          required
          :disabled="controlsLocked"
        />
        <button
          type="submit"
          class="button button--ghost"
          :disabled="!validScope || locked"
          title="Read the workflows of this repository from GitHub"
        >
          Load workflows
        </button>
      </form>

      <div v-if="workflows" class="github-actions-pane__toolbar pipeline-catalogue__toolbar">
        <CustomSelect
          v-model="workflowId"
          class="github-actions-pane__workflow"
          aria-label="Workflow"
          :options="workflowOptions"
          :disabled="controlsLocked"
        />
        <button
          type="button"
          class="button button--ghost"
          :disabled="locked || workflowPage <= 1"
          title="Show the previous page of workflows"
          @click="loadWorkflows(workflowPage - 1)"
        >
          Previous workflows
        </button>
        <button
          v-if="workflows.nextPage"
          type="button"
          class="button button--ghost"
          :disabled="locked"
          title="Show the next page of workflows"
          @click="loadWorkflows(workflows.nextPage)"
        >
          Next workflows
        </button>
        <GitHubActionsDispatch
          v-if="canDispatch && selectedWorkflow?.state === 'active'"
          :key="JSON.stringify([connectionId, repository, selectedWorkflow.id])"
          :connection-id="connectionId"
          :repository="repository"
          :workflow-id="selectedWorkflow.id"
          :workflow-name="selectedWorkflow.name"
          @busy="dispatchBusy = $event"
        />
      </div>

      <form
        v-if="workflows"
        class="github-actions-pane__toolbar pipeline-catalogue__toolbar github-actions-pane__filters"
        @submit.prevent="loadRuns(1)"
      >
        <input
          v-model.trim="branch"
          class="github-actions-pane__filter pipeline-catalogue__filter"
          aria-label="Workflow branch"
          placeholder="Branch"
          :disabled="controlsLocked"
        />
        <input
          v-model.trim="event"
          class="github-actions-pane__filter pipeline-catalogue__filter"
          aria-label="Workflow event"
          placeholder="Event"
          :disabled="controlsLocked"
        />
        <CustomSelect
          v-model="status"
          class="github-actions-pane__status"
          aria-label="Run status"
          :options="statusOptions"
          :disabled="controlsLocked"
        />
        <label class="github-actions-pane__tool pipeline-catalogue__tool"
          >From <input v-model="from" type="date" :max="to || undefined" :disabled="controlsLocked"
        /></label>
        <label class="github-actions-pane__tool pipeline-catalogue__tool"
          >To <input v-model="to" type="date" :min="from || undefined" :disabled="controlsLocked"
        /></label>
        <button
          type="submit"
          class="button"
          :disabled="locked"
          title="List the runs of this workflow that match the filters"
        >
          Find runs
        </button>
      </form>
    </div>

    <div class="github-actions-pane__body">
      <p v-if="busy" class="git-card__hint" role="status">Loading GitHub Actions…</p>
      <GitHubFailureCallout v-if="error" :message="error" />

      <p v-if="repositoryWriteAccess === 'denied' && canSendCommands" class="git-card__hint" role="status">
        Your GitHub account has read-only Actions access to this repository.
      </p>
      <p v-else-if="repositoryWriteAccess === 'unknown' && canSendCommands" class="git-card__hint" role="status">
        GitHub could not verify write access to this repository.
      </p>

      <p v-if="!workflows && !busy && !error" class="git-card__hint">
        Choose a connection and a repository, then load its workflows.
      </p>

      <template v-if="workflows">
        <p v-if="workflows.partial" class="git-card__hint">GitHub returned a partial workflow list.</p>
        <p v-if="!workflows.items.length" class="git-card__hint">No workflows found on this page.</p>

        <template v-if="runs">
          <p v-if="runs.partial" class="git-card__hint">GitHub returned a partial list of runs.</p>
          <p v-if="!runs.items.length" class="git-card__hint">No runs match these filters on this page.</p>
          <ul v-else class="github-actions-pane__runs pipelines-list">
            <li
              v-for="run in runs.items"
              :key="run.id"
              :class="[
                'pipeline-item',
                'github-actions-pane__run',
                { 'pipeline-item--expanded': detail?.run.id === run.id },
              ]"
            >
              <span :class="['github-actions-pane__dot', `github-actions-pane__dot--${stateTone(run.state)}`]" />
              <button
                type="button"
                class="github-actions-pane__run-name"
                :disabled="locked"
                title="Show the jobs and steps of this run"
                @click="loadAttempt(run, run.attempt)"
              >
                {{ run.name }}
              </button>
              <span :class="['workspace-chip', stateChip(run.state)]">{{ gitHubStateLabel(run.state) }}</span>
              <span class="github-actions-pane__run-meta">
                {{ run.branch || run.headSha.slice(0, 7) }} · {{ run.event }} · {{ formatDate(run.createdAt) }}
              </span>
            </li>
          </ul>
          <div class="github-actions-pane__pager">
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="locked || runPage <= 1"
              title="Show the previous page of runs"
              @click="loadRuns(runPage - 1)"
            >
              Previous runs
            </button>
            <button
              v-if="runs.nextPage"
              type="button"
              class="button button--ghost button--small"
              :disabled="locked"
              title="Show the next page of runs"
              @click="loadRuns(runs.nextPage)"
            >
              Next runs
            </button>
          </div>
        </template>

        <article v-if="detail" class="git-card github-actions-pane__detail" aria-label="Workflow run detail">
          <div class="section-head">
            <div class="github-actions-pane__title">
              <span :class="['github-actions-pane__dot', `github-actions-pane__dot--${stateTone(detail.state)}`]" />
              <h3>{{ detail.run.name }}</h3>
              <span :class="['workspace-chip', stateChip(detail.state)]">{{ gitHubStateLabel(detail.state) }}</span>
            </div>
            <div class="github-actions-pane__links">
              <a
                class="button button--ghost button--small"
                :href="detail.run.url"
                target="_blank"
                rel="noopener noreferrer"
                title="Open this run on GitHub in the browser"
                >Open run on GitHub</a
              >
              <a
                v-if="detail.run.commitUrl"
                class="button button--ghost button--small"
                :href="detail.run.commitUrl"
                target="_blank"
                rel="noopener noreferrer"
                title="Open the commit this run built on GitHub in the browser"
              >
                Commit {{ detail.run.headSha.slice(0, 7) }}
              </a>
              <a
                v-for="pr in detail.run.pullRequestUrls"
                :key="pr.number"
                class="button button--ghost button--small"
                :href="pr.url"
                target="_blank"
                rel="noopener noreferrer"
                :title="`Open pull request #${pr.number} on GitHub in the browser`"
              >
                PR #{{ pr.number }}
              </a>
            </div>
          </div>
          <p class="github-actions-pane__meta">
            {{ detail.run.branch || detail.run.headSha }} · {{ detail.run.event }}
            <span v-if="detail.run.actor"> · {{ detail.run.actor }}</span>
          </p>
          <div class="github-actions-pane__actions">
            <div class="github-actions-pane__attempts">
              <button
                type="button"
                class="button button--ghost button--small"
                :disabled="locked || detail.attempt <= 1"
                title="Show the previous attempt of this run"
                @click="loadAttempt(detail.run, detail.attempt - 1)"
              >
                Previous attempt
              </button>
              <span>Attempt {{ detail.attempt }} of {{ detail.run.attempt }}</span>
              <button
                type="button"
                class="button button--ghost button--small"
                :disabled="locked || detail.attempt >= detail.run.attempt"
                title="Show the next attempt of this run"
                @click="loadAttempt(detail.run, detail.attempt + 1)"
              >
                Next attempt
              </button>
            </div>
            <div v-if="canCommand && !rerunPreview && !rerunOutcome" class="github-actions-pane__commands">
              <button
                v-if="detail.state === 'failure'"
                type="button"
                :class="[
                  'button',
                  'button--ghost',
                  'button--small',
                  commandPending === 'rerun-failed-jobs' && 'button--busy',
                ]"
                :disabled="busy || rerunBusy"
                title="Review a rerun of the failed jobs and the jobs that depend on them; nothing runs yet"
                @click="runCommand('rerun-failed-jobs')"
              >
                {{ commandPending === "rerun-failed-jobs" ? "Preparing…" : "Rerun failed jobs" }}
              </button>
              <button
                v-if="!canCancelGitHubActionsRun(detail.state)"
                type="button"
                :class="[
                  'button',
                  'button--ghost',
                  'button--small',
                  commandPending === 'rerun-all-jobs' && 'button--busy',
                ]"
                :disabled="busy || rerunBusy"
                title="Review a rerun of every job in this run; nothing runs yet"
                @click="runCommand('rerun-all-jobs')"
              >
                {{ commandPending === "rerun-all-jobs" ? "Preparing…" : "Rerun all jobs" }}
              </button>
              <button
                v-else
                type="button"
                :class="['button', 'button--ghost', 'button--small', commandPending === 'cancel-run' && 'button--busy']"
                :disabled="busy || rerunBusy"
                title="Review cancelling this run; nothing is cancelled yet"
                @click="runCommand('cancel-run')"
              >
                {{ commandPending === "cancel-run" ? "Preparing…" : "Cancel workflow run" }}
              </button>
            </div>
          </div>
          <section
            v-if="rerunPreview"
            class="github-actions-pane__confirm pipeline-catalogue__confirm"
            aria-label="Confirm GitHub Actions command"
          >
            <p class="github-actions-pane__question">
              {{ commandLabels[rerunPreview.target.action] }} for attempt {{ rerunPreview.target.attempt }}?
            </p>
            <p v-if="rerunPreview.target.job" class="git-card__hint">
              {{ rerunPreview.target.job.name }} (#{{ rerunPreview.target.job.id }}) and its dependent jobs
            </p>
            <p v-else-if="rerunPreview.target.action === 'rerun-failed-jobs'" class="git-card__hint">
              Includes dependent jobs.
            </p>
            <p v-if="rerunPreview.target.action !== 'cancel-run'" class="git-card__hint">
              A rerun can repeat a deployment if the run contains one.
            </p>
            <dl class="github-actions-pane__facts">
              <dt>Account</dt>
              <dd>{{ rerunPreview.target.account }} · {{ rerunPreview.target.host }}</dd>
              <dt>Repository</dt>
              <dd>{{ rerunPreview.target.repository }}</dd>
              <dt>Workflow</dt>
              <dd>{{ rerunPreview.target.workflow }} (#{{ rerunPreview.target.workflowId }})</dd>
              <dt>Source repository</dt>
              <dd>{{ rerunPreview.target.headRepository }}</dd>
              <dt>Original branch or tag</dt>
              <dd>{{ rerunPreview.target.branch }}</dd>
              <dt>Commit</dt>
              <dd>
                <code>{{ rerunPreview.target.headSha }}</code>
              </dd>
              <dt>Original event and actor</dt>
              <dd>{{ rerunPreview.target.event }} · {{ rerunPreview.target.actor }}</dd>
            </dl>
            <div class="dialog__footer dialog__footer--end">
              <button
                type="button"
                class="button button--ghost button--small"
                :disabled="rerunBusy"
                title="Go back without running the command"
                @click="rerunPreview = undefined"
              >
                Back
              </button>
              <button
                type="button"
                :class="['button', 'button--small', rerunBusy && 'button--busy']"
                :disabled="rerunBusy"
                :title="
                  rerunPreview.target.action === 'cancel-run'
                    ? 'Cancel this run on GitHub'
                    : 'Start the rerun on GitHub'
                "
                @click="runCommand(rerunPreview.target.action, rerunPreview.target.job?.id, rerunPreview.confirmation)"
              >
                {{
                  rerunPreview.target.action === "cancel-run"
                    ? rerunBusy
                      ? "Cancelling…"
                      : "Confirm cancellation"
                    : rerunBusy
                      ? "Rerunning…"
                      : "Confirm rerun"
                }}
              </button>
            </div>
          </section>
          <div v-if="rerunOutcome" class="github-actions-pane__outcome">
            <GitHubFailureCallout v-if="rerunOutcomeFailed" :message="rerunOutcome" />
            <p v-else role="status">{{ rerunOutcome }}</p>
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="locked"
              title="Read this run from GitHub again"
              @click="loadAttempt(detail.run, detail.attempt)"
            >
              Refresh run
            </button>
          </div>
          <GitHubFailureCallout v-if="rerunError" :message="rerunError" />
          <p v-if="detail.partial" class="git-card__hint">GitHub returned incomplete job or step details.</p>
          <p v-if="!detail.jobs.length" class="git-card__hint">No jobs are available for this attempt.</p>
          <div v-else class="github-actions-pane__jobs">
            <details v-for="job in detail.jobs" :key="job.id" class="disclosure github-actions-pane__job">
              <summary>
                <span
                  :class="[
                    'github-actions-pane__dot',
                    `github-actions-pane__dot--${stateTone(job.conclusion || job.status)}`,
                  ]"
                />{{ job.name }} · {{ gitHubStateLabel(job.conclusion || job.status) }}
              </summary>
              <ol v-if="job.steps.length" class="plain-list plain-list--numbered">
                <li v-for="step in job.steps" :key="step.number">
                  {{ step.name }} · {{ gitHubStateLabel(step.conclusion || step.status) }}
                </li>
              </ol>
              <p v-else class="git-card__hint">No steps are available for this job.</p>
              <div class="github-actions-pane__job-actions">
                <button
                  v-if="
                    canCommand &&
                    !canCancelGitHubActionsRun(detail.state) &&
                    job.status === 'completed' &&
                    !rerunPreview &&
                    !rerunOutcome
                  "
                  type="button"
                  :class="[
                    'button',
                    'button--ghost',
                    'button--small',
                    commandPending === 'rerun-job' && commandPendingJobId === job.id && 'button--busy',
                  ]"
                  :disabled="busy || rerunBusy"
                  title="Review a rerun of this job and the jobs that depend on it; nothing runs yet"
                  @click="runCommand('rerun-job', job.id)"
                >
                  {{ commandPending === "rerun-job" && commandPendingJobId === job.id ? "Preparing…" : "Rerun job" }}
                </button>
                <button
                  v-if="canReadJobLog"
                  type="button"
                  class="button button--ghost button--small"
                  title="Show the log of this job"
                  @click="loadJobLog(detail, job)"
                >
                  Load job log
                </button>
              </div>
            </details>
          </div>
          <section v-if="selectedLogJob" class="github-actions-pane__log" aria-label="Job log">
            <div class="section-head">
              <h4>{{ selectedLogJob.name }}</h4>
              <button
                type="button"
                class="button button--ghost button--small"
                :title="logLoading ? 'Stop loading the job log' : 'Hide the job log'"
                @click="closeJobLog"
              >
                {{ logLoading ? "Cancel log load" : "Close job log" }}
              </button>
            </div>
            <p v-if="logLoading" class="git-card__hint" role="status">Loading job log…</p>
            <GitHubFailureCallout v-if="logError" :message="logError" />
            <template v-if="jobLog">
              <p v-if="jobLog.capped" class="git-card__hint">
                {{ cappedLogText }}
              </p>
              <p v-else-if="jobLog.truncated" class="git-card__hint">{{ truncatedLogText }}</p>
              <pre v-if="jobLog.text">{{ jobLog.text }}</pre>
              <p v-else class="git-card__hint">GitHub returned an empty job log.</p>
            </template>
          </section>
        </article>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, effectScope, onBeforeUnmount, ref, watch } from "vue";
import "./pipeline-catalogue.css";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import { canRunRepositoryActions, isLocalDesktop } from "../../lib/repository-actions.js";
import { mayHaveBeenCreated } from "../../lib/new-issue.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import GitHubActionsDispatch from "./GitHubActionsDispatch.vue";
import { cappedLogText, gitHubStateLabel, staleConfirmationText, truncatedLogText } from "../../lib/github-wording.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { rlog } from "../../lib/renderer-log.js";
import CustomSelect from "../common/CustomSelect.vue";
import GitHubRepositoryCombobox from "../common/GitHubRepositoryCombobox.vue";
import { githubWorkItemRepository } from "../../../electron/shared/github-work-item.js";
import {
  gitHubActionsCatalogSchema,
  canCancelGitHubActionsRun,
  type GitHubActionsCommand,
  type GitHubActionsCatalogRequest,
  type GitHubActionsCatalogResult,
  type GitHubCatalogRun,
  type GitHubActionsJobLog,
  type GitHubActionsRunCommandPreview,
} from "../../../electron/shared/github-actions-catalog.js";

const props = defineProps<{
  connections: Array<{
    id: string;
    label?: string;
    enabled?: boolean;
    accessDenied?: boolean;
    connectionScopeRevision?: number;
    hostUrl?: string;
    apiBaseUrl?: string;
    currentUserLogin?: string;
    tokenRef?: string;
    ownerFilters?: string[];
    repositoryFilters?: string[];
  }>;
}>();
const appStore = useAppStore();
const notifications = useNotificationStore();
const accountOptions = computed(() =>
  props.connections
    .filter((account) => account.enabled !== false && account.accessDenied !== true)
    .map((account) => ({
      value: account.id,
      label: account.label || account.id,
    })),
);
const connectionId = ref(accountOptions.value[0]?.value || "");
const repository = ref("");
const account = computed(() =>
  props.connections.find(
    (entry) => entry.id === connectionId.value && entry.enabled !== false && entry.accessDenied !== true,
  ),
);
const accountScope = computed(() => {
  const entry = account.value;
  return entry
    ? JSON.stringify([
        appStore.myActiveProfileId || "default",
        entry.id,
        entry.connectionScopeRevision,
        entry.hostUrl,
        entry.apiBaseUrl,
        entry.currentUserLogin,
        entry.tokenRef,
        entry.repositoryFilters,
        entry.ownerFilters,
      ])
    : "";
});
const repositoryOptions = computed(() =>
  (account.value?.repositoryFilters || []).map((name) => ({
    value: name,
    label: name,
  })),
);
const validScope = computed(() => Boolean(accountScope.value) && githubWorkItemRepository.test(repository.value));
const workflowId = ref<string | number>("");
const branch = ref("");
const event = ref("");
const status = ref("");
const from = ref("");
const to = ref("");
const statusOptions = [
  { value: "", label: "All statuses" },
  { value: "failure", label: "Failed" },
  { value: "success", label: "Successful" },
  { value: "completed", label: "Completed" },
  { value: "in_progress", label: "In progress" },
  { value: "queued", label: "Queued" },
  { value: "cancelled", label: "Cancelled" },
  { value: "action_required", label: "Action required" },
  { value: "neutral", label: "Neutral" },
  { value: "skipped", label: "Skipped" },
  { value: "stale", label: "Stale" },
  { value: "timed_out", label: "Timed out" },
  { value: "requested", label: "Requested" },
  { value: "waiting", label: "Waiting" },
  { value: "pending", label: "Pending" },
];
const workflows = ref<Extract<GitHubActionsCatalogResult, { kind: "workflows" }>>();
const runs = ref<Extract<GitHubActionsCatalogResult, { kind: "runs" }>>();
const detail = ref<Extract<GitHubActionsCatalogResult, { kind: "attempt" }>>();
const workflowOptions = computed(() => [
  { value: "", label: "All workflows" },
  ...(workflows.value?.items || []).map((workflow) => ({ value: workflow.id, label: workflow.name })),
]);
const workflowPage = ref(1);
const runPage = ref(1);
const busy = ref(false);
const error = ref("");
const canReadJobLog = computed(() => Boolean(appStore.getApi()?.getGitHubActionsJobLog));
const selectedWorkflow = computed(() => workflows.value?.items.find((item) => item.id === Number(workflowId.value)));
const repositoryWriteAccess = ref<GitHubActionsCatalogResult["repositoryWriteAccess"]>();
const canSendCommands = computed(
  () => canRunRepositoryActions() && Boolean(appStore.getApi()?.runGitHubActionsCommand),
);
const canWriteActions = computed(() => canSendCommands.value && repositoryWriteAccess.value === "confirmed");
// Starting a workflow stays on the desktop; a phone only reruns and cancels.
const canDispatch = computed(() => canWriteActions.value && isLocalDesktop());
const canCommand = computed(
  () => canWriteActions.value && Boolean(detail.value && detail.value.attempt === detail.value.run.attempt),
);
const commandLabels: Record<GitHubActionsCommand, string> = {
  "rerun-failed-jobs": "Rerun failed jobs",
  "rerun-all-jobs": "Rerun all jobs",
  "rerun-job": "Rerun selected job",
  "cancel-run": "Cancel workflow run",
};
const rerunPreview = ref<{ target: GitHubActionsRunCommandPreview; confirmation: string }>();
const rerunBusy = ref(false);
// The command whose request is running, so only the clicked button shows its busy label.
const commandPending = ref<GitHubActionsCommand | "">("");
const commandPendingJobId = ref<number | undefined>();
// A command in flight holds the view: navigating away would drop its outcome and let the user issue it again.
// The Run workflow card reports its own request through `busy`: switching workflow or repository mid-request would
// remount the card and lose the outcome.
const dispatchBusy = ref(false);
const controlsLocked = computed(() => rerunBusy.value || dispatchBusy.value);
const locked = computed(() => busy.value || rerunBusy.value || dispatchBusy.value);
const rerunOutcome = ref("");
// The outcome is a failure or could not be confirmed: shown as a warning, not a neutral status.
const rerunOutcomeFailed = ref(false);
const rerunError = ref("");
const selectedLogJob = ref<{ id: number; name: string }>();
const jobLog = ref<GitHubActionsJobLog>();
const logLoading = ref(false);
const logError = ref("");
let logRead: AbortController | undefined;
onBeforeUnmount(clearRuns);

let generation = 0;

watch(accountOptions, (options) => {
  if (!options.some((option) => option.value === connectionId.value)) connectionId.value = options[0]?.value || "";
});
watch(
  connectionId,
  () => {
    repository.value = repositoryOptions.value[0]?.value || "";
  },
  { immediate: true },
);
watch(repositoryOptions, (options) => {
  if (options.length && !options.some((item) => item.value === repository.value)) {
    repository.value = options[0].value;
  }
});
watch(
  [accountScope, repository],
  () => {
    workflows.value = undefined;
    repositoryWriteAccess.value = undefined;
    workflowId.value = "";
    clearRuns();
  },
  { flush: "sync" },
);
watch([workflowId, branch, event, status, from, to], clearRuns, { flush: "sync" });

function clearRuns() {
  clearRerun();
  closeJobLog();
  generation++;
  busy.value = false;
  error.value = "";
  runs.value = undefined;
  detail.value = undefined;
}

// Tones follow the Azure pipeline icons: succeeded, failed, pending, not applicable.
function stateTone(state: string) {
  if (state === "success") return "succeeded";
  if (["failure", "timed_out", "startup_failure", "action_required"].includes(state)) return "failed";
  if (["queued", "in_progress", "requested", "waiting", "pending"].includes(state)) return "pending";
  return "muted";
}

function stateChip(state: string) {
  const tone = stateTone(state);
  return tone === "succeeded"
    ? "workspace-chip--ok"
    : tone === "failed"
      ? "workspace-chip--dirty"
      : tone === "pending"
        ? "workspace-chip--active"
        : "";
}

function formatDate(value: string) {
  return new Date(value).toLocaleString();
}

async function load(
  input:
    | Omit<Extract<GitHubActionsCatalogRequest, { kind: "workflows" }>, "connectionId" | "repository">
    | Omit<Extract<GitHubActionsCatalogRequest, { kind: "runs" }>, "connectionId" | "repository">
    | Omit<Extract<GitHubActionsCatalogRequest, { kind: "attempt" }>, "connectionId" | "repository">,
) {
  const request = appStore.getApi()?.getGitHubActionsCatalog;
  if (!request || !validScope.value || locked.value) return;
  const parsed = gitHubActionsCatalogSchema.safeParse({
    ...input,
    connectionId: connectionId.value,
    repository: repository.value,
  });
  if (!parsed.success) {
    error.value = "Check the Actions filters and date range.";
    return;
  }
  clearRerun();
  closeJobLog();
  const current = ++generation;
  busy.value = true;
  error.value = "";
  try {
    const result = await request(parsed.data);
    if (generation !== current) return;
    if (
      result.kind !== input.kind ||
      (result.kind === "attempt" &&
        input.kind === "attempt" &&
        (result.run.id !== input.runId || result.run.headSha !== input.headSha || result.attempt !== input.attempt))
    ) {
      throw new Error("The returned Actions details did not match the request.");
    }
    repositoryWriteAccess.value = result.repositoryWriteAccess;
    if (result.kind === "workflows" && input.kind === "workflows") {
      workflowPage.value = input.page ?? 1;
      workflowId.value = "";
      workflows.value = result;
    } else if (result.kind === "runs" && input.kind === "runs") {
      runPage.value = input.page ?? 1;
      detail.value = undefined;
      runs.value = result;
    } else if (result.kind === "attempt") detail.value = result;
  } catch (cause) {
    if (generation === current) error.value = userFacingMessage(cause, "Could not load GitHub Actions.");
  } finally {
    if (generation === current) busy.value = false;
  }
}

function loadWorkflows(page: number) {
  return load({ kind: "workflows", page });
}

function loadRuns(page: number) {
  return load({
    kind: "runs",
    page,
    ...(typeof workflowId.value === "number" && { workflowId: workflowId.value }),
    ...(branch.value && { branch: branch.value }),
    ...(event.value && { event: event.value }),
    ...(status.value && { status: status.value as Extract<GitHubActionsCatalogRequest, { kind: "runs" }>["status"] }),
    ...(from.value && { from: from.value }),
    ...(to.value && { to: to.value }),
  });
}

function loadAttempt(run: GitHubCatalogRun, attempt: number) {
  return load({ kind: "attempt", runId: run.id, headSha: run.headSha, attempt });
}

// `rerunBusy` is left to the command itself: only its own completion may release the controls.
function clearRerun() {
  rerunPreview.value = undefined;
  rerunOutcome.value = "";
  rerunOutcomeFailed.value = false;
  rerunError.value = "";
}

async function runCommand(action: GitHubActionsCommand, jobId?: number, confirmation?: string) {
  const request = appStore.getApi()?.runGitHubActionsCommand;
  const attempt = detail.value;
  if (!request || !attempt || !canCommand.value || busy.value || rerunBusy.value) return;
  const current = generation;
  const targetRepository = repository.value;
  rerunBusy.value = true;
  commandPending.value = action;
  commandPendingJobId.value = jobId;
  rerunError.value = "";
  try {
    const result = await request({
      connectionId: connectionId.value,
      repository: targetRepository,
      runId: attempt.run.id,
      attempt: attempt.attempt,
      headSha: attempt.run.headSha,
      action,
      ...(jobId !== undefined && { jobId }),
      ...(confirmation && { confirmation }),
    });
    if (generation !== current) {
      // The view moved on (account change, unmount). A preview changed nothing, but a write's outcome must still
      // reach the user.
      if (result.kind === "pending" && result.operationId)
        awaitOutcome(result.operationId, action, targetRepository, attempt.run.id, current);
      else if (result.kind !== "preview")
        reportHiddenCommandOutcome(action, targetRepository, attempt.run.id, result.kind);
      return;
    }
    if (result.kind === "preview") {
      const target = result.target;
      if (
        target.action === "dispatch" ||
        target.action !== action ||
        target.repository.toLowerCase() !== targetRepository.toLowerCase() ||
        target.runId !== attempt.run.id ||
        target.attempt !== attempt.attempt ||
        target.headSha !== attempt.run.headSha ||
        target.workflowId !== attempt.run.workflowId ||
        target.job?.id !== jobId
      ) {
        throw new Error("The Actions confirmation did not match the selected command.");
      }
      rerunPreview.value = { ...result, target };
    } else if (result.kind === "pending" && result.operationId) {
      rerunPreview.value = undefined;
      rerunOutcome.value = "Waiting for GitHub. The result appears here.";
      awaitOutcome(result.operationId, action, targetRepository, attempt.run.id, current);
    } else {
      rerunPreview.value = undefined;
      showCommandOutcome(action, targetRepository, attempt.run.id, result.kind);
    }
  } catch (cause) {
    // A confirmed command whose answer was lost may be running: no button to send it again until a refresh.
    const lost = Boolean(confirmation) && mayHaveBeenCreated(cause);
    const message = lost
      ? "The request may have reached GitHub. Refresh the run before trying again."
      : userFacingMessage(cause, "Could not change the GitHub Actions run.");
    if (lost)
      rlog("warn", "[github-actions] command answer lost", { action, repository: targetRepository, err: cause });
    if (generation !== current) {
      notifications.showError(commandFailureTitle(action, targetRepository, attempt.run.id), message);
      return;
    }
    rerunPreview.value = undefined;
    if (lost) {
      rerunOutcome.value = message;
      rerunOutcomeFailed.value = true;
    } else rerunError.value = message;
  } finally {
    rerunBusy.value = false;
    commandPending.value = "";
    commandPendingJobId.value = undefined;
  }
}

type CommandOutcomeKind = keyof ReturnType<typeof commandOutcomes>;

function showCommandOutcome(
  action: GitHubActionsCommand,
  targetRepository: string,
  runId: number,
  kind: CommandOutcomeKind,
) {
  rerunOutcome.value = commandOutcomes(action)[kind];
  rerunOutcomeFailed.value = kind !== "accepted" && kind !== "observed";
  if (rerunOutcomeFailed.value) {
    // Returned as a result, not thrown: log it here so the failure reaches strideterm.log.
    rlog("warn", "[github-actions] command did not succeed", { action, repository: targetRepository, runId, kind });
  }
}

// A phone is answered at once and the desktop reports the outcome in its state. The watcher is detached, so leaving
// the view does not drop a failure.
function awaitOutcome(
  operationId: string,
  action: GitHubActionsCommand,
  targetRepository: string,
  runId: number,
  current: number,
) {
  const scope = effectScope(true);
  scope.run(() =>
    watch(
      () => appStore.payload?.operations?.lastResults.find((entry) => entry.operationId === operationId),
      (finished) => {
        if (!finished) return;
        scope.stop();
        const kind = ("result" in finished ? finished.result.kind : "uncertain") as CommandOutcomeKind;
        if (generation === current) showCommandOutcome(action, targetRepository, runId, kind);
        else reportHiddenCommandOutcome(action, targetRepository, runId, kind);
      },
      { immediate: true },
    ),
  );
}

function commandOutcomes(action: GitHubActionsCommand) {
  return {
    accepted:
      action === "cancel-run"
        ? "GitHub accepted the cancellation. Refresh the run to see its current status."
        : "GitHub accepted the rerun. Refresh the run to see when the next attempt appears.",
    observed:
      action === "cancel-run"
        ? "GitHub shows this attempt as cancelled."
        : "GitHub shows a newer attempt. Refresh the run to open it.",
    rejected: "GitHub rejected the request for this attempt. Open the run on GitHub for details.",
    stale: staleConfirmationText("run"),
    pending: "A request for this attempt is already in progress. Check the run on GitHub.",
    "already-requested": "Another rerun was already requested for this attempt. Check the run on GitHub.",
    uncertain: "The request outcome could not be confirmed. Check the run on GitHub before taking further action.",
  };
}

function commandFailureTitle(action: GitHubActionsCommand, targetRepository: string, runId: number) {
  return `${commandLabels[action]} failed for ${targetRepository} run #${runId}`;
}

function reportHiddenCommandOutcome(
  action: GitHubActionsCommand,
  targetRepository: string,
  runId: number,
  kind: keyof ReturnType<typeof commandOutcomes>,
) {
  const body = commandOutcomes(action)[kind];
  if (kind === "accepted" || kind === "observed") {
    notifications.pushEphemeralToast({ title: `${commandLabels[action]}: ${targetRepository} run #${runId}`, body });
  } else {
    notifications.showError(commandFailureTitle(action, targetRepository, runId), body);
  }
}

function closeJobLog() {
  logRead?.abort();
  logRead = undefined;
  selectedLogJob.value = undefined;
  jobLog.value = undefined;
  logLoading.value = false;
  logError.value = "";
}

async function loadJobLog(attempt: NonNullable<typeof detail.value>, job: { id: number; name: string }) {
  const api = appStore.getApi();
  if (!canReadJobLog.value || !api?.getGitHubActionsJobLog || attempt !== detail.value || busy.value) return;
  closeJobLog();
  selectedLogJob.value = { id: job.id, name: job.name };
  logLoading.value = true;
  const controller = new AbortController();
  logRead = controller;
  const requestId = window.strideterm && api.cancelGitHubCheckDetail ? crypto.randomUUID() : undefined;
  const cancelDesktopRead = () => {
    if (requestId) void api.cancelGitHubCheckDetail?.(requestId).catch(() => {});
  };
  if (requestId) controller.signal.addEventListener("abort", cancelDesktopRead, { once: true });
  const target = { runId: attempt.run.id, attempt: attempt.attempt, headSha: attempt.run.headSha, jobId: job.id };
  try {
    const result = await api.getGitHubActionsJobLog(
      { ...target, connectionId: connectionId.value, repository: repository.value, ...(requestId && { requestId }) },
      window.strideterm ? undefined : controller.signal,
    );
    if (logRead !== controller) return;
    if (
      result.runId !== target.runId ||
      result.attempt !== target.attempt ||
      result.headSha !== target.headSha ||
      result.jobId !== target.jobId
    ) {
      throw new Error("The returned log did not match the selected job.");
    }
    jobLog.value = result;
  } catch (cause) {
    if (logRead === controller) logError.value = userFacingMessage(cause, "Could not load the GitHub job log.");
  } finally {
    controller.signal.removeEventListener("abort", cancelDesktopRead);
    if (logRead === controller) {
      logRead = undefined;
      logLoading.value = false;
    }
  }
}
</script>

<style scoped>
/* Laid out like the inbox list tabs: a filter bar (.azure-inbox__filters) above a 20px-inset body. */
.github-actions-pane {
  display: grid;
  align-content: start;
  font-size: 12px;
}
.github-actions-pane__bar {
  display: grid;
  gap: 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
}
.github-actions-pane__body {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 12px 20px 20px;
}
.github-actions-pane__body > p {
  margin: 0;
}
.github-actions-pane__account {
  --cs-width: 180px;
}
.github-actions-pane__repository {
  --cs-width: 240px;
}
input.github-actions-pane__repository {
  width: 240px;
}
/* The repository combobox takes the toolbar field look (see the input rules above). */
.github-actions-pane__toolbar .github-actions-pane__repository-input {
  --combobox-height: 28px;
  --combobox-padding-y: 0;
  --combobox-padding-x: 8px;
  --combobox-font-size: 12px;
  --combobox-radius: 6px;
  --combobox-bg: var(--panel);
  width: 240px;
  max-width: 100%;
}
.github-actions-pane__workflow {
  --cs-width: 240px;
}
.github-actions-pane__status {
  --cs-width: 150px;
}

/* Run rows reuse the Azure pipeline list (.pipelines-list / .pipeline-item). */
.github-actions-pane__runs {
  margin: 0;
  padding: 0;
  list-style: none;
}
.github-actions-pane__run {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 7px 8px;
}
.github-actions-pane__run-name {
  all: unset;
  min-width: 0;
  overflow: hidden;
  font-size: 12.5px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
/* The whole row opens the run, as a .pipeline-item row does; the button keeps the accessible name. */
.github-actions-pane__run-name::after {
  content: "";
  position: absolute;
  inset: 0;
}
.github-actions-pane__run:hover .github-actions-pane__run-name:not(:disabled),
.github-actions-pane__run-name:hover:not(:disabled) {
  color: var(--accent);
}
.github-actions-pane__run-name:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}
.github-actions-pane__run-name:disabled {
  cursor: default;
  opacity: 0.6;
}
.github-actions-pane__run-meta {
  margin-left: auto;
  min-width: 0;
  overflow: hidden;
  color: var(--muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.github-actions-pane__dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--muted);
}
.github-actions-pane__dot--succeeded {
  background: var(--success-fg);
}
.github-actions-pane__dot--failed {
  background: var(--danger);
}
.github-actions-pane__dot--pending {
  background: var(--accent);
}
.github-actions-pane__pager {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

.github-actions-pane__detail {
  gap: 10px;
}
.github-actions-pane__detail .section-head {
  flex-wrap: wrap;
}
.github-actions-pane__title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.github-actions-pane__title h3 {
  margin: 0;
  overflow: hidden;
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.github-actions-pane__links,
.github-actions-pane__attempts,
.github-actions-pane__commands,
.github-actions-pane__job-actions,
.github-actions-pane__outcome {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.github-actions-pane__links a {
  text-decoration: none;
}
.github-actions-pane__meta {
  margin: 0;
  color: var(--muted);
}
.github-actions-pane__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.github-actions-pane__attempts > span {
  padding: 0 4px;
  color: var(--muted);
}
.github-actions-pane__outcome p {
  margin: 0;
}

/* Confirmation block: the facts of the target as a label/value grid, actions right-aligned. */
.github-actions-pane__confirm {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}
.github-actions-pane__confirm p {
  margin: 0;
}
.github-actions-pane__question {
  font-weight: 600;
}
.github-actions-pane__facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
}
.github-actions-pane__facts dt {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.github-actions-pane__facts dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}

.github-actions-pane__jobs {
  display: grid;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.github-actions-pane__job {
  padding: 7px 10px;
}
.github-actions-pane__job + .github-actions-pane__job {
  border-top: 1px solid var(--border);
}
.github-actions-pane__job > summary {
  font-size: 12.5px;
  color: var(--text);
}
.github-actions-pane__job > summary .github-actions-pane__dot {
  margin-right: 2px;
}
.github-actions-pane__job > ol,
.github-actions-pane__job > p {
  margin: 0 0 6px 18px;
}
.github-actions-pane__job-actions {
  margin-left: 18px;
}

.github-actions-pane__log {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.github-actions-pane__log p {
  margin: 0;
}
.github-actions-pane__log h4 {
  margin: 0;
  font-size: 12px;
}
.github-actions-pane__log pre {
  margin: 0;
  padding: 8px 10px;
  max-height: 360px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  font-family: "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace;
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* Phones (portrait and landscape): touch-sized controls, 36px like the inbox filter tools (.azure-inbox__tool). */
@media (max-width: 768px), (max-height: 500px) {
  .github-actions-pane__bar {
    padding: 8px 12px;
  }
  .github-actions-pane__body {
    padding: 10px 12px 16px;
  }
  .github-actions-pane__toolbar .github-actions-pane__repository-input {
    --combobox-height: 36px;
  }
  .github-actions-pane__toolbar :deep(.github-actions-dispatch__open) {
    width: 100%;
  }
  /* Landscape: Branch | Event | Status, then From | To | Find runs, so the dates stay together. */
  .github-actions-pane__filters {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .github-actions-pane__filters > * {
    min-width: 0;
  }
  .github-actions-pane__filters input.github-actions-pane__filter {
    width: 100%;
  }
  .github-actions-pane__filters .github-actions-pane__status {
    --cs-width: 100%;
  }
  .github-actions-pane .button--small {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-height: 34px;
    padding: 0 10px;
    font-size: 12px;
  }
  .github-actions-pane__run {
    flex-wrap: wrap;
    min-height: 44px;
    box-sizing: border-box;
  }
  .github-actions-pane__run-meta {
    flex-basis: 100%;
    margin-left: 18px;
  }
  .github-actions-pane__job > summary {
    min-height: 34px;
  }
  /* The log header keeps Close next to the job name; the global mobile rule stacks every .section-head. */
  .github-actions-pane__log .section-head {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }
  /* Confirm actions stay a right-aligned row (primary last), as in the desktop layout. */
  .github-actions-pane__confirm .dialog__footer {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
}

/* Narrow phones: a two-column grid of full-width fields and paired filters, no half-filled rows. */
@media (max-width: 560px) {
  input.github-actions-pane__repository,
  .github-actions-pane__toolbar .github-actions-pane__repository-input,
  input.github-actions-pane__filter {
    width: 100%;
  }
  .github-actions-pane__account,
  .github-actions-pane__repository,
  .github-actions-pane__workflow,
  .github-actions-pane__status {
    --cs-width: 100%;
  }
  /* Branch | Event, From | To, Previous | Next workflows. */
  .github-actions-pane__toolbar > .github-actions-pane__filter,
  .github-actions-pane__toolbar > .github-actions-pane__tool,
  .github-actions-pane__toolbar > .button--ghost {
    grid-column: auto;
  }
  .github-actions-pane__toolbar > .button--ghost:only-of-type {
    grid-column: 1 / -1;
  }
  /* "Attempt 2 of 2" above Previous | Next. */
  .github-actions-pane__attempts {
    display: grid;
    flex: 1 1 100%;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .github-actions-pane__attempts > span {
    grid-column: 1 / -1;
    order: -1;
    padding: 0;
  }
  .github-actions-pane__links > *,
  .github-actions-pane__commands,
  .github-actions-pane__commands > * {
    flex: 1 1 auto;
  }
  .github-actions-pane__facts {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .github-actions-pane__facts dd + dt {
    margin-top: 6px;
  }
}
</style>
