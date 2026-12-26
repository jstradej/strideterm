<template>
  <div class="dialog agent-handoff" role="dialog" aria-modal="true" :aria-label="headline">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">Agent handoff</p>
        <h2>{{ headline }}</h2>
      </div>
      <button v-if="view === 'form'" type="button" class="button button--ghost" @click="emit('cancel')">Close</button>
    </div>

    <div v-if="view === 'progress'" class="form">
      <ul class="agent-handoff__list" aria-live="polite">
        <li v-for="row in progress" :key="row.sessionId" class="agent-handoff__run">
          <p v-if="progress.length === 1" class="agent-handoff__note">From {{ row.title }}</p>
          <strong v-else>{{ row.title }}</strong>
          <p class="agent-handoff__result" :class="{ 'agent-handoff__error': row.failed }">{{ row.text }}</p>
          <p v-for="detail in row.details" :key="detail" class="agent-handoff__note">{{ detail }}</p>
          <button
            v-if="row.canSkip"
            type="button"
            class="button button--ghost agent-handoff__skip"
            :disabled="skipping === row.sessionId"
            title="Go on with the saved state only, without the agent's summary."
            @click="skip(row.sessionId)"
          >
            Don't wait
          </button>
          <button
            v-if="row.target && progress.length > 1"
            type="button"
            class="button button--ghost agent-handoff__open"
            :disabled="opening"
            @click="openTarget(row)"
          >
            Open the {{ row.target.agent }} tab
          </button>
          <div v-if="row.files" class="agent-handoff__files">
            <button ref="copyButtons" type="button" class="button agent-handoff__copy" @click="copyMessage(row)">
              {{ copied === row.sessionId ? "Copied" : "Copy message for an agent" }}
            </button>
            <button
              v-if="row.files.path"
              type="button"
              class="button button--ghost agent-handoff__file"
              :disabled="opening"
              @click="openFile(row)"
            >
              Open {{ row.files.name }}
            </button>
          </div>
          <p v-if="row.error" class="agent-handoff__error" role="alert">{{ row.error }}</p>
        </li>
      </ul>
      <p v-if="progress.some((row) => !row.done)" class="agent-handoff__note" data-testid="handoff-running-note">
        You can close this dialog. The handoff goes on, and Alerts say how it ended.
      </p>
      <footer class="dialog__footer dialog__footer--end">
        <button type="button" class="button button--ghost" @click="emit('cancel')">Close</button>
        <button
          v-if="onlyTarget?.target"
          ref="openButton"
          type="button"
          class="button agent-handoff__open"
          :disabled="opening"
          @click="openTarget(onlyTarget)"
        >
          Open the {{ onlyTarget.target.agent }} tab
        </button>
      </footer>
    </div>

    <form v-else class="form" @submit.prevent="submit">
      <fieldset class="agent-handoff__group">
        <legend>{{ sources.length > 1 ? "Tabs to hand over" : "Tab to hand over" }}</legend>
        <div v-for="source in sources" :key="source.sessionId" class="agent-handoff__source">
          <label class="agent-handoff__choice">
            <input
              v-if="sources.length > 1"
              v-model="source.checked"
              type="checkbox"
              :disabled="busy || Boolean(unavailable(source))"
            />
            <span class="agent-handoff__choice-text">{{ source.title }}</span>
          </label>
          <p v-if="unavailable(source)" class="agent-handoff__note">{{ unavailable(source) }}</p>
          <p v-else-if="!source.options" class="agent-handoff__note">Checking this tab…</p>
          <p v-if="source.error" class="agent-handoff__error" role="alert">{{ source.error }}</p>
          <p v-if="snapshotOf(source.sessionId)" class="agent-handoff__note" data-testid="handoff-snapshot-note">
            A snapshot was already saved automatically in {{ snapshotOf(source.sessionId) }}, in the folder of this tab.
          </p>
        </div>
      </fieldset>

      <p v-for="limit in limits" :key="limit.id" class="agent-handoff__note" data-testid="handoff-limit">
        {{ limitHeadline(limit) }}. {{ limitTimes(limit) }}
      </p>

      <fieldset class="agent-handoff__group" :disabled="busy">
        <legend>Hand over to</legend>
        <label class="agent-handoff__choice">
          <input v-model="targetKind" type="radio" value="new-tab" :disabled="!installed.length" />
          <span class="agent-handoff__choice-text">A new tab</span>
        </label>
        <p v-if="!loading && !installed.length" class="agent-handoff__note">
          No installed agent with a tab template was found.
        </p>
        <CustomSelect
          v-if="targetKind === 'new-tab' && installed.length"
          :model-value="provider"
          aria-label="Agent for the new tab"
          placeholder="Choose an agent"
          :options="providerOptions"
          @update:model-value="chosenProvider = String($event) as AgentCliProvider"
        />
        <div v-if="targetKind === 'new-tab' && provider" class="agent-handoff__launch">
          <label>
            <span>Model</span>
            <ModelCombobox
              v-model="model"
              :options="modelOptions"
              :disabled="busy"
              empty-label="Template default"
              aria-label="Model"
            />
          </label>
          <label v-if="effortOptions.length">
            <span>Effort</span>
            <CustomSelect
              v-model="effort"
              :options="[{ value: '', label: 'Template default' }, ...effortOptions]"
              :disabled="busy"
              aria-label="Effort"
            />
          </label>
        </div>
        <template v-if="sources.length === 1">
          <label class="agent-handoff__choice">
            <input v-model="targetKind" type="radio" value="open-tab" :disabled="!openTabs.length" />
            <span class="agent-handoff__choice-text">An open agent tab</span>
          </label>
          <CustomSelect
            v-if="targetKind === 'open-tab' && openTabs.length"
            :model-value="openTabId"
            aria-label="Open agent tab"
            placeholder="Choose a tab"
            :options="openTabOptions"
            @update:model-value="chosenTab = String($event)"
          />
          <p v-if="targetKind === 'open-tab'" class="agent-handoff__note">
            The message is put in that tab's input line. Nothing is sent until you press Enter there.
          </p>
        </template>
        <label class="agent-handoff__choice">
          <input v-model="targetKind" type="radio" value="files" />
          <span class="agent-handoff__choice-text">Only write the files</span>
        </label>
      </fieldset>

      <div class="agent-handoff__group">
        <label class="agent-handoff__choice">
          <input
            type="checkbox"
            class="agent-handoff__ask"
            :checked="ask"
            :disabled="busy || !canAsk"
            @change="askChoice = ($event.target as HTMLInputElement).checked"
          />
          <span class="agent-handoff__choice-text">Ask the agent for a summary first</span>
        </label>
        <p class="agent-handoff__note">
          When this is on, strIDEterm sends one message to the agent, asking it to write a summary file. Answering it
          uses some of the agent's usage limit.
        </p>
        <p v-for="reason in askReasons" :key="reason" class="agent-handoff__note">{{ reason }}</p>
      </div>

      <label>
        <span>Note for the next agent</span>
        <textarea v-model="note" rows="3" maxlength="4000" :disabled="busy" />
      </label>

      <p v-if="stillWorking" class="agent-handoff__warning" role="status">
        The original agent is working and will keep working in the same folder as the new one.
      </p>
      <p v-if="!loading && !selected.length" class="dialog__error" role="alert">There is no tab left to hand over.</p>
      <p v-if="failures" class="dialog__error" role="alert">
        {{ failures }}
      </p>

      <footer class="dialog__footer">
        <button type="button" class="button button--ghost" @click="emit('cancel')">Cancel</button>
        <button type="submit" class="button" :disabled="!canSubmit">
          {{ busy ? "Starting…" : "Hand over" }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  AGENT_HANDOFF_STEPS,
  HANDOFF_SNAPSHOT_FILE,
  HANDOFF_SUMMARY_FILE,
  handoffPrompt,
  type AgentHandoffOptions,
  type AgentHandoffOutcome,
  type AgentHandoffStep,
  type AgentHandoffTarget,
  type StartAgentHandoffInput,
} from "../../../electron/shared/agent-handoff.js";
import { EFFORT_LEVELS, PROVIDER_CHOICES, isValidModelId } from "../../../electron/shared/agent-provider-catalog.js";
import type { AgentCliProvider } from "../../../electron/shared/agent-ssh.js";
import { formatQuotaPercent } from "../../../electron/shared/usage-pace.js";
import type { OperationFinished } from "../../../electron/shared/operation-events.js";
import type { PanelState } from "../../../electron/shared/types/state.js";
import CustomSelect from "../common/CustomSelect.vue";
import ModelCombobox from "../common/ModelCombobox.vue";
import { agentName, describeAgentHandoff } from "../../lib/agent-handoff-text.js";
import { ensureFilesTab } from "../../app/ensure-files-tab.js";
import { openPathInFilesTab } from "../../app/open-in-files-tab.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { limitHeadline, limitTimes } from "../../lib/usage-warning-text.js";
import { useAgentHandoffStore } from "../../stores/agent-handoffs.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useUsageWarningsStore } from "../../stores/usage-warnings.js";
import { apiKey } from "../../types/keys.js";

