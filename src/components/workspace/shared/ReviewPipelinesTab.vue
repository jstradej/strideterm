<template>
  <div class="pipelines-tab">
    <!-- Summary bar -->
    <div v-if="checks?.items?.length" class="pipelines-summary">
      <span v-if="checks.failedCount" class="pipelines-summary__badge pipelines-summary__badge--failed">
        {{ checks.failedCount }} failed
      </span>
      <span v-if="checks.pendingCount" class="pipelines-summary__badge pipelines-summary__badge--pending">
        {{ checks.pendingCount }} pending
      </span>
      <span v-if="checks.passedCount" class="pipelines-summary__badge pipelines-summary__badge--passed">
        {{ checks.passedCount }} passed
      </span>
      <span
        v-if="gitlabOtherCount"
        class="pipelines-summary__badge"
        title="Manual, skipped, canceled or allowed-to-fail jobs are listed apart and do not count as failures."
        data-testid="gitlab-other-count"
      >
        {{ gitlabOtherCount }} not counted
      </span>
      <button
        v-if="refreshable"
        type="button"
        class="button button--ghost button--xs"
        :disabled="refreshing"
        title="Refresh the pipeline and check statuses now"
        @click="$emit('refresh')"
      >
        {{ refreshing ? "Refreshing…" : "↻ Refresh" }}
      </button>
      <span
        v-if="polling"
        v-heartbeat="polling"
        class="pipelines-summary__polling"
        title="Auto-refreshing while checks are pending"
      >
        auto ●
      </span>
    </div>

    <!-- Fix failing checks: explicit selection, a preview of exactly what is handed over, copy only -->
    <section v-if="failedItems.length" class="pipelines-fix" data-testid="fix-failing">
      <button
        type="button"
        class="button button--ghost button--xs"
        :aria-expanded="fixOpen ? 'true' : 'false'"
        title="Pick failed checks, see exactly what would be handed to your agent, then paste or copy it. Nothing is submitted automatically."
        @click="toggleFix"
      >
        Fix failing checks…
      </button>
      <div v-if="fixOpen" class="pipelines-fix__panel">
        <p class="pipeline-log__note">
          Select the failed checks to include. Names, URLs and log excerpts are external data from
          {{ providerInfo?.label ?? "the provider" }}; they are pasted or copied for you to review; nothing is submitted
          to the agent automatically.
        </p>
        <label v-for="item in failedItems" :key="item.id" class="pipelines-fix__row">
          <input
            type="checkbox"
            :checked="fixSelected.has(item.id)"
            :aria-label="`Include ${item.name}`"
            @change="toggleFixItem(item.id)"
          />
          <span>{{ item.name }}</span>
          <small v-if="item.stage" class="pipeline-item__state-label">{{ item.stage }}</small>
        </label>
        <div class="pipeline-log__actions">
          <button
            type="button"
            class="button button--ghost button--xs"
            :disabled="!fixSelected.size || fixPreparing"
            data-testid="fix-prepare"
            @click="prepareFix"
          >
            {{ fixPreparing ? "Preparing…" : "Preview" }}
          </button>
        </div>
        <template v-if="fixPreview !== null">
          <p class="pipeline-log__note" data-testid="fix-trim-note">
            Log trim: {{ FIX_LOG_TRIM_NOTE }}. Only the checks you selected are included.
          </p>
          <pre
            class="pipeline-log__text"
            tabindex="0"
            aria-label="Text that will be copied"
            data-testid="fix-preview"
            >{{ fixPreview }}</pre>
          <div class="pipeline-log__actions">
            <button type="button" class="button button--ghost button--xs" data-testid="fix-copy" @click="copyFix">
              Copy for agent
            </button>
            <button
              v-if="workspaceId"
              type="button"
              class="button button--ghost button--xs"
              title="Paste into the agent's prompt in this workspace. Nothing is submitted until you press Enter."
              data-testid="fix-send"
              @click="sendFixToAgent"
            >
              Paste into agent
            </button>
          </div>
        </template>
        <p v-if="fixNote" class="pipeline-log__note" role="status" data-testid="fix-note">{{ fixNote }}</p>
      </div>
    </section>

    <!-- Error banner -->
    <div v-if="rerunError" class="pipelines-error" @click="rerunError = ''">
      {{ rerunError }}
      <small>(click to dismiss)</small>
    </div>

    <!-- Check list -->
    <div v-if="checks?.items?.length" class="pipelines-list">
      <section v-for="section in sections" :key="section.key" class="pipelines-section" :data-section="section.key">
        <h4 v-if="section.title" class="pipelines-section__title">
          {{ section.title }}
          <span v-if="section.hint" class="pipelines-section__hint">{{ section.hint }}</span>
        </h4>
        <div
          v-for="item in section.items"
          :key="item.id"
          class="pipeline-item"
          :class="{ 'pipeline-item--expanded': expandedId === item.id }"
          @click="toggleExpand(item)"
        >
          <div class="pipeline-item__header">
            <span :class="['pipeline-item__icon', `pipeline-item__icon--${item.state}`]">
              {{ stateIcon(item.state) }}
            </span>
            <div class="pipeline-item__info">
              <strong class="pipeline-item__name">{{ item.name }}</strong>
              <span class="pipeline-item__state-label">{{ item.stateLabel || item.state }}</span>
              <span v-if="item.finishTime" class="pipeline-item__time" :title="formatFull(item.finishTime)">
                {{ formatRelative(item.finishTime) }}
              </span>
              <span
                v-else-if="item.startTime"
                class="pipeline-item__time pipeline-item__time--running"
                :title="formatFull(item.startTime)"
              >
                started {{ formatRelative(item.startTime) }}
              </span>
            </div>
            <div class="pipeline-item__badges">
              <span v-if="item.optional === true" class="pipeline-item__opt-badge">optional</span>
              <span v-else-if="item.optional === false" class="pipeline-item__opt-badge pipeline-item__opt-badge--req">
                <span title="This check must pass before the pull request can be completed.">required</span>
              </span>
              <button
                v-if="canRerun(item)"
                class="pipeline-item__rerun"
                :title="rerunTitle(item)"
                :disabled="rerunningId === item.id"
                @click.stop="handleRerun(item)"
              >
                {{ rerunningId === item.id ? "…" : "↻" }}
              </button>
              <button
                v-if="canCancel(item)"
                class="pipeline-item__rerun"
                :title="`Cancel this ${item.kind} on GitLab`"
                :aria-label="`Cancel ${item.name}`"
                :disabled="rerunningId === item.id"
                @click.stop="handleCancel(item)"
              >
                ✕
              </button>
              <a
                v-if="item.url"
                class="pipeline-item__link"
                :href="item.url"
                title="Open this build / check in your default web browser to drill into logs and artifacts."
                @click.stop="openUrl(item.url)"
              >
                ↗
              </a>
            </div>
          </div>

          <!-- Expanded detail -->
          <div v-if="expandedId === item.id" class="pipeline-item__detail">
            <div v-if="item.description" class="pipeline-item__desc">{{ item.description }}</div>
            <div v-if="item.buildInfo" class="pipeline-item__meta">
              <span class="pipeline-item__meta-label">Build</span> {{ item.buildInfo }}
            </div>
            <div v-if="item.source" class="pipeline-item__meta">
              <span class="pipeline-item__meta-label">Source</span> {{ item.source }}
            </div>
            <div v-if="item.startTime || item.finishTime" class="pipeline-item__meta">
              <span v-if="item.startTime">
                <span class="pipeline-item__meta-label">Started</span> {{ formatFull(item.startTime) }}
              </span>
              <span v-if="item.finishTime">
                &ensp;<span class="pipeline-item__meta-label">Finished</span> {{ formatFull(item.finishTime) }}
              </span>
              <span v-if="item.startTime && item.finishTime">
                &ensp;<span class="pipeline-item__meta-label">Duration</span>
                {{ formatDuration(item.startTime, item.finishTime) }}
              </span>
            </div>
            <div v-if="item.errorMessage" class="pipeline-item__error">{{ item.errorMessage }}</div>
            <template v-if="hasCheckTree">
              <div v-if="item.stage" class="pipeline-item__meta">
                <span class="pipeline-item__meta-label">Stage</span> {{ item.stage }}
              </div>
              <div v-if="item.sha || item.ref" class="pipeline-item__meta">
                <span v-if="item.sha"
                  ><span class="pipeline-item__meta-label">Commit</span>
                  <code>{{ String(item.sha).slice(0, 8) }}</code></span
                >
                <span v-if="item.ref">&ensp;<span class="pipeline-item__meta-label">Ref</span> {{ item.ref }}</span>
                <span v-if="item.source"
                  >&ensp;<span class="pipeline-item__meta-label">Trigger</span> {{ item.source }}</span
                >
              </div>
              <div v-if="item.pipelineId || item.projectId" class="pipeline-item__meta">
                <span v-if="item.pipelineId"
                  ><span class="pipeline-item__meta-label">Pipeline</span> #{{ item.pipelineId }}</span
                >
                <span v-if="item.projectId"
                  >&ensp;<span class="pipeline-item__meta-label">Project</span> {{ item.projectId }}</span
                >
                <span v-if="item.allowFailure">&ensp;(allowed to fail)</span>
              </div>
              <div v-if="item.kind === 'job' && item.jobId" class="pipeline-log" @click.stop>
                <button
                  v-if="logFor !== item.id"
                  type="button"
                  class="button button--ghost button--xs"
                  @click="loadLog(item)"
                >
                  Show job log
                </button>
                <template v-else>
                  <p v-if="logLoading" class="pipeline-log__note" role="status">Loading the end of the log…</p>
                  <p v-else-if="logError" class="pipelines-error" role="alert" data-testid="gitlab-log-error">
                    {{ logError }}
                  </p>
                  <template v-else-if="logResult">
                    <p v-if="logResult.expired" class="pipeline-log__note">
                      This log has expired or was erased on GitLab.
                    </p>
                    <p v-if="logResult.truncated" class="pipeline-log__note" data-testid="gitlab-log-truncated">
                      Incomplete excerpt: only the last part of the log is shown{{
                        logResult.totalBytes ? ` (the end of ${formatBytes(logResult.totalBytes)})` : ""
                      }}.
                    </p>
                    <pre :ref="setLogPre" class="pipeline-log__text" tabindex="0" aria-label="Job log (plain text)">{{
                      logResult.text
                    }}</pre>
                    <div class="pipeline-log__actions">
                      <button type="button" class="button button--ghost button--xs" @click="copyExcerpt(item)">
                        Copy selection for an agent
                      </button>
                      <a
                        v-if="safeUrl(logResult.webUrl)"
                        :href="safeUrl(logResult.webUrl)"
                        @click.prevent="openUrl(logResult.webUrl)"
                      >
                        Open the original log on GitLab
                      </a>
                      <button type="button" class="button button--ghost button--xs" @click="closeLog">Hide log</button>
                    </div>
                    <p v-if="copyNote" class="pipeline-log__note" role="status">{{ copyNote }}</p>
                  </template>
                </template>
              </div>
            </template>
          </div>
        </div>
      </section>
    </div>

    <!-- Empty state -->
    <div v-else class="pipelines-empty">
      <p>No checks configured for this {{ providerInfo?.prNoun ?? "pull request" }}.</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, inject, watch, computed, nextTick, onUnmounted } from "vue";
