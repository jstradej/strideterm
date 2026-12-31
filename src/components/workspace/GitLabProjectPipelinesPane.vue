<template>
  <section class="gitlab-project-pipelines" aria-label="GitLab project pipelines">
    <form class="pipeline-catalogue__toolbar" @submit.prevent="loadProjects">
      <CustomSelect
        v-model="connectionId"
        aria-label="GitLab connection for pipelines"
        placeholder="Choose a connection"
        :options="connectionOptions"
        :disabled="locked"
      />
      <input
        v-model.trim="projectSearch"
        class="pipeline-catalogue__filter"
        aria-label="Search GitLab projects"
        placeholder="Search projects"
        :disabled="locked"
      />
      <button class="button button--ghost" type="submit" :disabled="locked || !connectionId">
        {{ loadingProjects ? "Loading…" : "Find projects" }}
      </button>
      <CustomSelect
        v-if="projects.length"
        v-model="projectId"
        aria-label="GitLab project"
        placeholder="Choose a project"
        :options="projectOptions"
        :disabled="locked"
      />
      <button
        v-if="selectedProject"
        type="button"
        class="button button--ghost"
        :disabled="locked"
        title="Refresh pipelines for this GitLab project"
        @click="loadPipelines()"
      >
        {{ loadingPipelines ? "Loading…" : "Refresh" }}
      </button>
    </form>

    <form v-if="selectedProject" class="pipeline-catalogue__toolbar" @submit.prevent="loadPipelines()">
      <input
        v-model.trim="refFilter"
        class="pipeline-catalogue__filter"
        aria-label="Filter by branch or tag"
        placeholder="Branch or tag"
        :disabled="locked"
      />
      <CustomSelect v-model="statusFilter" aria-label="Pipeline status" :options="statusOptions" :disabled="locked" />
      <label class="pipeline-catalogue__tool">
        Updated after <input v-model="updatedAfter" type="date" :disabled="locked" />
      </label>
      <label class="pipeline-catalogue__tool">
        Updated before <input v-model="updatedBefore" type="date" :disabled="locked" />
      </label>
      <button class="button" type="submit" :disabled="locked || !selectedProject">Find pipelines</button>
    </form>

    <p v-if="loadingProjects || loadingPipelines || loadingDetail" class="git-card__hint" role="status">
      {{
        loadingDetail
          ? "Loading pipeline jobs…"
          : loadingPipelines
            ? "Loading GitLab pipelines…"
            : "Loading GitLab projects…"
      }}
    </p>
    <p v-if="error" class="pipelines-error" role="alert">{{ error }}</p>
    <p v-if="!selectedProject && !error" class="git-card__hint">
      Choose a GitLab connection and find a project to browse its pipelines.
    </p>
    <p v-if="projectsPartial" class="git-card__hint">
      GitLab returned a partial project list. Narrow the search to find other projects.
    </p>
    <p v-if="pipelinesPartial" class="git-card__hint">
      GitLab returned a partial pipeline list. Showing the available pipelines.
    </p>
    <p v-if="selectedProject && selectedProject.canWrite === false" class="git-card__hint">
      This GitLab connection has read-only access to the project. You can browse pipelines and job logs.
    </p>

    <div v-if="selectedProject" class="gitlab-project-pipelines__summary">
      <strong>{{ selectedProject.fullName }}</strong>
      <span v-if="pipelines">{{ pipelines.length }} {{ pipelines.length === 1 ? "pipeline" : "pipelines" }}</span>
      <a
        v-if="safeGitLabUrl(selectedProject.webUrl)"
        class="button button--ghost button--small"
        :href="safeGitLabUrl(selectedProject.webUrl)"
        target="_blank"
        rel="noopener noreferrer"
        title="Open this GitLab project in the browser"
        >Open project</a
      >
    </div>

    <section v-if="selectedProject && pipelines" class="pipelines-list">
      <p v-if="!pipelines.length" class="git-card__hint">No pipelines match these filters.</p>
      <article
        v-for="pipeline in pipelines"
        :key="pipeline.id"
        class="pipeline-item"
        :class="{ 'pipeline-item--expanded': selectedPipeline?.id === pipeline.id }"
      >
        <div class="pipeline-item__header gitlab-project-pipelines__row">
          <span :class="['pipeline-item__icon', `pipeline-item__icon--${tone(pipeline.status)}`]">{{
            icon(pipeline.status)
          }}</span>
          <button
            type="button"
            class="pipeline-item__name"
            :disabled="locked"
            :title="`Show jobs for pipeline #${pipeline.id}`"
            @click="loadDetail(pipeline)"
          >
            {{ pipeline.name || `Pipeline #${pipeline.id}` }}
          </button>
          <span class="pipeline-item__state-label">{{ label(pipeline.status) }}</span>
          <span class="pipeline-item__time"
            >{{ pipeline.ref }} · {{ pipeline.sha?.slice(0, 8) }} ·
            {{ formatDate(pipeline.updated_at || pipeline.created_at) }}</span
          >
          <a
            v-if="safeGitLabUrl(pipeline.web_url)"
            class="button button--ghost button--xs"
            :href="safeGitLabUrl(pipeline.web_url)"
            target="_blank"
            rel="noopener noreferrer"
            :title="`Open pipeline #${pipeline.id} on GitLab`"
            @click.stop
            >Open</a
          >
        </div>
        <div v-if="selectedPipeline?.id === pipeline.id && detail" class="gitlab-project-pipelines__jobs">
          <p v-if="detail.jobs.partial" class="git-card__hint">GitLab returned a partial job list.</p>
          <p v-if="!detail.jobs.items.length" class="git-card__hint">No jobs in this pipeline.</p>
          <div v-for="job in detail.jobs.items" :key="job.id" class="gitlab-project-pipelines__job">
            <span :class="['pipeline-item__icon', `pipeline-item__icon--${tone(job.status)}`]">{{
              icon(job.status)
            }}</span>
            <strong>{{ job.name }}</strong>
            <small>{{ job.stage }} · {{ label(job.status) }}</small>
            <button
              v-if="canReadJobLog"
              type="button"
              class="button button--ghost button--xs"
              :disabled="locked || logLoading"
              :aria-label="`Read log for ${job.name}`"
              @click="loadJobLog(pipeline, job)"
            >
              {{ activeLog?.jobId === job.id ? "Refresh log" : "Read log" }}
            </button>
          </div>
          <article v-if="activeLog && activeLog.pipelineId === pipeline.id" class="git-card pipeline-log">
            <div class="section-head">
              <h4>{{ activeLog?.name }} log</h4>
              <span v-if="activeLog.result?.truncated" class="pipeline-log__note">Showing the end of the log.</span>
            </div>
            <p v-if="logError" class="pipelines-error" role="alert">{{ logError }}</p>
            <p v-else-if="logLoading" class="git-card__hint" role="status">Reading job log…</p>
            <pre v-else class="pipeline-log__text" tabindex="0" aria-label="GitLab job log">{{
              activeLog.result?.text
            }}</pre>
          </article>
        </div>
        <div v-if="canWrite && selectedPipeline?.id === pipeline.id" class="gitlab-project-pipelines__actions">
          <button
            v-if="['failed', 'canceled'].includes(String(pipeline.status))"
            class="button button--ghost button--small"
            type="button"
            :disabled="locked"
            @click="beginAction('retry', pipeline)"
          >
            Retry pipeline
          </button>
          <button
            v-if="
              ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'].includes(
                String(pipeline.status),
              )
            "
            class="button button--ghost button--small"
            type="button"
            :disabled="locked"
            @click="beginAction('cancel', pipeline)"
          >
            Cancel pipeline
          </button>
          <div v-if="pendingAction && pendingAction.pipeline.id === pipeline.id" class="pipeline-catalogue__confirm">
            <p>
              {{ pendingAction?.kind === "retry" ? "Retry" : "Cancel" }} pipeline #{{ pipeline.id }} on
              {{ selectedProject.fullName }} ({{ pipeline.ref }} @ {{ pipeline.sha }}). GitLab account:
              {{ selectedConnection?.label || selectedConnection?.id }}.
            </p>
            <p v-if="pendingAction.kind === 'retry'">A retry can repeat a deployment if the pipeline contains one.</p>
            <button
              class="button button--ghost button--small"
              type="button"
              :disabled="busyAction"
              @click="pendingAction = undefined"
            >
              Keep pipeline
            </button>
            <button class="button button--small" type="button" :disabled="busyAction" @click="confirmAction">
              {{ busyAction ? "Working…" : pendingAction?.kind === "retry" ? "Confirm retry" : "Confirm cancellation" }}
            </button>
          </div>
        </div>
      </article>
    </section>

    <section v-if="selectedProject && canRun" class="git-card gitlab-project-pipelines__run">
      <h3>Run pipeline</h3>
      <p class="git-card__hint">
        Select an exact branch or tag. The branch or tag SHA is checked again before the pipeline starts.
      </p>
      <div class="pipeline-catalogue__toolbar">
        <button type="button" class="button button--ghost" :disabled="locked || !canWrite" @click="loadRefs">
          {{ loadingRefs ? "Loading refs…" : "Load branches and tags" }}
        </button>
        <CustomSelect
          v-if="refs.length"
          v-model="refKey"
          aria-label="Pipeline branch or tag"
          :options="refOptions"
          :disabled="locked || !canWrite"
        />
        <button type="button" class="button" :disabled="locked || !canWrite || !selectedRef" @click="beginRun">
          Run pipeline…
        </button>
      </div>
      <p v-if="refsPartial" class="git-card__hint">GitLab returned a partial branches or tags list.</p>
      <div v-if="pendingRun" class="pipeline-catalogue__confirm">
        <p>
          Start a pipeline for {{ selectedProject.fullName }} using {{ pendingRun.kind }} {{ pendingRun.name }} at
          {{ pendingRun.sha }}. Account: {{ selectedConnection?.label || selectedConnection?.id }}.
        </p>
        <button
          class="button button--ghost button--small"
          type="button"
          :disabled="busyAction"
          @click="pendingRun = undefined"
        >
          Keep branch or tag
        </button>
        <button class="button button--small" type="button" :disabled="busyAction" @click="confirmRun">
          {{ busyAction ? "Starting…" : "Confirm and run" }}
        </button>
      </div>
    </section>

    <p v-if="actionMessage" ref="actionLine" class="git-card__hint" role="status">{{ actionMessage }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import CustomSelect from "../common/CustomSelect.vue";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { rlog } from "../../lib/renderer-log.js";
import { canRunRepositoryActions } from "../../lib/repository-actions.js";
import { mayHaveBeenCreated } from "../../lib/new-issue.js";
import "./pipeline-catalogue.css";

interface Project {
  id: number;
  name: string;
  fullName: string;
  webUrl: string;
  defaultBranch: string;
  canWrite: boolean;
}
interface Ref {
  kind: "branch" | "tag";
  name: string;
  sha: string;
}
interface PipelineRow {
  id: number;
  project_id?: number;
  name?: string | null;
  status: string;
  ref: string;
  sha: string;
  web_url?: unknown;
  updated_at?: string;
  created_at?: string;
}
interface JobRow {
  id: number;
  pipeline_id?: number;
  name: string;
  stage?: string;
  status: string;
}
interface PipelineDetail {
  pipeline: PipelineRow;
  jobs: { items: JobRow[]; partial: boolean };
}
interface ProjectPipelinesApi {
  listGitLabProjectPipelineProjects?: (input: {
    connectionId: string;
    search?: string;
  }) => Promise<{ projects?: Project[]; partial?: boolean }>;
  listGitLabProjectPipelines?: (input: {
    connectionId: string;
    projectId: number;
    ref?: string;
    status?: string;
    updatedAfter?: string;
    updatedBefore?: string;
  }) => Promise<{ items?: PipelineRow[]; partial?: boolean }>;
  getGitLabProjectPipeline?: (input: {
    connectionId: string;
    projectId: number;
    pipelineId: number;
  }) => Promise<PipelineDetail>;
  listGitLabProjectPipelineRefs?: (input: {
    connectionId: string;
    projectId: number;
  }) => Promise<{ refs?: Ref[]; partial?: boolean }>;
  readGitLabProjectJobLog?: (input: {
    connectionId: string;
    projectId: number;
    pipelineId: number;
    jobId: number;
  }) => Promise<{ text: string; truncated: boolean }>;
  runGitLabProjectPipeline?: (input: {
    connectionId: string;
    projectId: number;
    ref: string;
    refKind: Ref["kind"];
    expectedSha: string;
  }) => Promise<{ pipeline?: PipelineRow; confirmedSha?: boolean; refreshWarning?: string }>;
  retryGitLabProjectPipeline?: (input: {
    connectionId: string;
    projectId: number;
    pipelineId: number;
    expectedRef: string;
    expectedSha: string;
  }) => Promise<{ pipeline?: PipelineRow; refreshWarning?: string }>;
  cancelGitLabProjectPipeline?: (input: {
    connectionId: string;
    projectId: number;
    pipelineId: number;
    expectedRef: string;
    expectedSha: string;
  }) => Promise<{ pipeline?: PipelineRow; refreshWarning?: string }>;
}
const props = defineProps<{
  connections: Array<{
    id: string;
    label?: string;
    enabled?: boolean;
    accessDenied?: boolean;
    connectionScopeRevision?: number;
    hostUrl?: string;
    tokenRef?: string;
    projectFilters?: string[];
  }>;
}>();
const appStore = useAppStore();
const connections = computed(() =>
  props.connections.filter((connection) => connection.enabled !== false && connection.accessDenied !== true),
);
const connectionOptions = computed(() =>
  connections.value.map((connection) => ({ value: connection.id, label: connection.label || connection.id })),
);
const connectionId = ref(connectionOptions.value[0]?.value || "");
const selectedConnection = computed(() => connections.value.find((connection) => connection.id === connectionId.value));
const accountScope = computed(() =>
  JSON.stringify([
    appStore.myActiveProfileId || "default",
    selectedConnection.value?.id,
    selectedConnection.value?.connectionScopeRevision,
    selectedConnection.value?.hostUrl,
    selectedConnection.value?.tokenRef,
    selectedConnection.value?.projectFilters,
  ]),
);
const projectSearch = ref("");
const projects = ref<Project[]>([]);
const projectId = ref("");
const selectedProject = computed(() => projects.value.find((project) => String(project.id) === projectId.value));
const projectOptions = computed(() =>
  projects.value.map((project) => ({
    value: String(project.id),
    label: `${project.fullName}${project.canWrite ? "" : " · read only"}`,
  })),
);
const projectSearchPrevious = ref("");
const projectsPartial = ref(false);
const pipelines = ref<PipelineRow[]>();
const pipelinesPartial = ref(false);
const detail = ref<PipelineDetail>();
const selectedPipeline = ref<PipelineRow>();
const refs = ref<Ref[]>([]);
const refsPartial = ref(false);
const refKey = ref("");
const activeLog = ref<{
  pipelineId: number;
  jobId: number;
  name: string;
  result?: { text: string; truncated: boolean };
}>();
const loadingProjects = ref(false);
const loadingPipelines = ref(false);
const loadingDetail = ref(false);
const loadingRefs = ref(false);
const logLoading = ref(false);
const busyAction = ref(false);
const locked = computed(
  () =>
    loadingProjects.value ||
    loadingPipelines.value ||
    loadingDetail.value ||
    loadingRefs.value ||
    logLoading.value ||
    busyAction.value,
);
const error = ref("");
const logError = ref("");
const actionMessage = ref("");
const actionLine = ref<HTMLElement>();
const refFilter = ref("");
const statusFilter = ref("");
const updatedAfter = ref("");
const updatedBefore = ref("");
const pendingAction = ref<{ kind: "retry" | "cancel"; pipeline: PipelineRow }>();
const pendingRun = ref<Ref>();
const statusOptions = [
  { value: "", label: "All statuses" },
  ...[
    "created",
    "waiting_for_resource",
    "preparing",
    "pending",
    "running",
    "success",
    "failed",
    "canceled",
    "skipped",
    "manual",
    "scheduled",
  ].map((status) => ({ value: status, label: label(status) })),
];
const refOptions = computed(() =>
  refs.value.map((item) => ({
    value: `${item.kind}:${item.name}`,
    label: `${item.kind}: ${item.name} · ${item.sha.slice(0, 8)}`,
  })),
);
const selectedRef = computed(() => refs.value.find((item) => `${item.kind}:${item.name}` === refKey.value));
const canReadJobLog = computed(
  () =>
    Boolean(api().readGitLabProjectJobLog) &&
    (!appStore.isMobileSession() || appStore.payload?.meta?.capabilities?.mobileGitLabProjectJobLogs === true),
);
const canRun = computed(() =>
  Boolean(
    canRunRepositoryActions("mobileCiDispatch") && selectedProject.value?.canWrite && api().runGitLabProjectPipeline,
  ),
);
const canWrite = computed(() =>
  Boolean(canRunRepositoryActions() && selectedProject.value?.canWrite && api().retryGitLabProjectPipeline),
);
const api = () => appStore.getApi() as unknown as ProjectPipelinesApi;
let generation = 0;
watch(
  connectionOptions,
  (options) => {
    if (!options.some((option) => option.value === connectionId.value)) connectionId.value = options[0]?.value || "";
  },
  { immediate: true },
);
watch(
  accountScope,
  () => {
    projects.value = [];
    projectId.value = "";
    projectsPartial.value = false;
    clearProjectData();
  },
  { flush: "sync" },
);
watch(
  projectSearch,
  () => {
    if (projectSearch.value !== projectSearchPrevious.value) {
      projects.value = [];
      projectId.value = "";
      clearProjectData();
    }
  },
  { flush: "sync" },
);
watch(
  projectId,
  () => {
    clearProjectData();
  },
  { flush: "sync" },
);
watch(
  [refFilter, statusFilter, updatedAfter, updatedBefore],
  () => {
    generation++;
    pipelines.value = undefined;
    selectedPipeline.value = undefined;
    detail.value = undefined;
    pendingAction.value = undefined;
    activeLog.value = undefined;
  },
  { flush: "sync" },
);

function clearProjectData() {
  generation++;
  pipelines.value = undefined;
  pipelinesPartial.value = false;
  detail.value = undefined;
  selectedPipeline.value = undefined;
  refs.value = [];
  refKey.value = "";
  refsPartial.value = false;
  activeLog.value = undefined;
  pendingAction.value = undefined;
  pendingRun.value = undefined;
  actionMessage.value = "";
  error.value = "";
  logError.value = "";
}
const notifications = useNotificationStore();
let unmounted = false;
onBeforeUnmount(() => {
  unmounted = true;
  generation++;
});
/** A retry, cancel or start whose view was left, or moved to another project, before it failed. */
function reportHiddenFailure(title: string, message: string, requestGeneration: number): boolean {
  if (!unmounted && requestGeneration === generation) return false;
  notifications.showError(title, message);
  return true;
}
function onError(context: string, value: unknown) {
  const message = userFacingMessage(value);
  rlog("error", `GitLab project pipelines: ${context}`, { error: message });
  return message;
}
async function loadProjects() {
  if (!connectionId.value || locked.value) return;
  loadingProjects.value = true;
  error.value = "";
  projectSearchPrevious.value = projectSearch.value;
  clearProjectData();
  const requestGeneration = generation;
  try {
    const result = await api()?.listGitLabProjectPipelineProjects?.({
      connectionId: connectionId.value,
      ...(projectSearch.value ? { search: projectSearch.value } : {}),
    });
    if (requestGeneration !== generation) return;
    projects.value = result?.projects || [];
    projectsPartial.value = result?.partial === true;
    if (!projects.value.some((project) => String(project.id) === projectId.value)) projectId.value = "";
  } catch (value) {
    error.value = onError("project list failed", value);
  } finally {
    loadingProjects.value = false;
  }
}
async function loadPipelines(force = false) {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!project || !connection || (locked.value && !force)) return;
  loadingPipelines.value = true;
  error.value = "";
  actionMessage.value = "";
  const requestGeneration = generation;
  try {
    const result = await api()?.listGitLabProjectPipelines?.({
      connectionId: connection.id,
      projectId: project.id,
      ...(refFilter.value ? { ref: refFilter.value } : {}),
      ...(statusFilter.value ? { status: statusFilter.value } : {}),
      ...(updatedAfter.value ? { updatedAfter: `${updatedAfter.value}T00:00:00.000Z` } : {}),
      ...(updatedBefore.value ? { updatedBefore: `${updatedBefore.value}T23:59:59.999Z` } : {}),
    });
    if (requestGeneration !== generation) return;
    pipelines.value = result?.items || [];
    pipelinesPartial.value = result?.partial === true;
    detail.value = undefined;
    selectedPipeline.value = undefined;
  } catch (value) {
    if (requestGeneration === generation) error.value = onError("pipeline list failed", value);
  } finally {
    loadingPipelines.value = false;
  }
}
async function loadDetail(pipeline: PipelineRow) {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!project || !connection || locked.value) return;
  if (selectedPipeline.value?.id === pipeline.id) {
    selectedPipeline.value = undefined;
    detail.value = undefined;
    activeLog.value = undefined;
    return;
  }
  selectedPipeline.value = pipeline;
  detail.value = undefined;
  activeLog.value = undefined;
  pendingAction.value = undefined;
  loadingDetail.value = true;
  error.value = "";
  const requestGeneration = generation;
  try {
    const result = await api()?.getGitLabProjectPipeline?.({
      connectionId: connection.id,
      projectId: project.id,
      pipelineId: pipeline.id,
    });
    if (requestGeneration !== generation || selectedPipeline.value?.id !== pipeline.id) return;
    detail.value = result;
    selectedPipeline.value = result?.pipeline || pipeline;
  } catch (value) {
    error.value = onError("pipeline detail failed", value);
  } finally {
    loadingDetail.value = false;
  }
}
async function loadRefs() {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!project || !connection || !canWrite.value || locked.value) return;
  loadingRefs.value = true;
  error.value = "";
  const requestGeneration = generation;
  try {
    const result = await api()?.listGitLabProjectPipelineRefs?.({ connectionId: connection.id, projectId: project.id });
    if (requestGeneration !== generation) return;
    refs.value = result?.refs || [];
    refsPartial.value = result?.partial === true;
    refKey.value = refs.value[0] ? `${refs.value[0].kind}:${refs.value[0].name}` : "";
  } catch (value) {
    error.value = onError("branch and tag list failed", value);
  } finally {
    loadingRefs.value = false;
  }
}
async function loadJobLog(pipeline: PipelineRow, job: JobRow) {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!project || !connection || locked.value || !canReadJobLog.value) return;
  logLoading.value = true;
  logError.value = "";
  activeLog.value = { pipelineId: pipeline.id, jobId: job.id, name: String(job.name || `Job #${job.id}`) };
  const requestGeneration = generation;
  try {
    const result = await api()?.readGitLabProjectJobLog?.({
      connectionId: connection.id,
      projectId: project.id,
      pipelineId: pipeline.id,
      jobId: job.id,
    });
    if (requestGeneration !== generation || selectedProject.value?.id !== project.id) return;
    activeLog.value = { ...activeLog.value!, result };
  } catch (value) {
    logError.value = onError("job log read failed", value);
  } finally {
    logLoading.value = false;
  }
}
function beginAction(kind: "retry" | "cancel", pipeline: PipelineRow) {
  pendingAction.value = { kind, pipeline };
  actionMessage.value = "";
}
async function confirmAction() {
  const action = pendingAction.value;
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!action || !project || !connection || !canWrite.value || busyAction.value) return;
  busyAction.value = true;
  error.value = "";
  actionMessage.value = "";
  const requestGeneration = generation;
  try {
    const method = action.kind === "retry" ? api()?.retryGitLabProjectPipeline : api()?.cancelGitLabProjectPipeline;
    const result = await method?.({
      connectionId: connection.id,
      projectId: project.id,
      pipelineId: action.pipeline.id,
      expectedRef: String(action.pipeline.ref || ""),
      expectedSha: String(action.pipeline.sha || ""),
    });
    if (requestGeneration !== generation || selectedProject.value?.id !== project.id) return;
    actionMessage.value = `${action.kind === "retry" ? "Retry requested" : "Cancellation requested"} for pipeline #${action.pipeline.id}.${result?.refreshWarning ? ` ${result.refreshWarning}` : ""}`;
    pendingAction.value = undefined;
    await loadPipelines(true);
    if (result?.pipeline) actionMessage.value += " GitLab returned the updated pipeline state.";
  } catch (value) {
    let message = onError(`${action.kind} failed`, value);
    const lost = mayHaveBeenCreated(value);
    if (lost) message = "The request may have reached GitLab. Check the pipeline before trying again.";
    if (reportHiddenFailure(`GitLab pipeline #${action.pipeline.id} ${action.kind} failed`, message, requestGeneration))
      return;
    if (lost || message.startsWith("GitLab did not confirm")) {
      pendingAction.value = undefined;
      await loadPipelines(true);
      actionMessage.value = message;
    } else error.value = message;
  } finally {
    busyAction.value = false;
    // The answer sits under the whole list, which a phone has scrolled past.
    await nextTick();
    actionLine.value?.scrollIntoView?.({ block: "nearest" });
  }
}
function beginRun() {
  if (canRun.value && selectedRef.value) pendingRun.value = selectedRef.value;
}
async function confirmRun() {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  const picked = pendingRun.value;
  if (!project || !connection || !picked || !canRun.value || busyAction.value) return;
  busyAction.value = true;
  error.value = "";
  actionMessage.value = "";
  const requestGeneration = generation;
  try {
    const result = await api()?.runGitLabProjectPipeline?.({
      connectionId: connection.id,
      projectId: project.id,
      ref: picked.name,
      refKind: picked.kind,
      expectedSha: picked.sha,
    });
    if (requestGeneration !== generation || selectedProject.value?.id !== project.id) return;
    pendingRun.value = undefined;
    actionMessage.value = `${
      result?.confirmedSha === false
        ? `Pipeline #${result?.pipeline?.id ?? "?"} started, but GitLab reports a different commit than the selected ref. Refresh and inspect it.`
        : `Pipeline #${result?.pipeline?.id ?? "?"} started for ${picked.kind} ${picked.name} at ${picked.sha.slice(0, 8)}.`
    }${result?.refreshWarning ? ` ${result.refreshWarning}` : ""}`;
    await loadPipelines(true);
  } catch (value) {
    let message = onError("pipeline start failed", value);
    const lost = mayHaveBeenCreated(value);
    if (lost) message = "GitLab may have started the pipeline. Check the pipeline list before trying again.";
    if (reportHiddenFailure("GitLab pipeline start failed", message, requestGeneration)) return;
    if (lost || message.startsWith("GitLab did not confirm")) {
      pendingRun.value = undefined;
      await loadPipelines(true);
      actionMessage.value = message;
    } else error.value = message;
  } finally {
    busyAction.value = false;
    await nextTick();
    actionLine.value?.scrollIntoView?.({ block: "nearest" });
  }
}
function tone(status: unknown) {
  const state = String(status || "").toLowerCase();
  return state === "success"
    ? "success"
    : state === "failed"
      ? "failed"
      : ["running", "pending", "created", "preparing", "waiting_for_resource", "scheduled"].includes(state)
        ? "pending"
        : "other";
}
function icon(status: unknown) {
  const value = tone(status);
  return value === "success" ? "✓" : value === "failed" ? "✗" : value === "pending" ? "◷" : "•";
}
function label(status: unknown) {
  return String(status || "unknown").replaceAll("_", " ");
}
function formatDate(value: unknown) {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString();
}
function safeGitLabUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const base = new URL(selectedConnection.value?.hostUrl || "");
    const target = new URL(value);
    const prefix = base.pathname.replace(/\/+$/u, "");
    if (
      !["http:", "https:"].includes(target.protocol) ||
      target.origin !== base.origin ||
      target.username ||
      target.password ||
      (prefix && target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`))
    )
      return "";
    return target.href;
  } catch {
    return "";
  }
}
</script>