const props = defineProps<{ sourceSessionIds: string[]; warningId?: string }>();
const emit = defineEmits<{ cancel: [] }>();
const app = useAppStore();
const injected = inject(apiKey, null);
const api = injected ?? app.getApi();
const notifications = useNotificationStore();
const handoffs = useAgentHandoffStore();
const warnings = useUsageWarningsStore();

interface Source {
  sessionId: string;
  workspaceId: string;
  /** Captured at open: the tab may close while the dialog is up. */
  title: string;
  /** The tab's folder; "" when it is not known as a full path here (`~`, a closed tab). */
  folder: string;
  /** The Files tab shows only what is under the workspace's folder; a tab may have its own elsewhere. */
  inFilesTab: boolean;
  checked: boolean;
  started: boolean;
  options?: AgentHandoffOptions;
  loadError?: string;
  error?: string;
  attempt?: { fingerprint: string; key: string };
}

function findPanel(sessionId: string) {
  const separator = sessionId.indexOf(":");
  const workspaceId = sessionId.slice(0, separator);
  const panelId = sessionId.slice(separator + 1);
  const workspace = app.payload?.appState?.workspaces?.find((item) => item.id === workspaceId);
  const panel = (workspace?.panels as PanelState[] | undefined)?.find((item) => item.id === panelId);
  return { workspaceId, workspace, panel };
}

