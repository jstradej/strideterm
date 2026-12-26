<template>
  <details
    class="disclosure notification-item__details notification-item__task-result"
    @toggle="toggle"
    @click.stop
    @keydown.stop
  >
    <summary>Review changes</summary>
    <p><strong>Assignment</strong></p>
    <p>{{ task.description || task.companionFocus || "See TASK.md in the task dashboard." }}</p>
    <p><strong>Result</strong></p>
    <p>{{ round?.judgeReason || task.lastCompanionVerdict?.reason || summary }}</p>
    <template v-if="round?.checks?.length || evidence.length">
      <p><strong>Verification</strong></p>
      <ul>
        <li v-for="(check, i) in round?.checks" :key="i">
          {{ check.passed ? "Passed" : "Failed" }} · {{ check.label }}
          <span v-if="check.exitCode != null"> (exit {{ check.exitCode }})</span>
          <details v-if="check.outputTail" class="disclosure">
            <summary>Output</summary>
            <pre>{{ check.outputTail }}</pre>
          </details>
        </li>
        <li v-for="line in evidence" :key="line">{{ line }}</li>
      </ul>
    </template>
    <p v-else>No check results recorded.</p>
    <p v-if="loading" role="status">Reading changes…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <template v-else-if="result">
      <p>
        Task start <code>{{ result.baselineHead.slice(0, 8) }}</code> → current
        <code>{{ result.currentHead.slice(0, 8) }}</code>
      </p>
      <p v-if="!result.verifiedHead" class="stale" role="status">No verified commit recorded.</p>
      <p v-else-if="result.currentHead !== result.verifiedHead" class="stale" role="status">
        The workspace has changed since this task was verified at {{ result.verifiedHead.slice(0, 8) }}.
      </p>
      <p v-if="result.dirty" class="stale" role="status">
        Uncommitted changes may be outside the verified result. Untracked files are listed without contents.
      </p>
      <details v-if="result.files.length" class="disclosure" open>
        <summary>Changed files ({{ result.files.length }})</summary>
        <ul class="paths">
          <li v-for="file in result.files" :key="file.path">{{ file.status }} · {{ file.path }}</li>
        </ul>
      </details>
      <p v-else>No changed files.</p>
      <details v-if="result.diff" class="disclosure">
        <summary>Show diff{{ result.truncated ? " (truncated)" : "" }}</summary>
        <pre tabindex="0">{{ result.diff }}</pre>
      </details>
    </template>
    <div class="notification-item__quick-actions">
      <button type="button" class="quick-action" :disabled="loading" @click="load">Refresh</button>
      <button type="button" class="quick-action" @click="$emit('continue')">Continue working</button>
      <button type="button" class="quick-action" @click="$emit('integrate')">Open Worktrees</button>
      <button v-if="reviewable" type="button" class="quick-action" @click="$emit('review')">Mark reviewed</button>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import type { TaskGitResult } from "../../../electron/shared/worktree-integration.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";

import type { CompletedTask } from "../../app/completed-task.js";
const props = defineProps<{ task: CompletedTask; workspaceId: string; summary: string; reviewable: boolean }>();
defineEmits<{ continue: []; integrate: []; review: [] }>();
const app = useAppStore();
const notifications = useNotificationStore();
const round = computed(() => props.task.rounds?.at(-1));
const evidence = computed(() => props.task.lastCompanionVerdict?.verificationReview?.evidenceReviewed || []);
const result = shallowRef<TaskGitResult>();
const error = ref("");
const loading = ref(false);
let request = 0;
async function toggle(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) await load();
  else {
    request++;
    result.value = undefined;
    loading.value = false;
  }
}
async function load() {
  const token = ++request;
  loading.value = true;
  error.value = "";
  try {
    const api = app.getApi();
    if (!api?.gitTaskResult) throw new Error("Task change details are unavailable on this host.");
    const data = await api.gitTaskResult({ workspaceId: props.workspaceId, taskId: props.task.taskId });
    if (token !== request) return;
    result.value = data;
    error.value = data.error || "";
  } catch (e) {
    if (token !== request) return;
    error.value = e instanceof Error ? e.message : "Could not load task changes.";
    notifications.showError("Could not load task changes", e, { workspaceId: props.workspaceId });
  } finally {
    if (token === request) loading.value = false;
  }
}
</script>
<style scoped>
.notification-item__task-result {
  min-width: 0;
  overflow-wrap: anywhere;
}
.notification-item__task-result[open] {
  color: var(--text);
  user-select: text;
}
.notification-item__task-result summary {
  color: var(--accent);
  margin: 6px 0;
}
.notification-item__task-result ul {
  margin: 4px 0;
  padding-left: 1rem;
}
.notification-item__task-result pre,
.paths {
  max-height: min(34vh, 320px);
  overflow: auto;
}
.notification-item__task-result pre {
  background: var(--bg);
  padding: 8px;
  white-space: pre;
}
.notification-item__quick-actions {
  flex-wrap: wrap;
}
.stale,
[role="alert"] {
  color: var(--warning, #d98b22);
}
</style>
