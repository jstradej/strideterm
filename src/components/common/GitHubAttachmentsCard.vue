<template>
  <section
    v-if="draft.supported.value"
    class="gh-attach"
    :class="{ 'gh-attach--over': dragging, 'gh-attach--collapsed': !open }"
    data-testid="gh-attachments"
    :aria-labelledby="titleId"
    @dragover.prevent="onDragOver"
    @dragleave="dragging = false"
    @drop.prevent="onDrop"
    @paste="onPaste"
  >
    <header class="gh-attach__head">
      <div class="gh-attach__heading">
        <h4 :id="titleId" class="gh-attach__title">Attachments</h4>
        <p class="gh-attach__subtitle">
          <template v-if="mode === 'existing'"
            >Uploaded to this issue through the GitHub CLI (<code>gh</code>), with your own
            <code>gh</code> sign-in.</template
          >
          <template v-else
            >Uploaded through the GitHub CLI (<code>gh</code>) <strong>after</strong> the issue is created, with your
            own <code>gh</code> sign-in. They are not part of the form above.</template
          >
        </p>
      </div>
      <button
        type="button"
        class="button button--ghost button--small gh-attach__toggle"
        :aria-expanded="open"
        :disabled="!open && addBlocked && !files.length"
        :title="
          !open && addBlocked && !files.length
            ? addBlockedReason
            : open
              ? 'Hide the attachments section. Files you added stay in the list.'
              : 'Add images or videos with the GitHub CLI.'
        "
        @click="toggle"
      >
        {{ open ? "Hide" : files.length ? `Show (${files.length})` : "Add files" }}
      </button>
    </header>

    <div class="gh-attach__status" data-testid="gh-attachments-status" aria-live="polite">
      <template v-if="draft.checking.value && !draft.status.value">
        <Spinner size="sm" label="Checking the GitHub CLI" />
        <span>Checking GitHub CLI…</span>
      </template>
      <template v-else-if="draft.status.value?.ok">
        <span class="gh-attach__ok" aria-hidden="true">✓</span>
        <!-- One line, as tall as the "Checking" line before it, so the form below does not jump when the check ends. -->
        <span
          class="gh-attach__status-text"
          :title="`GitHub CLI ${draft.status.value.version}, signed in as ${draft.status.value.ghLogin} on ${draft.status.value.host}: you can add images and videos. The upload runs on this computer with this gh sign-in.`"
        >
          gh {{ draft.status.value.version }} · {{ draft.status.value.ghLogin }} · ready for images and videos
        </span>
        <button
          type="button"
          class="gh-attach__link"
          :disabled="draft.checking.value"
          title="Ask the GitHub CLI again, ignoring the answer remembered for the last 30 seconds."
          @click="draft.checkStatus(true)"
        >
          Check again
        </button>
      </template>
      <template v-else-if="draft.status.value">
        <span class="gh-attach__bad" aria-hidden="true">!</span>
        <span>{{ help.title }}</span>
      </template>
      <template v-else-if="draft.failure.value">
        <span class="gh-attach__bad" aria-hidden="true">!</span>
        <span>{{ draft.failure.value }}</span>
        <button
          type="button"
          class="gh-attach__link"
          title="Check again whether files can be attached to this repository"
          @click="draft.checkStatus(true)"
        >
          Check again
        </button>
      </template>
    </div>

    <div
      v-if="draft.status.value && !draft.status.value.ok"
      class="gh-attach__help"
      role="region"
      aria-label="How to fix the GitHub CLI"
    >
      <p v-if="draft.status.value.reason !== 'unsupported-host'" class="gh-attach__why">
        Attachments are uploaded with the GitHub CLI. Adding files is off until this is fixed; the issue can still be
        created without them.
      </p>
      <ol class="gh-attach__steps">
        <li v-for="(step, index) in help.steps" :key="index">
          <span class="gh-attach__step-text">{{ step.text }}</span>
          <span v-if="step.command" class="gh-attach__command">
            <code>{{ step.command }}</code>
            <button
              type="button"
              class="gh-attach__copy"
              :title="`Copy: ${step.command}`"
              :aria-label="`Copy ${step.command}`"
              @click="copy(step.command)"
            >
              {{ copied === step.command ? "Copied" : "Copy" }}
            </button>
          </span>
          <a
            v-if="step.url"
            :href="step.url"
            class="gh-attach__external"
            target="_blank"
            rel="noopener noreferrer"
            title="Open the GitHub CLI installation instructions in your browser."
            >{{ step.url }}</a
          >
        </li>
      </ol>
      <p v-if="draft.status.value.detail" class="gh-attach__detail">{{ draft.status.value.detail }}</p>
      <div class="gh-attach__help-actions">
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="draft.checking.value"
          title="Check the GitHub CLI again after you changed something."
          @click="draft.checkStatus(true)"
        >
          {{ draft.checking.value ? "Checking…" : "Check again" }}
        </button>
      </div>
      <p v-if="validCount" class="gh-attach__note" role="status" data-testid="gh-attachments-skip-note">
        {{
          mode === "create" && !target
            ? `The issue will be created without ${validCount === 1 ? "this file" : `these ${validCount} files`}. You can add ${validCount === 1 ? "it" : "them"} later, once the GitHub CLI works.`
            : `${validCount === 1 ? "This file" : "These files"} will not be uploaded until the GitHub CLI works.`
        }}
      </p>
    </div>

    <div v-if="open" class="gh-attach__body">
      <div
        v-if="!locked && !addBlocked"
        class="gh-attach__drop"
        :title="`Drop files here, paste a screenshot, or choose files. ${GITHUB_ATTACHMENT_TYPES_LABEL}; images up to 10 MB, videos up to 100 MB (10 MB on a Free plan).`"
      >
        <p class="gh-attach__drop-text">
          Drop files here, paste a screenshot, or
          <button
            type="button"
            class="gh-attach__link"
            :disabled="draft.uploading.value || disabled || addBlocked"
            :title="addBlocked ? addBlockedReason : 'Choose files from this computer.'"
            @click="chooser?.click()"
          >
            choose files
          </button>
        </p>
        <p class="gh-attach__hint">
          {{ GITHUB_ATTACHMENT_TYPES_LABEL }} · up to {{ GITHUB_ATTACHMENT_MAX_FILES }} files · images 10 MB, videos 100
          MB
        </p>
        <p class="gh-attach__hint">
          Text files such as Markdown or logs can go into the issue text. Other files, such as PDF or Office documents,
          can only be added on GitHub.
        </p>
        <input
          ref="chooser"
          class="gh-attach__input"
          type="file"
          multiple
          tabindex="-1"
          aria-label="Choose attachment files"
          @change="onChoose"
        />
      </div>

      <ul v-if="files.length" class="gh-attach__files" aria-label="Files to attach">
        <li
          v-for="item in files"
          :key="item.id"
          class="gh-attach__file"
          :class="[`gh-attach__file--${item.problem ? 'problem' : item.state}`]"
          :data-state="item.problem ? 'problem' : item.state"
        >
          <span class="gh-attach__state" :title="stateTitle(item)" role="img" :aria-label="stateTitle(item)">
            <Spinner v-if="item.state === 'sending'" size="sm" label="Uploading" />
            <template v-else-if="item.problem">!</template>
            <template v-else-if="item.state === 'uploaded'">✓</template>
            <template v-else-if="item.state === 'failed'">✕</template>
            <template v-else-if="item.state === 'uncertain'">?</template>
            <template v-else>•</template>
          </span>
          <span class="gh-attach__name" :title="item.name">{{ item.name }}</span>
          <span class="gh-attach__size">{{ formatAttachmentBytes(item.size) }}</span>
          <button
            type="button"
            class="gh-attach__remove"
            :disabled="draft.uploading.value || disabled || item.state === 'uploaded'"
            :title="`Remove ${item.name} from the list`"
            :aria-label="`Remove ${item.name}`"
            @click="draft.remove(item.id)"
          >
            Remove
          </button>
          <p v-if="item.addOnGitHub" class="gh-attach__problem" role="alert">
            {{ item.problem }}
            <a
              v-if="issueUrl"
              :href="issueUrl"
              class="gh-attach__external"
              target="_blank"
              rel="noopener noreferrer"
              :title="`Open the issue on GitHub and drop ${item.name} into a comment or the description there.`"
              >Open on GitHub</a
            >
            <template v-else>Add it there once the issue is created.</template>
          </p>
          <p v-else-if="item.problem" class="gh-attach__problem" role="alert">{{ item.problem }}</p>
          <p v-else-if="item.state === 'failed'" class="gh-attach__problem" role="alert">
            {{ item.message || "Not uploaded." }}
          </p>
          <p v-else-if="item.state === 'uncertain'" class="gh-attach__uncertain" role="alert">
            Not confirmed. Open the issue on GitHub and check whether this file is there before you retry.
            {{ item.message }}
          </p>
        </li>
      </ul>

      <p
        v-if="draft.uploading.value"
        class="gh-attach__progress"
        role="status"
        title="Files are uploaded one at a time, so each one gets its own result."
      >
        Uploading {{ progressText }}…
      </p>

      <footer v-if="target && (sendCount || failedCount)" class="gh-attach__footer">
        <button
          v-if="sendCount && !failedCount"
          type="button"
          class="button button--small"
          :disabled="!draft.usable.value || draft.uploading.value || disabled"
          :title="
            draft.usable.value
              ? 'Upload the listed files to this issue with the GitHub CLI.'
              : 'The GitHub CLI is not ready. Follow the steps above, then check again.'
          "
          @click="draft.upload(target)"
        >
          {{ draft.uploading.value ? "Uploading…" : `Upload ${sendCount} ${sendCount === 1 ? "file" : "files"}` }}
        </button>
        <button
          v-if="failedCount"
          type="button"
          class="button button--small"
          :disabled="!draft.usable.value || draft.uploading.value || disabled"
          title="Try again only the files that failed. Files that already uploaded are not sent twice."
          @click="draft.upload(target)"
        >
          {{ draft.uploading.value ? "Uploading…" : `Retry failed (${failedCount})` }}
        </button>
      </footer>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from "vue";