function fullPath(folder: string | undefined): string {
  return /^(?:\/|[a-z]:[\\/]|\\\\)\P{Cc}*$/iu.test(folder ?? "") ? folder!.replace(/[\\/]+$/u, "") : "";
}

function isInside(folder: string, root: string): boolean {
  const slashes = (value: string) => `${value.replace(/\\/gu, "/")}/`;
  return Boolean(folder && root) && slashes(folder).startsWith(slashes(root));
}

function runningStep(operationId: string): string | undefined {
  return app.payload?.operations?.running?.find((operation) => operation.operationId === operationId)?.step;
}

const sources = reactive<Source[]>(
  props.sourceSessionIds.map((sessionId) => {
    const { workspaceId, workspace, panel } = findPanel(sessionId);
    const run = handoffs.runs[sessionId];
    const started = Boolean(run) && runningStep(run!.operationId) !== undefined;
    return {
      sessionId,
      workspaceId,
      folder: fullPath(panel?.cwd || workspace?.cwd),
      inFilesTab: isInside(fullPath(panel?.cwd || workspace?.cwd), fullPath(workspace?.cwd)),
      title: panel ? `${panel.title} · ${workspace?.name || workspaceId}` : "A closed tab",
      checked: true,
      started,
    };
  }),
);

const view = ref<"form" | "progress">(sources.every((source) => source.started) ? "progress" : "form");
const targetKind = ref<AgentHandoffTarget["kind"]>("new-tab");
const chosenProvider = ref<AgentCliProvider | "">("");
const chosenTab = ref("");
const askChoice = ref<boolean>();
const note = ref("");
const busy = ref(false);
const failures = ref("");
const skipping = ref("");
let mounted = true;
onBeforeUnmount(() => (mounted = false));

function closed(source: Source): boolean {
  return !findPanel(source.sessionId).panel;
}

