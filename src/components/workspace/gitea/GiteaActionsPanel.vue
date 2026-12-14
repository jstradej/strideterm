<template>
  <section class="gitea-actions" aria-label="Gitea Actions">
    <div v-if="!embedded" class="gitea-actions__bar">
      <div class="gitea-actions__toolbar">
        <button type="button" class="button button--ghost" :disabled="busy" @click="load">Refresh Actions</button>
      </div>
    </div>
    <div class="gitea-actions__body">
      <p v-if="busy && !catalog" role="status">Loading Actions…</p>
      <p v-else-if="catalog && !catalog.enabled">Actions are disabled in this repository.</p>
      <template v-else-if="catalog">
        <form v-if="!headSha" class="gitea-fields" aria-label="Find workflow runs" @submit.prevent="findRuns">
          <label>
            <span>Workflow</span>
            <CustomSelect
              :model-value="runWorkflow"
              aria-label="Filter by workflow"
              :options="[
                { value: '', label: 'All workflows' },
                ...catalog.workflows.map((item) => ({ value: item.id, label: item.name || item.path })),
              ]"
              :disabled="busy"
              @update:model-value="runWorkflow = String($event ?? '')"
            />
          </label>
          <label>
            <span>Branch</span>
            <input v-model.trim="runBranch" class="input" placeholder="All branches" maxlength="400" :disabled="busy" />
          </label>
          <label>
            <span>Event</span>
            <input v-model.trim="runEvent" class="input" placeholder="All events" maxlength="400" :disabled="busy" />
          </label>
          <label>
            <span>Status</span>
            <CustomSelect
              :model-value="runStatus"
              aria-label="Run status"
              :options="runStatusOptions"
              :disabled="busy"
              @update:model-value="runStatus = giteaActionRunStatusSchema.safeParse($event).data || ''"
            />
          </label>
          <label>
            <span>From (UTC)</span>
            <input v-model="runFrom" class="input" type="date" :disabled="busy" />
          </label>
          <label>
            <span>To (UTC)</span>
            <input v-model="runTo" class="input" type="date" :disabled="busy" />
          </label>
          <button type="submit" class="button" :disabled="busy">Find runs</button>
        </form>
        <p v-if="runFrom || runTo" class="git-card__hint" role="status">
          Dates filter the loaded runs by UTC start date.
        </p>
        <form v-if="catalog.workflows.length && !headSha" class="gitea-fields" @submit.prevent="dispatch">
          <label>
            <span>Workflow</span>
            <CustomSelect
              :model-value="workflow"
              aria-label="Workflow"
              placeholder="Choose workflow"
              :options="catalog.workflows.map((item) => ({ value: item.id, label: item.name || item.path }))"
              @update:model-value="workflow = String($event ?? '')"
            />
          </label>
          <label
            ><span>Branch or tag</span><input v-model.trim="refName" class="input" required placeholder="main"
          /></label>
          <label><span>Inputs (JSON)</span><input v-model.trim="inputJson" class="input" placeholder="{}" /></label>
          <button type="submit" class="button" :disabled="busy || !workflow || !refName">Review dispatch</button>
        </form>
        <section
          v-if="dispatchPreview"
          class="gitea-actions__confirm git-card"
          aria-label="Confirm Gitea workflow dispatch"
        >
          <h3>Dispatch this workflow?</h3>
          <dl class="gitea-actions__facts">
            <dt>Repository</dt>
            <dd>{{ repository }}</dd>
            <dt>Workflow</dt>
            <dd>
              {{ dispatchPreview.workflow.name || dispatchPreview.workflow.path }} ({{ dispatchPreview.workflow.id }})
            </dd>
            <dt>Branch or tag</dt>
            <dd>{{ dispatchPreview.ref }}</dd>
            <dt>Input names</dt>
            <dd>{{ Object.keys(dispatchPreview.inputs).join(", ") || "None" }}</dd>
          </dl>
          <div class="dialog__footer dialog__footer--end">
            <button type="button" class="button button--ghost" :disabled="busy" @click="dispatchPreview = undefined">
              Back
            </button>
            <button type="button" class="button" :disabled="busy" @click="confirmDispatch">
              {{ busy ? "Dispatching…" : "Confirm dispatch" }}
            </button>
          </div>
        </section>
        <p v-if="catalog.partial" class="git-card__hint" role="status">Showing partial workflow runs.</p>
        <p v-if="!visibleRuns.length">No workflow runs match these filters.</p>
        <article v-for="run in visibleRuns" :key="run.id" class="git-card gitea-actions__run">
          <header class="gitea-actions__run-header">
            <span
              :class="['gitea-actions__dot', `gitea-actions__dot--${stateTone(run.conclusion || run.status)}`]"
              aria-hidden="true"
            />
            <div class="gitea-actions__run-title">
              <h3>{{ run.display_title || run.path }}</h3>
              <p class="gitea-actions__run-meta">
                {{ run.event }} · {{ run.head_branch }} · {{ run.conclusion || run.status }}
              </p>
            </div>
          </header>
          <div class="gitea-actions__commands">
            <button type="button" class="button button--ghost" :disabled="busy" @click="readJobs(run)">Jobs</button>
            <button
              v-if="run.status === 'completed'"
              type="button"
              class="button button--ghost"
              :disabled="busy || !canConfirmRun(run)"
              @click="reviewRunCommand(run, 'rerun')"
            >
              Review rerun
            </button>
            <button
              v-if="run.conclusion === 'failure'"
              type="button"
              class="button button--ghost"
              :disabled="busy || !canConfirmRun(run)"
              @click="reviewRunCommand(run, 'rerun', true)"
            >
              Review failed jobs rerun
            </button>
            <button
              v-if="catalog.canCancel && run.status !== 'completed' && run.run_attempt > 0"
              type="button"
              class="button button--ghost"
              :disabled="busy || !canConfirmRun(run)"
              @click="reviewRunCommand(run, 'cancel-run')"
            >
              Review cancellation
            </button>
          </div>
          <section
            v-if="runCommandPreview?.run.id === run.id"
            class="gitea-actions__confirm git-card"
            aria-label="Confirm Gitea Actions command"
          >
            <h3>
              {{ runCommandPreview.kind === "cancel-run" ? "Cancel this workflow run?" : "Rerun this workflow?" }}
            </h3>
            <p v-if="runCommandPreview.kind === 'rerun' && runCommandPreview.job" class="git-card__hint">
              Rerun job {{ runCommandPreview.job.name }} (#{{ runCommandPreview.job.id }}).
            </p>
            <p v-else-if="runCommandPreview.kind === 'rerun' && runCommandPreview.failedOnly" class="git-card__hint">
              Rerun failed jobs in this run.
            </p>
            <dl class="gitea-actions__facts">
              <dt>Repository</dt>
              <dd>{{ repository }}</dd>
              <dt>Workflow</dt>
              <dd>{{ run.path }}</dd>
              <dt>Branch</dt>
              <dd>{{ run.head_branch }}</dd>
              <dt>Commit</dt>
              <dd>
                <code>{{ run.head_sha }}</code>
              </dd>
              <dt>Event</dt>
              <dd>{{ run.event }}</dd>
              <dt>Attempt</dt>
              <dd>{{ run.run_attempt }}</dd>
            </dl>
            <div class="dialog__footer dialog__footer--end">
              <button
                type="button"
                class="button button--ghost"
                :disabled="busy"
                @click="runCommandPreview = undefined"
              >
                Back
              </button>
              <button type="button" class="button" :disabled="busy" @click="confirmRunCommand">
                {{
                  busy
                    ? runCommandPreview.kind === "cancel-run"
                      ? "Cancelling…"
                      : "Rerunning…"
                    : runCommandPreview.kind === "cancel-run"
                      ? "Confirm cancellation"
                      : "Confirm rerun"
                }}
              </button>
            </div>
          </section>
          <div
            v-if="runId === run.id"
            class="gitea-actions__jobs"
            role="region"
            :aria-label="`Jobs for ${run.display_title || run.path}`"
          >
            <div v-if="catalog.supportsAttempts && run.run_attempt > 1" class="gitea-actions__attempt">
              <span role="status">Attempt {{ selectedAttempt }} of {{ run.run_attempt }}</span>
              <div class="gitea-actions__commands">
                <button
                  type="button"
                  class="button button--ghost"
                  :disabled="busy || selectedAttempt <= 1"
                  @click="readJobs(run, selectedAttempt - 1)"
                >
                  Previous attempt
                </button>
                <button
                  type="button"
                  class="button button--ghost"
                  :disabled="busy || selectedAttempt >= run.run_attempt"
                  @click="readJobs(run, selectedAttempt + 1)"
                >
                  Next attempt
                </button>
              </div>
            </div>
            <p v-if="!jobs.length">No jobs in this run.</p>
            <p v-if="jobsPartial" class="git-card__hint" role="status">Showing a partial job and step list.</p>
            <article v-for="job in jobs" :key="job.id" class="gitea-actions__job">
              <div class="gitea-actions__job-summary">
                <span
                  :class="['gitea-actions__dot', `gitea-actions__dot--${stateTone(job.conclusion || job.status)}`]"
                  aria-hidden="true"
                />
                <span>{{ job.name }}</span>
                <small>{{ job.conclusion || job.status }}</small>
              </div>
              <ol v-if="job.steps?.length" class="plain-list plain-list--numbered gitea-actions__steps">
                <li v-for="(step, index) in job.steps" :key="`${index}-${step.name}`">
                  {{ step.name }} · {{ step.conclusion || step.status }}
                </li>
              </ol>
              <p v-else class="git-card__hint">No steps are available for this job.</p>
              <div class="gitea-actions__job-actions">
                <button
                  type="button"
                  class="button button--ghost"
                  :disabled="busy"
                  :aria-expanded="runId === run.id && log?.jobId === job.id"
                  :aria-controls="`gitea-job-log-${run.id}-${job.id}`"
                  @click="readLog(run, job.id)"
                >
                  Log
                </button>
                <button
                  v-if="job.status === 'completed' && selectedAttempt === run.run_attempt"
                  type="button"
                  class="button button--ghost"
                  :disabled="busy || !canConfirmRun(run)"
                  @click="reviewRunCommand(run, 'rerun', false, job.id)"
                >
                  Review job rerun
                </button>
              </div>
              <template v-if="log?.jobId === job.id">
                <small v-if="log.truncated">Showing the end of the log.</small>
                <div
                  :id="`gitea-job-log-${run.id}-${job.id}`"
                  class="gitea-actions__log"
                  role="region"
                  :aria-label="`${job.name} log`"
                >
                  <h4>{{ job.name }} log</h4>
                  <pre>{{ log.text || "This job has no log output." }}</pre>
                </div>
              </template>
            </article>
          </div>
        </article>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import CustomSelect from "../../common/CustomSelect.vue";
import type { GiteaActionJob, GiteaActionRun, GiteaWorkflow } from "../../../../electron/backend/gitea-api.js";
import { giteaActionRunStatusSchema, type GiteaActionRunStatus } from "../../../../electron/shared/gitea-requests.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { userFacingMessage } from "../../../lib/error-message.js";

const props = defineProps<{ connectionId: string; repository: string; headSha?: string; embedded?: boolean }>();
const app = useAppStore();
const notifications = useNotificationStore();
const catalog = ref<{
  runs: GiteaActionRun[];
  workflows: GiteaWorkflow[];
  enabled: boolean;
  partial: boolean;
  canCancel?: boolean;
  supportsAttempts?: boolean;
}>();
const workflow = ref("");
const refName = ref("");
const inputJson = ref("");
const runWorkflow = ref("");
const runBranch = ref("");
const runEvent = ref("");
const runFrom = ref("");
const runTo = ref("");
const runStatus = ref<GiteaActionRunStatus | "">("");
const runStatusOptions = [
  { value: "", label: "All statuses" },
  { value: "failure", label: "Failed" },
  { value: "success", label: "Successful" },
  { value: "in_progress", label: "In progress" },
  { value: "queued", label: "Queued" },
  { value: "pending", label: "Pending" },
  { value: "skipped", label: "Skipped" },
];
const busy = ref(false);
defineExpose({ busy, load });
const runId = ref(0);
const selectedAttempt = ref(0);
const jobs = ref<GiteaActionJob[]>([]);
const jobsPartial = ref(false);
const log = ref<{ jobId: number; text: string; truncated: boolean }>();
const dispatchPreview = ref<{ workflow: GiteaWorkflow; ref: string; inputs: Record<string, string> }>();
const runCommandPreview = ref<
  | { kind: "rerun"; run: GiteaActionRun; failedOnly: boolean; job?: GiteaActionJob }
  | { kind: "cancel-run"; run: GiteaActionRun }
>();
let generation = 0;
const target = () => ({ connectionId: props.connectionId, repository: props.repository });
const visibleRuns = computed(() => {
  const runs = catalog.value?.runs || [];
  if (!runFrom.value && !runTo.value) return runs;
  return runs.filter((run) => {
    const time = Date.parse(run.started_at);
    if (!Number.isFinite(time)) return false;
    const utcDate = new Date(time).toISOString().slice(0, 10);
    return (!runFrom.value || utcDate >= runFrom.value) && (!runTo.value || utcDate <= runTo.value);
  });
});

function stateTone(state: string) {
  if (state === "success") return "succeeded";
  if (["failure", "timed_out", "startup_failure", "action_required"].includes(state)) return "failed";
  if (["queued", "in_progress", "requested", "waiting", "pending"].includes(state)) return "pending";
  return "muted";
}

async function load() {
  const current = ++generation;
  const scope = target();
  dispatchPreview.value = undefined;
  runCommandPreview.value = undefined;
  busy.value = true;
  try {
    const result = await app.giteaRequest<NonNullable<typeof catalog.value>>({
      operation: "actions",
      ...scope,
      headSha: props.headSha,
      workflow: runWorkflow.value || undefined,
      branch: runBranch.value || undefined,
      event: runEvent.value || undefined,
      status: runStatus.value || undefined,
    });
    if (generation === current) {
      catalog.value = result;
      if (!result.runs.some((run) => run.id === runId.value && run.run_attempt === selectedAttempt.value)) {
        runId.value = 0;
        jobs.value = [];
        log.value = undefined;
      }
    }
  } catch (error) {
    if (generation === current) notifications.showError("Could not load Gitea Actions", userFacingMessage(error));
  } finally {
    if (generation === current) busy.value = false;
  }
}

function findRuns() {
  if (runFrom.value && runTo.value && runFrom.value > runTo.value) {
    notifications.showError(
      "Could not filter Gitea workflow runs",
      "The start date must be on or before the end date.",
    );
    return;
  }
  return load();
}

async function action(title: string, work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  const current = generation;
  try {
    await notifications.runWithToast(title, work);
  } finally {
    if (generation === current) busy.value = false;
  }
}

function readJobs(run: GiteaActionRun, attempt?: number) {
  const current = generation;
  return action("Could not load Gitea jobs", async () => {
    const expectedHeadSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(run.head_sha) ? run.head_sha : undefined;
    const result = await app.giteaRequest<{
      run: GiteaActionRun;
      jobs: GiteaActionJob[];
      partial: boolean;
    }>({
      operation: "run-detail",
      ...target(),
      runId: run.id,
      attempt,
      expectedAttempt: attempt === undefined && run.run_attempt > 0 ? run.run_attempt : undefined,
      expectedHeadSha,
    });
    if (current !== generation) return;
    runId.value = run.id;
    selectedAttempt.value = result.run.run_attempt;
    jobs.value = result.jobs;
    jobsPartial.value = result.partial;
    log.value = undefined;
    if (catalog.value && attempt === undefined) {
      catalog.value = {
        ...catalog.value,
        runs: catalog.value.runs.map((entry) => (entry.id === run.id ? result.run : entry)),
      };
    }
  });
}

function readLog(run: GiteaActionRun, jobId: number) {
  const current = generation;
  return action("Could not load the Gitea job log", async () => {
    const result = await app.giteaRequest<{ text: string; truncated: boolean }>({
      operation: "job-log",
      ...target(),
      runId: run.id,
      attempt: catalog.value?.supportsAttempts && selectedAttempt.value > 0 ? selectedAttempt.value : undefined,
      jobId,
    });
    if (current === generation) log.value = { ...result, jobId };
  });
}

function dispatch() {
  try {
    const inputs: unknown = inputJson.value ? JSON.parse(inputJson.value) : {};
    if (
      !inputs ||
      typeof inputs !== "object" ||
      Array.isArray(inputs) ||
      Object.values(inputs).some((value) => typeof value !== "string")
    ) {
      throw new Error("Enter a JSON object with string values.");
    }
    const selected = catalog.value?.workflows.find((entry) => entry.id === workflow.value);
    if (!selected) throw new Error("Choose an available workflow before continuing.");
    dispatchPreview.value = { workflow: selected, ref: refName.value, inputs: inputs as Record<string, string> };
  } catch (error) {
    notifications.showError("Could not prepare the Gitea workflow dispatch", userFacingMessage(error));
  }
}

function canConfirmRun(run: GiteaActionRun) {
  return run.run_attempt > 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(run.head_sha);
}

function reviewRunCommand(run: GiteaActionRun, kind: "rerun" | "cancel-run", failedOnly = false, jobId?: number) {
  if (
    !canConfirmRun(run) ||
    (kind === "rerun" && run.status !== "completed") ||
    (kind === "cancel-run" && run.status === "completed")
  ) {
    notifications.showError(
      "Could not prepare the Gitea Actions command",
      "Refresh Actions and select a current run first.",
    );
    return;
  }
  const job = jobId === undefined ? undefined : jobs.value.find((entry) => entry.id === jobId);
  if (jobId !== undefined && !job) {
    notifications.showError(
      "Could not prepare the Gitea Actions command",
      "Refresh the job list before rerunning this job.",
    );
    return;
  }
  runCommandPreview.value = kind === "cancel-run" ? { kind, run } : { kind, run, failedOnly, ...(job ? { job } : {}) };
}

function confirmDispatch() {
  const preview = dispatchPreview.value;
  if (!preview) return;
  const current = generation;
  return action("Could not dispatch the Gitea workflow", async () => {
    await app.giteaRequest({
      operation: "dispatch",
      ...target(),
      workflow: preview.workflow.id,
      ref: preview.ref,
      inputs: preview.inputs,
    });
    if (current === generation) {
      dispatchPreview.value = undefined;
      await load();
    }
  });
}

function confirmRunCommand() {
  const preview = runCommandPreview.value;
  if (!preview) return;
  const current = generation;
  return action(
    preview.kind === "cancel-run" ? "Could not cancel the Gitea workflow" : "Could not rerun the Gitea workflow",
    async () => {
      if (preview.kind === "cancel-run") {
        await app.giteaRequest({
          operation: "cancel-run",
          ...target(),
          runId: preview.run.id,
          expectedAttempt: preview.run.run_attempt,
          expectedHeadSha: preview.run.head_sha,
        });
      } else {
        await app.giteaRequest({
          operation: "rerun",
          ...target(),
          runId: preview.run.id,
          expectedAttempt: preview.run.run_attempt,
          expectedHeadSha: preview.run.head_sha,
          failedOnly: preview.failedOnly,
          jobId: preview.job?.id,
        });
      }
      if (current === generation) {
        runCommandPreview.value = undefined;
        await load();
      }
    },
  );
}

watch(
  () => [props.connectionId, props.repository, props.headSha],
  () => {
    catalog.value = undefined;
    runId.value = 0;
    selectedAttempt.value = 0;
    jobs.value = [];
    jobsPartial.value = false;
    log.value = undefined;
    workflow.value = "";
    refName.value = "";
    inputJson.value = "";
    runBranch.value = "";
    runEvent.value = "";
    runWorkflow.value = "";
    runFrom.value = "";
    runTo.value = "";
    dispatchPreview.value = undefined;
    runCommandPreview.value = undefined;
    runStatus.value = "";
    if (props.connectionId && props.repository) void load();
  },
  { immediate: true },
);
</script>

<style scoped>
.gitea-actions {
  display: grid;
  align-content: start;
  min-width: 0;
  font-size: 12px;
}
.gitea-actions__bar {
  display: grid;
  gap: 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
}
.gitea-actions__body {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 12px 20px 20px;
}
.gitea-actions__body > p {
  margin: 0;
}
.gitea-actions__toolbar,
.gitea-fields,
.gitea-actions__jobs {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.gitea-actions__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.gitea-actions__toolbar > .button {
  box-sizing: border-box;
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  white-space: nowrap;
}
.gitea-fields {
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  align-items: end;
}
.gitea-fields input,
.gitea-fields :deep(.custom-select__button) {
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.gitea-fields input {
  width: 100%;
  min-width: 0;
}
.gitea-actions__run {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.gitea-actions__run-header,
.gitea-actions__job-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.gitea-actions__run-title {
  min-width: 0;
}
.gitea-actions__run-title h3 {
  margin: 0;
  overflow-wrap: anywhere;
}
.gitea-actions__run-meta {
  margin: 3px 0 0;
  color: var(--muted);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.gitea-actions__dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--muted);
}
.gitea-actions__dot--succeeded {
  background: var(--success-fg);
}
.gitea-actions__dot--failed {
  background: var(--danger);
}
.gitea-actions__dot--pending {
  background: var(--accent);
}
.gitea-actions__commands,
.gitea-actions__job-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.gitea-actions__log {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.gitea-actions__log h4 {
  margin: 0;
  font-size: 12px;
}
.gitea-actions__log pre {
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
.gitea-actions__job {
  display: grid;
  gap: 6px;
  min-width: 0;
  padding: 8px 0;
  border-top: 1px solid var(--border);
}
.gitea-actions__job > .git-card__hint,
.gitea-actions__steps {
  margin: 0;
}
.gitea-actions__attempt {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.gitea-actions__steps {
  padding-left: 28px;
  color: var(--muted);
  font-size: 11px;
}
.gitea-actions__job-summary small {
  margin-left: auto;
  color: var(--muted);
}
.gitea-actions__confirm {
  gap: 10px;
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  background: color-mix(in srgb, var(--accent) 5%, var(--panel));
}
.gitea-actions__confirm h3 {
  margin: 0;
  font-size: 13px;
}
.gitea-actions__facts {
  display: grid;
  grid-template-columns: minmax(110px, 0.35fr) minmax(0, 1fr);
  gap: 5px 10px;
  margin: 0;
  overflow-wrap: anywhere;
}
.gitea-actions__facts dt {
  color: var(--muted);
}
.gitea-actions__facts dd {
  min-width: 0;
  margin: 0;
}
@media (max-width: 768px), (max-height: 500px) {
  .gitea-actions__bar {
    padding: 8px 12px;
  }
  .gitea-actions__body {
    padding: 10px 12px 16px;
  }
  .gitea-actions__toolbar > .button,
  .gitea-fields input,
  .gitea-fields :deep(.custom-select__button) {
    height: 36px;
  }
}
@media (max-width: 560px) {
  .gitea-fields {
    grid-template-columns: minmax(0, 1fr);
  }
  .gitea-fields > .button {
    width: 100%;
  }
  .gitea-actions__commands > .button,
  .gitea-actions__job-actions > .button {
    flex: 1 1 auto;
  }
  .gitea-actions__attempt > * {
    flex-basis: 100%;
  }
  .gitea-actions__facts {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .gitea-actions__facts dd + dt {
    margin-top: 6px;
  }
  .gitea-actions__confirm .dialog__footer {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
}
</style>