import Spinner from "./Spinner.vue";
import {
  GITHUB_ATTACHMENT_MAX_FILES,
  GITHUB_ATTACHMENT_TYPES_LABEL,
  formatAttachmentBytes,
  githubCliHelp,
  githubUnattachableKind,
} from "../../../electron/shared/github-issue-attachments.js";
import type {
  DraftFile,
  GitHubAttachmentDraft,
  GitHubAttachmentTarget,
} from "../../composables/useGitHubAttachmentDraft.js";
import { useNotificationStore } from "../../stores/notifications.js";

const props = withDefaults(
  defineProps<{
    draft: GitHubAttachmentDraft;
    /** `create`: the parent form uploads after it created the issue. `existing`: the card has its own Upload. */
    mode?: "create" | "existing";
    /** Set once the issue exists; enables Upload / Retry failed. */
    target?: GitHubAttachmentTarget | null;
    /** The issue's page on GitHub, once it exists: where a file `gh` does not attach can be added by hand. */
    issueUrl?: string;
    /** Files can no longer be added or removed (the create form after the issue exists). */
    locked?: boolean;
    disabled?: boolean;
  }>(),
  { mode: "create", target: null, issueUrl: "", locked: false, disabled: false },
);
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ opened: [] }>();

const titleId = useId();
const chooser = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
const copied = ref("");
const notifications = useNotificationStore();