<style scoped>
.gitlab-project-pipelines {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 10px 12px;
}
.gitlab-project-pipelines__summary {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  color: var(--text-muted);
  font-size: 12px;
}
.gitlab-project-pipelines__summary strong {
  color: var(--text);
}
.gitlab-project-pipelines__summary .button {
  margin-left: auto;
}
.gitlab-project-pipelines__row > .pipeline-item__name {
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
}
.gitlab-project-pipelines__row > .pipeline-item__name:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.gitlab-project-pipelines__jobs {
  padding: 10px 12px 12px 34px;
  border-top: 1px solid var(--border);
}
.gitlab-project-pipelines__job {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
}
.gitlab-project-pipelines__job strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gitlab-project-pipelines__job small {
  color: var(--text-muted);
}
.gitlab-project-pipelines__job .button {
  margin-left: auto;
}
.gitlab-project-pipelines__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px 10px;
}
.gitlab-project-pipelines__run {
  padding: 12px;
}
.gitlab-project-pipelines__run h3 {
  margin: 0 0 6px;
  font-size: 14px;
}
@media (max-width: 560px), (max-height: 430px) {
  .gitlab-project-pipelines__row {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr) auto;
    gap: 4px 8px;
    align-items: center;
  }
  .gitlab-project-pipelines__row > .pipeline-item__icon {
    grid-column: 1;
    grid-row: 1;
  }
  .gitlab-project-pipelines__row > .pipeline-item__name {
    grid-column: 2;
    grid-row: 1;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    text-align: left;
    white-space: normal;
  }
  .gitlab-project-pipelines__row > .pipeline-item__state-label {
    grid-column: 3;
    grid-row: 1;
  }
  .gitlab-project-pipelines__row > .pipeline-item__time {
    grid-column: 2;
    grid-row: 2;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.3;
  }
  .gitlab-project-pipelines__row > a {
    grid-column: 3;
    grid-row: 2;
    justify-self: end;
  }
}
@media (max-width: 768px) {
  .gitlab-project-pipelines__job {
    flex-wrap: wrap;
    padding: 5px 0;
  }
  .gitlab-project-pipelines__job .button {
    margin-left: 0;
  }
  .gitlab-project-pipelines__jobs {
    padding-left: 10px;
  }
}
</style>