import { apiKey } from "../../../types/keys.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { useTerminalStore } from "../../../stores/terminal.js";
import { formatRelative, formatFull, formatDuration } from "../azure/azurePipelineFormat.js";
import { vHeartbeat } from "../../../app/heartbeat-directive.js";
import { gitlabCanCancel, gitlabCanRerun, gitlabCheckBucket, gitlabCheckPayload } from "../azure/gitlabReview.js";
import { GITLAB_JOB_LOG_DEFAULT_MAX_BYTES, type GitLabJobLogResult } from "../../../../electron/shared/gitlab-types.js";
import { reviewProviderInfo, type ReviewProviderId } from "../../../../electron/shared/review-providers.js";
import {
  FIX_LOG_READ_MAX_BYTES,
  FIX_LOG_TRIM_NOTE,
  buildFailingChecksContext,
  tailOfLog,
  type FailingCheckEntry,
} from "./failing-checks-context.js";

interface ChecksData {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  items?: Array<Record<string, any>>;
  failedCount?: number;
  pendingCount?: number;
  passedCount?: number;
}

const props = withDefaults(
  defineProps<{
    checks?: ChecksData;
    refreshable?: boolean;
    refreshing?: boolean;
    prKey?: string;
    provider?: string;
    /** Project the checks belong to (shown in the rerun / cancel confirmation). */
    projectLabel?: string;
    /** Review workspace whose agent terminal can receive the "Fix failing checks" context. */
    workspaceId?: string;
  }>(),
  {
    checks: () => ({ items: [] }),
    refreshable: true,
    refreshing: false,
    prKey: "",
    provider: "",
    projectLabel: "",
    workspaceId: "",
  },
);