const files = computed(() => props.draft.files.value);
const validCount = computed(() => props.draft.toSend.value.length);
const sendCount = computed(() => props.draft.toSend.value.filter((item) => item.state === "ready").length);
const failedCount = computed(() => props.draft.failedFiles.value.length);
const help = computed(() =>
  props.draft.status.value && !props.draft.status.value.ok
    ? githubCliHelp(props.draft.status.value)
    : { title: "", steps: [] },
);
/** Adding is only possible while `gh` is installed, new enough and signed in as the connection's account. */
const addBlocked = computed(() => !props.draft.usable.value);
const addBlockedReason = computed(() => {
  const status = props.draft.status.value;
  if (status && !status.ok)
    return `${help.value.title}. Adding files is off until this is fixed; the issue can still be created without them.`;
  if (props.draft.checking.value) return "Checking the GitHub CLI…";
  return props.draft.failure.value || "The GitHub CLI has not been checked yet.";
});
const progressText = computed(() => {
  const { done, total } = props.draft.progress.value;
  return `${Math.min(done + 1, Math.max(total, 1))} of ${Math.max(total, 1)}`;
});

/** Re-probe when the window regains focus (the user may have installed `gh` or signed in), at most every 2 s. */
const FOCUS_RECHECK_DEBOUNCE_MS = 400;
const FOCUS_RECHECK_MIN_GAP_MS = 2000;
let focusTimer: ReturnType<typeof setTimeout> | undefined;
let lastProbeAt = 0;
function onWindowFocus(): void {
  if (props.draft.status.value?.ok || props.draft.checking.value || props.locked) return;
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    if (props.draft.status.value?.ok || props.draft.checking.value) return;
    if (Date.now() - lastProbeAt < FOCUS_RECHECK_MIN_GAP_MS) return;
    lastProbeAt = Date.now();
    void props.draft.checkStatus(true);
  }, FOCUS_RECHECK_DEBOUNCE_MS);
}
onMounted(() => {
  lastProbeAt = Date.now();
  props.draft.activate();
  window.addEventListener("focus", onWindowFocus);
});
onBeforeUnmount(() => {
  window.removeEventListener("focus", onWindowFocus);
  clearTimeout(focusTimer);
});