/** Why this tab cannot be part of the handoff, or "". */
function unavailable(source: Source): string {
  if (source.started) return "Its handoff is already running.";
  if (closed(source)) return "This tab was closed.";
  return source.loadError ?? "";
}

async function loadOptions(source: Source): Promise<void> {
  try {
    if (!api?.getAgentHandoffOptions) throw new Error("This client cannot hand over tabs.");
    source.options = await api.getAgentHandoffOptions({ sessionId: source.sessionId });
  } catch (cause) {
    source.loadError = userFacingMessage(cause, "The tab cannot be handed over.");
    notifications.showError(`Could not prepare the handoff of ${source.title}`, cause, {
      workspaceId: source.workspaceId,
    });
  }
}

// Each load reports its own failure.
onMounted(async () => {
  if (view.value === "form") await Promise.all(sources.filter((source) => !unavailable(source)).map(loadOptions));
});

const loading = computed(() => sources.some((source) => !unavailable(source) && !source.options));
const selected = computed(() => sources.filter((source) => source.checked && !unavailable(source) && source.options));

const installed = computed<AgentCliProvider[]>(() => {
  const [first, ...rest] = selected.value.map((source) => source.options!.installed);
  return (first ?? []).filter((id) => rest.every((list) => list.includes(id)));
});
const sourceProviders = computed(() => selected.value.map((source) => source.options!.provider));

/** The fullest warned limit of this agent. A limit of one model counts too. */
function warnedLimit(id: AgentCliProvider) {
  return warnings.active.filter((warning) => warning.provider === id).sort((a, b) => b.usedPercent - a.usedPercent)[0];
}

function limitNote(id: AgentCliProvider): string {
  const warning = warnedLimit(id);
  if (!warning) return "";
  const shared = selected.value.some((source) => source.options!.provider === id && !source.options!.ownAccount);
  const same = shared ? "same limit" : "limit";
  const scope = warning.scope ? ` for ${warning.scope}` : "";
  return ` (${same}${scope}, ${formatQuotaPercent(warning.usedPercent)} used)`;
}

const providerOptions = computed(() =>
  installed.value.map((id) => ({ value: id, label: `${agentName(id)}${limitNote(id)}` })),
);

/** The warned limits of the tabs handed over. Their reset time is shown because waiting for it may be the better choice. */
const limits = computed(() =>
  warnings.active.filter(
    (warning) =>
      warning.id === props.warningId ||
      warning.sessions.some((session) => props.sourceSessionIds.includes(session.sessionId)),
  ),
);

// An agent whose limit is warned about is never preselected.
const suggestedProvider = computed<AgentCliProvider | "">(() => {
  const free = installed.value.filter((id) => !warnedLimit(id));
  const alternative = limits.value
    .flatMap((warning) => warning.alternatives)
    .find((item) => free.includes(item.provider))?.provider;
  return alternative ?? free.find((id) => !sourceProviders.value.includes(id)) ?? free[0] ?? "";
});
const provider = computed(() =>
  chosenProvider.value && installed.value.includes(chosenProvider.value)
    ? chosenProvider.value
    : suggestedProvider.value,
);

const model = ref("");
const effort = ref<(typeof EFFORT_LEVELS)[number] | "">("");
const catalog = computed(() => PROVIDER_CHOICES.find(({ id }) => id === provider.value));
const modelOptions = computed(() => (catalog.value?.models ?? []).filter(({ id }) => id && id !== "default"));
const effortOptions = computed(() => (catalog.value?.effortLevels ?? []).map((value) => ({ value, label: value })));
// Models and effort levels belong to one agent.
watch(provider, () => {
  model.value = "";
  effort.value = "";
});

const openTabs = computed(() =>
  selected.value.length === 1
    ? selected.value[0]!.options!.openTabs.filter((tab) => findPanel(tab.sessionId).panel)
    : [],
);
const openTabOptions = computed(() =>
  openTabs.value.map((tab) => ({
    value: tab.sessionId,
    label: `${tab.title} · ${agentName(tab.provider)}${tab.ownAccount ? " (own account)" : limitNote(tab.provider)}`,
  })),
);
const openTabId = computed(() =>
  openTabs.value.some((tab) => tab.sessionId === chosenTab.value)
    ? chosenTab.value
    : (openTabs.value.find((tab) => tab.ownAccount || !warnedLimit(tab.provider))?.sessionId ?? ""),
);