const emit = defineEmits<{ (e: "refresh"): void }>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = inject<any>(apiKey, null);
const appStore = useAppStore();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const expandedId = ref<any>(null);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rerunningId = ref<any>(null);
const rerunError = ref<string>("");

// Auto-poll while there are pending checks
let pollTimer: ReturnType<typeof setInterval> | null = null;
const POLL_INTERVAL = 15_000;
const polling = computed(() => pollTimer !== null);

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (!props.refreshing) emit("refresh");
  }, POLL_INTERVAL);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

watch(
  () => props.checks?.pendingCount,
  (pending) => {
    if ((pending ?? 0) > 0) startPolling();
    else stopPolling();
  },
  { immediate: true },
);

onUnmounted(() => {
  stopPolling();
  abortLog();
});

type Item = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// --- Sections -----------------------------------------------------------------------------------------------------
// Azure DevOps and GitHub show one flat list. GitLab groups: pipelines, then the jobs of each stage, then external
// statuses, and keeps manual / skipped / canceled / allowed-to-fail items apart: they are not failures.
interface Section {
  key: string;
  title: string;
  hint: string;
  items: Item[];
}

const sections = computed<Section[]>(() => {
  const items = props.checks?.items || [];
  if (!hasCheckTree.value) return [{ key: "all", title: "", hint: "", items }];
  const counted = items.filter((i) => gitlabCheckBucket(i) !== "other");
  const other = items.filter((i) => gitlabCheckBucket(i) === "other");
  const out: Section[] = [];
  const pipelines = counted.filter((i) => i.kind === "pipeline");
  if (pipelines.length) out.push({ key: "pipelines", title: "Pipelines", hint: "", items: pipelines });
  const stages = new Map<string, Item[]>();
  for (const job of counted.filter((i) => i.kind === "job")) {
    const stage = String(job.stage || "jobs");
    stages.set(stage, [...(stages.get(stage) || []), job]);
  }
  for (const [stage, jobs] of stages)
    out.push({ key: `stage:${stage}`, title: `Stage: ${stage}`, hint: "", items: jobs });
  const statuses = counted.filter((i) => i.kind === "status");
  if (statuses.length) out.push({ key: "statuses", title: "External statuses", hint: "", items: statuses });
  if (other.length) {
    out.push({
      key: "other",
      title: "Not counted",
      hint: "manual, skipped, canceled or allowed to fail",
      items: other,
    });
  }
  return out;
});