function toggle(): void {
  // The model follows the parent, so the new value is not readable back until the parent has re-rendered.
  const next = !open.value;
  open.value = next;
  if (next) {
    props.draft.activate();
    emit("opened");
  }
}

function openFor(list: File[]): void {
  if (!list.length || props.locked || props.draft.uploading.value || props.disabled) return;
  if (addBlocked.value) {
    // A text file goes into the issue text and needs no gh; everything else waits until gh works.
    const textFiles = list.filter((file) => githubUnattachableKind(file.name) === "text");
    if (textFiles.length) void props.draft.addFiles(textFiles);
    return;
  }
  open.value = true;
  void props.draft.addFiles(list);
}

function onChoose(event: Event): void {
  const input = event.target as HTMLInputElement;
  openFor([...(input.files ?? [])]);
  input.value = "";
}

function onDragOver(event: DragEvent): void {
  if (props.locked || !event.dataTransfer?.types.includes("Files")) return;
  dragging.value = true;
}

function onDrop(event: DragEvent): void {
  dragging.value = false;
  openFor([...(event.dataTransfer?.files ?? [])]);
}

function onPaste(event: ClipboardEvent): void {
  if (props.locked || addBlocked.value) return;
  if ([...(event.clipboardData?.files ?? [])].length) {
    open.value = true;
    // A form around this card listens for pastes too; the card has handled this one.
    event.stopPropagation();
    props.draft.handlePaste(event);
  }
}

function stateTitle(item: DraftFile): string {
  if (item.problem) return `Can not be uploaded: ${item.problem}`;
  switch (item.state) {
    case "sending":
      return "Uploading through the GitHub CLI";
    case "uploaded":
      return "Uploaded to the issue";
    case "failed":
      return "Not uploaded";
    case "uncertain":
      return "Not confirmed: the GitHub CLI did not finish in time, so the file may already be on the issue";
    default:
      return props.mode === "existing" ? "Ready to upload" : "Ready to upload after the issue is created";
  }
}

async function copy(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command);
    copied.value = command;
    setTimeout(() => {
      if (copied.value === command) copied.value = "";
    }, 1500);
  } catch (cause) {
    notifications.showError("Could not copy the command", cause);
  }
}
</script>

<style scoped>
.gh-attach {
  display: grid;
  gap: 10px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-left: 3px solid color-mix(in srgb, var(--accent), transparent 55%);
  border-radius: 4px;
  background: rgba(var(--tint), 0.025);
  font-size: 12px;
}

.gh-attach--over {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent), transparent 92%);
}

.gh-attach__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.gh-attach__heading {
  min-width: 0;
}

.gh-attach__title {
  margin: 0 0 2px;
  font-size: 13px;
  font-weight: 600;
}