const canAsk = computed(() => selected.value.some((source) => source.options!.canAsk));
const ask = computed(() => canAsk.value && (askChoice.value ?? true));
const askReasons = computed(() =>
  selected.value
    .filter((source) => !source.options!.canAsk)
    .map((source) => {
      const reason = source.options!.askUnavailable || "This agent cannot be asked now.";
      return sources.length > 1 ? `${source.title}: ${reason}` : reason;
    }),
);
const stillWorking = computed(
  () =>
    targetKind.value === "new-tab" &&
    selected.value.some((source) => source.options!.working && !(ask.value && source.options!.canAsk)),
);
const canSubmit = computed(
  () =>
    !busy.value &&
    !loading.value &&
    selected.value.length > 0 &&
    (targetKind.value !== "new-tab" || (Boolean(provider.value) && isValidModelId(model.value.trim()))) &&
    (targetKind.value !== "open-tab" || Boolean(openTabId.value)),
);

function snapshotOf(sessionId: string): string {
  for (const warning of warnings.active) {
    const snapshot = warning.sessions.find((session) => session.sessionId === sessionId)?.snapshot;
    if (snapshot) return snapshot;
  }
  return "";
}

function target(): AgentHandoffTarget {
  if (targetKind.value === "new-tab")
    return {
      kind: "new-tab",
      provider: provider.value as AgentCliProvider,
      ...(model.value.trim() ? { model: model.value.trim() } : {}),
      ...(effort.value ? { effort: effort.value } : {}),
    };
  if (targetKind.value === "open-tab") return { kind: "open-tab", sessionId: openTabId.value };
  return { kind: "files" };
}

async function send(input: StartAgentHandoffInput): Promise<void> {
  if (!api?.startAgentHandoff) throw new Error("This client cannot hand over tabs.");
  const result = await api.startAgentHandoff(input);
  handoffs.runs[input.sessionId] = { operationId: result.operationId, input };
  if (result.outcome) app.reportOperationFinished(result.outcome);
}

async function submit(): Promise<void> {
  if (!canSubmit.value) return;
  busy.value = true;
  failures.value = "";
  const batch = selected.value.map((source) => {
    source.error = undefined;
    const request = {
      sessionId: source.sessionId,
      mode: ask.value && source.options!.canAsk ? ("ask" as const) : ("snapshot" as const),
      target: target(),
      ...(note.value.trim() ? { note: note.value.trim() } : {}),
    };
    // A retry of the same request keeps its key, so it cannot start a second handoff.
    const fingerprint = JSON.stringify(request);
    if (source.attempt?.fingerprint !== fingerprint) source.attempt = { fingerprint, key: crypto.randomUUID() };
    return { source, input: { ...request, idempotencyKey: source.attempt.key } };
  });
  const failed: string[] = [];
  await Promise.all(
    batch.map(async ({ source, input }) => {
      try {
        await send(input);
        source.started = true;
      } catch (cause) {
        source.error = userFacingMessage(cause, "The handoff could not be started.");
        failed.push(source.title);
        notifications.showError(`Could not hand over ${source.title}`, cause, { workspaceId: source.workspaceId });
      }
    }),
  );
  busy.value = false;
  if (failed.length) {
    failures.value =
      batch.length > failed.length
        ? `Not started: ${failed.join(", ")}. The other handoffs are running and are not started again.`
        : `Not started: ${failed.join(", ")}.`;
    return;
  }
  // A handoff that waits for the agent may take minutes, so the user is only offered the tab. One that asks nobody
  // starts the next agent at once: follow it there. With more tabs there is no single one to follow.
  const waits = sources.some((source) => source.started && handoffs.runs[source.sessionId]?.input.mode === "ask");
  follow.value = !waits && sources.length === 1 && targetKind.value !== "files";
  // Saved files are of use only with what the result offers: the message for the next agent and the file itself.
  if (waits || follow.value || targetKind.value === "files") view.value = "progress";
  else if (mounted) emit("cancel");
}