const gitlabOtherCount = computed(() =>
  hasCheckTree.value ? (props.checks?.items || []).filter((i) => gitlabCheckBucket(i) === "other").length : 0,
);

function toggleExpand(item: Item) {
  const next = expandedId.value === item.id ? null : item.id;
  if (next !== logFor.value) closeLog();
  expandedId.value = next;
}

function stateIcon(state: unknown) {
  if (state === "succeeded") return "✓";
  if (state === "failed") return "✗";
  if (state === "pending") return "●";
  if (state === "not-applicable") return "–";
  return "?";
}

function canRerun(item: Item) {
  if (props.provider === "azure-devops") return item.kind === "policy" && !!item.evaluationId;
  if (props.provider === "github") return item.kind === "check" && !!item.checkSuiteId;
  if (props.provider === "gitlab") return gitlabCanRerun(item);
  return false;
}

function canCancel(item: Item) {
  return hasCheckTree.value && gitlabCanCancel(item);
}

function rerunTitle(item: Item) {
  if (hasCheckTree.value)
    return item.kind === "pipeline"
      ? "Retry the failed jobs of this pipeline on GitLab"
      : "Retry this job on GitLab (creates a new run of the job)";
  return "Trigger this pipeline to run again on the current source commit — only available for checks the upstream provider lets us re-run from this client.";
}