.gh-attach__subtitle {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.45;
}

.gh-attach__subtitle code,
.gh-attach__command code {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11.5px;
}

.gh-attach__toggle {
  flex: none;
}

.gh-attach__body {
  display: grid;
  gap: 10px;
  min-width: 0;
}

.gh-attach__drop {
  display: grid;
  gap: 2px;
  justify-items: center;
  padding: 12px;
  border: 1px dashed color-mix(in srgb, var(--muted), transparent 50%);
  border-radius: 4px;
  text-align: center;
}

.gh-attach--over .gh-attach__drop {
  border-color: var(--accent);
}

.gh-attach__drop-text,
.gh-attach__hint {
  margin: 0;
}

.gh-attach__drop-text {
  font-size: 12px;
}

.gh-attach__hint {
  color: var(--muted);
  font-size: 11px;
}

.gh-attach__input {
  display: none;
}

.gh-attach__link,
.gh-attach__copy,
.gh-attach__remove {
  padding: 0;
  border: none;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.gh-attach__link:hover:not(:disabled),
.gh-attach__copy:hover,
.gh-attach__remove:hover:not(:disabled) {
  text-decoration: underline;
}

.gh-attach__link:disabled,
.gh-attach__remove:disabled {
  color: var(--muted);
  cursor: default;
}

.gh-attach__files {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.gh-attach__file {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 4px 8px;
  padding: 4px 0;
  border-top: 1px solid var(--border);
}

.gh-attach__file:first-child {
  border-top: none;
}

.gh-attach__state {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
}

.gh-attach__file--uploaded .gh-attach__state {
  color: var(--success-fg, #6edfb6);
}

.gh-attach__file--failed .gh-attach__state,
.gh-attach__file--problem .gh-attach__state {
  color: var(--danger-fg, #ff6f8d);
}

.gh-attach__file--uncertain .gh-attach__state {
  color: var(--accent);
}

.gh-attach__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gh-attach__size {
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.gh-attach__problem,
.gh-attach__uncertain {
  grid-column: 2 / -1;
  margin: 0;
  font-size: 11.5px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.gh-attach__problem {
  color: var(--danger-fg, #ff6f8d);
}

.gh-attach__uncertain {
  color: var(--accent);
}

.gh-attach__status {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px 8px;
  min-height: 20px;
  color: var(--muted);
}

.gh-attach__status-text {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.gh-attach__status:empty {
  display: none;
}

.gh-attach__ok {
  color: var(--success-fg, #6edfb6);
  font-weight: 700;
}

.gh-attach__bad {
  color: var(--danger-fg, #ff6f8d);
  font-weight: 700;
}

.gh-attach__help {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent), transparent 65%);
  border-radius: 4px;
  background: color-mix(in srgb, var(--accent), transparent 94%);
}

.gh-attach__steps {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.gh-attach__steps li {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.gh-attach__command {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: rgba(var(--tint), 0.05);
}

.gh-attach__command code {
  min-width: 0;
  overflow-wrap: anywhere;
}

.gh-attach__copy {
  flex: none;
}

.gh-attach__external {
  color: var(--accent);
  overflow-wrap: anywhere;
  text-decoration: none;
}

.gh-attach__external:hover {
  text-decoration: underline;
}

.gh-attach__detail,
.gh-attach__why,
.gh-attach__note,
.gh-attach__progress {
  margin: 0;
  color: var(--muted);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.gh-attach__note {
  color: var(--text);
}

.gh-attach__help-actions,
.gh-attach__footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

@media (max-width: 768px), (max-height: 500px) {
  .gh-attach__head {
    flex-wrap: wrap;
  }

  .gh-attach__toggle,
  .gh-attach__help-actions .button,
  .gh-attach__footer .button {
    min-height: 34px;
  }

  .gh-attach__remove,
  .gh-attach__link,
  .gh-attach__copy {
    min-height: 34px;
    padding: 0 6px;
  }

  .gh-attach__file {
    grid-template-columns: 18px minmax(0, 1fr) auto;
  }

  .gh-attach__size {
    display: none;
  }

  .gh-attach__remove {
    grid-column: 3;
  }
}
</style>