function outcomeOf(operationId: string): OperationFinished | undefined {
  return (
    handoffs.finished[operationId] ??
    app.payload?.operations?.lastResults?.find((result) => result.operationId === operationId)
  );
}

const progress = computed(() =>
  sources
    .filter((source) => source.started && handoffs.runs[source.sessionId])
    .map((source) => {
      const run = handoffs.runs[source.sessionId]!;
      const done = outcomeOf(run.operationId);
      const step = runningStep(run.operationId);
      let title = "Handing over";
      let text = step ? (AGENT_HANDOFF_STEPS[step as AgentHandoffStep] ?? "Working…") : "Starting…";
      let details: string[] = [];
      let target: { sessionId: string; agent: string } | undefined;
      let files: { name: string; path: string; message: string } | undefined;
      if (done && "error" in done) {
        title = "Handoff failed";
        text = done.error.message;
      } else if (done) {
        const outcome = done.result as unknown as AgentHandoffOutcome;
        const description = describeAgentHandoff(outcome);
        title = description.title;
        [text = "", ...details] = description.body.split("\n");
        if (outcome.target === "files") {
          const name = outcome.summary ? HANDOFF_SUMMARY_FILE : HANDOFF_SNAPSHOT_FILE;
          const directory = source.folder ? `${source.folder}/${outcome.directory}` : "";
          files = {
            name,
            path: directory && source.inFilesTab ? `${directory}/${name}` : "",
            // The full path also works for an agent in another folder.
            message: handoffPrompt(directory ? `"${directory}"` : outcome.directory, outcome.summary),
          };
        }
        if (outcome.targetSessionId && canOpen(outcome.targetSessionId))
          target = { sessionId: outcome.targetSessionId, agent: agentName(outcome.targetProvider) };
      }
      return {
        sessionId: source.sessionId,
        workspaceId: source.workspaceId,
        title: source.title,
        headline: title,
        text,
        details,
        target,
        files,
        done: Boolean(done),
        failed: Boolean(done && "error" in done),
        canSkip: !done && run.input.mode === "ask" && step !== "starting-target",
        error: source.error,
      };
    }),
);

const headline = computed(() =>
  view.value === "progress" && progress.value.length === 1 ? progress.value[0]!.headline : "Hand over to another agent",
);
const onlyTarget = computed(() =>
  progress.value.length === 1 && progress.value[0]!.target ? progress.value[0] : undefined,
);

/** The tab may have been closed meanwhile, or belong to a profile that is not on screen. */
function canOpen(sessionId: string): boolean {
  const { workspaceId, panel } = findPanel(sessionId);
  return Boolean(panel) && app.filteredWorkspaces.some((workspace) => workspace.id === workspaceId);
}

const opening = ref(false);
const openButton = ref<HTMLButtonElement>();
// Going to the new tab is what usually comes next, so Enter does it.
watch(openButton, (button) => button?.focus({ preventScroll: true }));
const copyButtons = ref<HTMLButtonElement[]>([]);
watch(
  () => progress.value.length === 1 && Boolean(progress.value[0]!.files),
  (saved) => saved && copyButtons.value[0]?.focus({ preventScroll: true }),
  { flush: "post" },
);

// Closing the dialog earlier ends this too, so nobody is moved after they went on elsewhere.
const follow = ref(false);
watch([follow, onlyTarget], async ([following, row]) => {
  if (!following || !row) return;
  follow.value = false;
  await openTarget(row);
});

async function openTarget(row: (typeof progress.value)[number]): Promise<void> {
  const source = sources.find((item) => item.sessionId === row.sessionId);
  if (!row.target || !source || opening.value) return;
  opening.value = true;
  source.error = undefined;
  try {
    const { workspaceId } = findPanel(row.target.sessionId);
    if (workspaceId !== app.myActiveWorkspaceId) await app.activateWorkspaceInGrid(workspaceId);
    await app.activateView(row.target.sessionId);
    if (mounted) emit("cancel");
  } catch (cause) {
    source.error = userFacingMessage(cause, "The tab could not be opened.");
    notifications.showError(`Could not open the ${row.target.agent} tab`, cause, { workspaceId: row.workspaceId });
  } finally {
    opening.value = false;
  }
}