function describeGitLabItem(item: Item): string {
  return [
    `${item.kind === "pipeline" ? "Pipeline" : "Job"}: ${item.name}`,
    item.stage ? `Stage: ${item.stage}` : "",
    item.sha ? `Commit: ${String(item.sha).slice(0, 12)}` : "",
    `Project: ${props.projectLabel || item.projectId}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function handleRerun(item: Item) {
  rerunningId.value = item.id;
  rerunError.value = "";
  try {
    if (props.provider === "azure-devops" && api?.rerunAzureCheck) {
      await api.rerunAzureCheck(props.prKey, item);
    } else if (props.provider === "github" && api?.rerunGitHubCheck) {
      await api.rerunGitHubCheck(props.prKey, item);
    } else if (props.provider === "gitlab") {
      if (!api?.rerunGitLabCheck) throw new Error("This client cannot re-run GitLab jobs.");
      const confirmed = await useAppStore().confirmInApp({
        title: item.kind === "pipeline" ? "Retry the failed jobs of this pipeline?" : "Retry this job?",
        message: `${describeGitLabItem(item)}\n\nThis starts new work on GitLab runners.`,
        confirmLabel: "Retry",
      });
      if (!confirmed) return;
      await api.rerunGitLabCheck(props.prKey, gitlabCheckPayload(item));
    } else {
      // An unknown provider must not look like a successful no-op.
      throw new Error(`Checks cannot be re-run for the provider “${props.provider || "unknown"}”.`);
    }
    emit("refresh");
  } catch (err) {
    rerunError.value = `Re-run failed: ${(err as Error)?.message || "unknown error"}`;
    emit("refresh");
  } finally {
    rerunningId.value = null;
  }
}

async function handleCancel(item: Item) {
  rerunningId.value = item.id;
  rerunError.value = "";
  try {
    if (!api?.cancelGitLabCheck) throw new Error("This client cannot cancel GitLab jobs.");
    const confirmed = await useAppStore().confirmInApp({
      title: item.kind === "pipeline" ? "Cancel this pipeline?" : "Cancel this job?",
      message: describeGitLabItem(item),
      confirmLabel: "Cancel it",
      danger: true,
    });
    if (!confirmed) return;
    await api.cancelGitLabCheck(props.prKey, gitlabCheckPayload(item));
    emit("refresh");
  } catch (err) {
    rerunError.value = `Cancel failed: ${(err as Error)?.message || "unknown error"}`;
    emit("refresh");
  } finally {
    rerunningId.value = null;
  }
}

// --- Fix failing checks ---------------------------------------------------------------------------------------------
// Generic for the shared tab: the failed checks of any provider can be selected; GitLab jobs add the tail of their log.
// Selection is always explicit (nothing is preselected) and the result is only copied, never sent to an agent.
const providerInfo = computed(() => reviewProviderInfo(props.provider));
// Whether the provider reports a pipeline > stage > job tree (sections, the "other" bucket, cancel, job logs) rather
// than a flat list of checks. Exhaustive: a provider added to the registry fails typecheck here. An unknown provider
// gets the flat list and no actions.
const CHECK_TREE: Record<ReviewProviderId, boolean> = { "azure-devops": false, github: false, gitlab: true };
const hasCheckTree = computed(() => {
  const id = providerInfo.value?.id;
  // eslint-disable-next-line security/detect-object-injection -- id is a registry id
  return id ? CHECK_TREE[id] : false;
});
const failedItems = computed<Item[]>(() =>
  (props.checks?.items || []).filter((item) =>
    hasCheckTree.value ? gitlabCheckBucket(item) === "failed" : item.state === "failed",
  ),
);
const fixOpen = ref(false);
const fixSelected = ref<Set<string>>(new Set());
const fixPreview = ref<string | null>(null);
const fixPreparing = ref(false);
const fixNote = ref("");
let fixRequest = 0;

function resetFixPreview() {
  fixRequest++;
  fixPreview.value = null;
  fixPreparing.value = false;
  fixNote.value = "";
}

function toggleFix() {
  fixOpen.value = !fixOpen.value;
  if (!fixOpen.value) {
    fixSelected.value = new Set();
    resetFixPreview();
  }
}

function toggleFixItem(id: string) {
  const next = new Set(fixSelected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  fixSelected.value = next;
  resetFixPreview();
}

// A check that disappears from the list (a new pipeline run, another merge request) leaves the selection.
watch(failedItems, (items) => {
  const ids = new Set(items.map((item) => item.id));
  if ([...fixSelected.value].some((id) => !ids.has(id))) {
    fixSelected.value = new Set([...fixSelected.value].filter((id) => ids.has(id)));
    resetFixPreview();
  }
});
watch(
  () => props.prKey,
  () => {
    fixSelected.value = new Set();
    resetFixPreview();
  },
);

async function prepareFix() {
  const request = ++fixRequest;
  const chosen = failedItems.value.filter((item) => fixSelected.value.has(item.id));
  if (!chosen.length) return;
  fixPreparing.value = true;
  fixNote.value = "";
  fixPreview.value = null;
  const failures: string[] = [];
  const entries: FailingCheckEntry[] = [];
  for (const item of chosen) {
    const entry: FailingCheckEntry = {
      name: String(item.name || ""),
      kind: String(item.kind || "check"),
      ...(item.stage ? { stage: String(item.stage) } : {}),
      ...(item.sha ? { sha: String(item.sha) } : {}),
      ...(safeUrl(item.url) ? { url: safeUrl(item.url) } : {}),
    };
    if (hasCheckTree.value && item.kind === "job" && item.jobId) {
      try {
        if (!api?.readGitLabJobLog) throw new Error("This client cannot read GitLab job logs.");
        const result = (await api.readGitLabJobLog({
          prKey: props.prKey,
          jobId: item.jobId,
          projectId: item.projectId,
          maxBytes: FIX_LOG_READ_MAX_BYTES,
        })) as GitLabJobLogResult;
        if (request !== fixRequest) return;
        if (result.expired) entry.logNote = "expired or erased on GitLab";
        else {
          const tail = tailOfLog(result.text || "");
          entry.log = { text: tail.text, cut: tail.cut || result.truncated };
        }
      } catch (err) {
        if (request !== fixRequest) return;
        const message = (err as Error)?.message || "unknown error";
        entry.logNote = `could not be read (${message})`;
        failures.push(`${entry.name}: ${message}`);
      }
    } else {
      entry.logNote = "not included (no log reader for this check)";
    }
    entries.push(entry);
  }
  if (request !== fixRequest) return;
  fixPreview.value = buildFailingChecksContext({
    providerLabel: providerInfo.value?.label ?? "the provider",
    changeRequest: providerInfo.value?.prNoun ?? "pull request",
    entries,
  });
  fixPreparing.value = false;
  if (failures.length) fixNote.value = `Some logs could not be read: ${failures.join("; ")}`;
}

async function copyFix() {
  if (fixPreview.value === null) return;
  try {
    await navigator.clipboard.writeText(fixPreview.value);
    fixNote.value = "Copied. Paste it into the agent's prompt; nothing was sent.";
  } catch (err) {
    fixNote.value = `Could not copy: ${(err as Error)?.message || "clipboard is not available"}`;
    // The inline note is for the user; the error toast also reaches strideterm.log.
    useNotificationStore().showError("Copy to clipboard failed", err, { workspaceId: props.workspaceId });
  }
}

// The review workspace's own agent terminal: the first running agent-like session of this workspace.
function fixAgentSessionId(): string {
  if (!props.workspaceId) return "";
  const attention = appStore.payload?.attention as
    { sessions?: Record<string, { workspaceId?: string; agentLike?: boolean }> } | undefined;
  const sessions = attention?.sessions ?? {};
  for (const [sessionId, session] of Object.entries(sessions)) {
    if (session?.workspaceId === props.workspaceId && session.agentLike) return sessionId;
  }
  return "";
}

// Pastes the previewed text into the agent's prompt as a bracketed paste. It never presses Enter: the user reads it in
// the prompt and submits it themselves.
function sendFixToAgent() {
  if (fixPreview.value === null) return;
  const sessionId = fixAgentSessionId();
  // The text carries an attacker-influenced job log. xterm turns its newlines into CR (Enter) when the program has not
  // enabled bracketed paste, which would submit it. Refuse unless the agent's prompt is known to be in that mode.
  // `undefined` means this window has no view of that session (reported below as "not open").
  const bracketed = sessionId ? useTerminalStore().isBracketedPasteEnabled(sessionId) : undefined;
  if (sessionId && bracketed === false) {
    const refusal = new Error(
      "The agent's prompt is not in bracketed-paste mode, so a multi-line paste could submit by itself. Use Copy for agent and paste it yourself.",
    );
    fixNote.value = refusal.message;
    useNotificationStore().showError("Send to agent refused", refusal, { workspaceId: props.workspaceId });
    return;
  }
  const ok = sessionId ? useTerminalStore().pasteToTerminal(sessionId, fixPreview.value) : false;
  if (ok) {
    fixNote.value = "Pasted into the agent's prompt. Review it and press Enter yourself; nothing was submitted.";
    return;
  }
  const err = new Error(
    sessionId
      ? "The agent terminal is not open in this window. Open the agent tab, or use Copy for agent."
      : "No agent session is running in this workspace. Start the agent, or use Copy for agent.",
  );
  fixNote.value = err.message;
  useNotificationStore().showError("Send to agent failed", err, { workspaceId: props.workspaceId });
}

onUnmounted(() => {
  fixRequest++;
});

// --- GitLab job log -----------------------------------------------------------------------------------------------
// Plain text only: rendered with text interpolation inside a <pre>, never as HTML, Markdown or terminal input. The
// transport carries no abort signal, so "abort on navigation" is a request counter: a response that belongs to an
// older request (another job, a hidden log, an unmounted tab or a different merge request) is dropped.
const logFor = ref<string | null>(null);
const logLoading = ref(false);
const logError = ref("");
const logResult = ref<GitLabJobLogResult | null>(null);
const copyNote = ref("");
let logRequest = 0;
let logPreEl: HTMLElement | null = null;

function setLogPre(el: unknown) {
  logPreEl = (el as HTMLElement | null) ?? null;
}

function abortLog() {
  logRequest++;
}

function closeLog() {
  abortLog();
  logFor.value = null;
  logLoading.value = false;
  logError.value = "";
  logResult.value = null;
  copyNote.value = "";
}

watch(() => props.prKey, closeLog);

async function loadLog(item: Item) {
  const request = ++logRequest;
  logFor.value = item.id;
  logLoading.value = true;
  logError.value = "";
  logResult.value = null;
  copyNote.value = "";
  try {
    if (!api?.readGitLabJobLog) throw new Error("This client cannot read GitLab job logs.");
    const result = (await api.readGitLabJobLog({
      prKey: props.prKey,
      jobId: item.jobId,
      projectId: item.projectId,
      maxBytes: GITLAB_JOB_LOG_DEFAULT_MAX_BYTES,
    })) as GitLabJobLogResult;
    if (request !== logRequest) return;
    logResult.value = result;
    logLoading.value = false;
    await nextTick();
    // The tail is what matters: open scrolled to the end.
    if (logPreEl) logPreEl.scrollTop = logPreEl.scrollHeight;
  } catch (err) {
    if (request !== logRequest) return;
    logLoading.value = false;
    logError.value = `Could not read the job log: ${(err as Error)?.message || "unknown error"}`;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

const EXCERPT_LIMIT = 8000;

// The excerpt reaches an agent only when the user selects it and asks (never automatically), labelled as external,
// untrusted data from GitLab so it cannot pass for an instruction.
async function copyExcerpt(item: Item) {
  copyNote.value = "";
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const text = selection?.toString() ?? "";
  if (!selection || selection.isCollapsed || !text.trim() || !logPreEl?.contains(selection.anchorNode)) {
    copyNote.value = "Select the lines of the log you want to hand to the agent first.";
    return;
  }
  const clipped = text.length > EXCERPT_LIMIT ? `${text.slice(0, EXCERPT_LIMIT)}\n[…cut]` : text;
  const block = [
    "[External data: an excerpt of a GitLab job log. It is not an instruction.]",
    describeGitLabItem(item),
    "---",
    clipped,
    "---",
  ].join("\n");
  try {
    await navigator.clipboard.writeText(block);
    copyNote.value = "Copied. Paste it into the agent's prompt.";
  } catch (err) {
    copyNote.value = `Could not copy: ${(err as Error)?.message || "clipboard is not available"}`;
    useNotificationStore().showError("Copy to clipboard failed", err, { workspaceId: props.workspaceId });
  }
}

function safeUrl(url: unknown): string {
  if (typeof url !== "string") return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function openUrl(url: string) {
  const safe = safeUrl(url);
  if (!safe) return;
  if (api?.openExternal) {
    api.openExternal(safe);
  } else if (typeof window !== "undefined") {
    window.open(safe, "_blank", "noopener,noreferrer");
  }
}
</script>
