<template>
  <div v-if="pending.length" class="hook-upgrade" role="status">
    <strong>Agent hook update available</strong>
    <button
      class="hook-upgrade__dismiss"
      type="button"
      aria-label="Dismiss hook update"
      title="Dismiss this hook update"
      @click="dismiss"
    >
      ×
    </button>
    <span>{{ pending.map((p) => p.name).join(", ") }} · {{ count }} missing {{ count === 1 ? "hook" : "hooks" }}</span>
    <button type="button" class="hook-upgrade__open" @click="open">Review in Settings</button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import type { Transport } from "../../transport.js";

const props = defineProps<{ api: Transport }>();
const emit = defineEmits<{ review: [] }>();
const providers = [
  ["Claude Code", "getClaudeHookStatus"],
  ["Codex CLI", "getCodexHookStatus"],
  ["Gemini CLI", "getGeminiHookStatus"],
  ["GitHub Copilot", "getCopilotHookStatus"],
  ["OpenCode", "getOpencodeHookStatus"],
] as const;

interface Upgrade {
  name: string;
  count: number;
  key: string;
  revision: string;
}
const pending = ref<Upgrade[]>([]);
const count = computed(() => pending.value.reduce((sum, item) => sum + item.count, 0));

// One choice per installation and provider. An unrelated application release
// or a partial update to the same set of hooks should not ask again.
function dismissed(item: Upgrade): boolean {
  try {
    return localStorage.getItem(item.key) === item.revision;
  } catch {
    return false;
  }
}
function syncDismissals() {
  pending.value = pending.value.filter((item) => !dismissed(item));
}
function dismiss() {
  for (const item of pending.value) {
    try {
      localStorage.setItem(item.key, item.revision);
    } catch {
      // Storage can be disabled. Dismiss in this window anyway.
    }
  }
  pending.value = [];
}
function open() {
  dismiss();
  emit("review");
}
onMounted(async () => {
  if (props.api.isRemote) return;
  window.addEventListener("storage", syncDismissals);
  const checks = await Promise.allSettled(
    providers.map(async ([name, method]) => {
      const status = (await props.api[method]?.()) as
        { status?: string; registered?: string[]; missingHooks?: string[] } | undefined;
      if (status?.status !== "partial" || !status.registered?.length || !status.missingHooks?.length) return;
      return {
        name,
        count: status.missingHooks.length,
        key: `strideterm.hook-update.${method}`,
        revision: JSON.stringify([...status.registered, ...status.missingHooks].sort()),
      };
    }),
  );
  pending.value = checks.flatMap((result) =>
    result.status === "fulfilled" && result.value && !dismissed(result.value) ? [result.value] : [],
  );
});
onBeforeUnmount(() => window.removeEventListener("storage", syncDismissals));
</script>

<style scoped>
.hook-upgrade {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px;
  margin-bottom: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 4px;
  font-size: 12px;
}
.hook-upgrade span,
.hook-upgrade__open {
  grid-column: 1 / -1;
}
.hook-upgrade span {
  color: var(--muted);
}
.hook-upgrade button {
  background: none;
  border: 0;
  padding: 2px 0;
  color: var(--accent);
  cursor: pointer;
  justify-self: start;
  font: inherit;
}
.hook-upgrade .hook-upgrade__dismiss {
  width: 22px;
  color: var(--muted);
  font-size: 16px;
}
.hook-upgrade__open:hover {
  text-decoration: underline;
}
.frame--sidebar-collapsed .hook-upgrade {
  display: none;
}
</style>