const copied = ref("");
async function copyMessage(row: (typeof progress.value)[number]): Promise<void> {
  const source = sources.find((item) => item.sessionId === row.sessionId);
  if (!row.files || !source) return;
  source.error = undefined;
  try {
    await navigator.clipboard.writeText(row.files.message);
    copied.value = row.sessionId;
  } catch (cause) {
    copied.value = "";
    source.error = "The message could not be copied.";
    notifications.showError("Could not copy the handoff message", cause, { workspaceId: row.workspaceId });
  }
}

async function openFile(row: (typeof progress.value)[number]): Promise<void> {
  const source = sources.find((item) => item.sessionId === row.sessionId);
  if (!row.files?.path || !source || opening.value) return;
  opening.value = true;
  source.error = undefined;
  try {
    if (row.workspaceId !== app.myActiveWorkspaceId) await app.activateWorkspaceInGrid(row.workspaceId);
    await ensureFilesTab(row.workspaceId);
    const result = await openPathInFilesTab(row.workspaceId, row.files.path, { line: 1 });
    if (result !== "opened") throw new Error(`The Files tab cannot show ${row.files.path}.`);
    if (mounted) emit("cancel");
  } catch (cause) {
    source.error = userFacingMessage(cause, "The file could not be opened.");
    notifications.showError(`Could not open ${row.files?.name}`, cause, { workspaceId: row.workspaceId });
  } finally {
    opening.value = false;
  }
}

async function skip(sessionId: string): Promise<void> {
  const run = handoffs.runs[sessionId];
  const source = sources.find((item) => item.sessionId === sessionId);
  if (!run || !source || skipping.value) return;
  skipping.value = sessionId;
  source.error = undefined;
  try {
    // The same key: should the handoff have ended meanwhile, this returns its outcome instead of starting another one.
    await send({ ...run.input, mode: "snapshot" });
  } catch (cause) {
    source.error = userFacingMessage(cause, "Could not stop waiting.");
    notifications.showError("Could not stop waiting for the agent", cause, { workspaceId: source.workspaceId });
  } finally {
    skipping.value = "";
  }
}
</script>

<style scoped>
.agent-handoff {
  width: min(560px, 100%);
}
.agent-handoff__group {
  display: grid;
  gap: 6px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.agent-handoff__group legend {
  margin-bottom: 4px;
  padding: 0;
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}
.agent-handoff__choice {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.agent-handoff__choice input {
  flex: none;
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--accent);
}
/* The global label rule styles spans as field captions. */
.agent-handoff__choice span.agent-handoff__choice-text {
  min-width: 0;
  color: var(--text);
  font-size: 13px;
  letter-spacing: normal;
  overflow-wrap: anywhere;
  text-transform: none;
}
.agent-handoff__launch {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));
  gap: 10px;
  margin-bottom: 4px;
}
.agent-handoff__launch > label {
  min-width: 0;
}
.agent-handoff__note,
.agent-handoff__error,
.agent-handoff__warning {
  margin: 0;
  font-size: 12px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.agent-handoff__note {
  color: var(--muted);
}
.agent-handoff__error {
  color: var(--danger-fg);
}
.agent-handoff__warning {
  padding: 6px 8px;
  border-left: 3px solid var(--status-paused);
  background: color-mix(in srgb, var(--status-paused) 10%, transparent);
}
.agent-handoff__list {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.agent-handoff__run {
  display: grid;
  gap: 4px;
  justify-items: start;
  min-width: 0;
  overflow-wrap: anywhere;
}
.agent-handoff__files {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.agent-handoff__run > strong,
.agent-handoff__result {
  margin: 0;
  font-size: var(--font-size-body);
  line-height: 1.4;
}
@media (pointer: coarse) {
  .agent-handoff button,
  .agent-handoff :deep(.custom-select__button),
  .agent-handoff__choice {
    min-height: 44px;
  }
}
@media (max-width: 768px) {
  .agent-handoff {
    padding-bottom: max(14px, env(safe-area-inset-bottom, 0px));
  }
}
</style>
