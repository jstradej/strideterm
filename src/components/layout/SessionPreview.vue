<template>
  <section
    ref="panel"
    class="session-preview"
    role="dialog"
    aria-modal="true"
    aria-label="Terminal preview"
    tabindex="-1"
    @keydown.tab.stop.prevent="cycleFocus"
    @keydown.esc.stop.prevent="emit('back')"
    @keydown.left.stop.prevent="emit('back')"
    @keydown.enter.self.prevent="emit('open')"
  >
    <header>
      <button type="button" aria-label="Back to sessions" title="Back to sessions (← or Esc)" @click="emit('back')">
        <ArrowLeft :size="17" />
      </button>
      <div>
        <strong>{{ title }}</strong>
        <small>{{ detail }}</small>
      </div>
      <button type="button" aria-label="Refresh preview" title="Refresh preview" :disabled="loading" @click="refresh">
        <RefreshCw :size="16" />
      </button>
      <button type="button" class="open" title="Open terminal (Enter)" @click="emit('open')">Open</button>
    </header>
    <p v-if="loading || !text" role="status">
      {{ loading ? "Loading preview…" : error || "No terminal output available." }}
    </p>
    <pre v-else ref="output" dir="ltr" tabindex="0" @keydown.enter.prevent="emit('open')">{{ text }}</pre>
    <footer>Read-only snapshot · ← Back · ↵ Open</footer>
  </section>
</template>
<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { ArrowLeft, RefreshCw } from "@lucide/vue";
import { Terminal } from "@xterm/xterm";
import { terminalTail } from "../../app/terminal-text-snapshot.js";
import { terminalVtExtensions } from "../../app/terminal-options.js";
import { useAppStore } from "../../stores/app.js";
import { useTerminalStore } from "../../stores/terminal.js";
import { useNotificationStore } from "../../stores/notifications.js";

const props = defineProps<{ sessionId: string; title: string; detail: string }>();
const emit = defineEmits<{ back: []; open: [] }>();
const store = useAppStore();
const terminals = useTerminalStore();
const notifications = useNotificationStore();
const panel = ref<HTMLElement>();
const output = ref<HTMLElement>();
const text = ref("");
const error = ref("");
const loading = ref(false);
let disposed = false;

function cycleFocus(event: KeyboardEvent) {
  const elements = Array.from(panel.value!.querySelectorAll<HTMLElement>("button:enabled, pre"));
  const at = elements.findIndex((element) => element === document.activeElement);
  const next = event.shiftKey ? (at <= 0 ? elements.length - 1 : at - 1) : (at + 1) % elements.length;
  elements[next].focus();
}

async function refresh() {
  if (loading.value) return;
  panel.value?.focus({ preventScroll: true });
  loading.value = true;
  error.value = "";
  text.value = "";
  const api = store.getApi();
  const view = terminals.views.get(props.sessionId);
  try {
    // A parked remote pane may have stopped receiving output. Read one snapshot,
    // without attaching a viewer, starting a PTY or sending parser replies.
    if (view?.opened && (!api?.isRemote || view.mount.isConnected)) {
      text.value = terminalTail(view.term.buffer.active, 80);
    } else {
      const replay = await api?.getTerminalReplay?.(props.sessionId);
      if (disposed || !replay?.data) return;
      const parser = new Terminal({
        cols: view?.term.cols || 120,
        rows: view?.term.rows || 40,
        scrollback: 80,
        disableStdin: true,
        vtExtensions: terminalVtExtensions,
      });
      try {
        await new Promise<void>((resolve) => parser.write(replay.data, resolve));
        if (!disposed) text.value = terminalTail(parser.buffer.active, 80);
      } finally {
        parser.dispose();
      }
    }
  } catch (reason) {
    if (!disposed) {
      error.value = "Could not load this preview.";
      notifications.showError("Could not load terminal preview", reason);
    }
  } finally {
    loading.value = false;
    await nextTick();
    if (!disposed) {
      if (output.value) output.value.scrollTop = output.value.scrollHeight;
      if (document.activeElement === panel.value) output.value?.focus({ preventScroll: true });
    }
  }
}

onMounted(refresh);
onBeforeUnmount(() => {
  disposed = true;
});
</script>
<style scoped>
.session-preview {
  width: min(940px, 94vw);
  max-height: var(--search-space);
  display: flex;
  flex-direction: column;
  background: var(--panel-elevated, var(--bg));
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 18px 70px #0006;
  outline: none;
}
header,
footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
}
header div {
  flex: 1;
  min-width: 0;
}
header strong,
header small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
header small,
footer,
p {
  color: var(--muted);
  font-size: 12px;
}
button {
  background: transparent;
  color: inherit;
  border: 1px solid var(--border);
  border-radius: 6px;
  display: grid;
  place-items: center;
  min-width: 40px;
  min-height: 40px;
  cursor: pointer;
}
button.open {
  padding-inline: 12px;
  border-color: var(--accent);
}
button:hover {
  background: color-mix(in srgb, var(--accent) 15%, transparent);
}
pre,
p {
  margin: 0;
  padding: 14px;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--surface-term);
  border-block: 1px solid var(--border);
}
pre {
  font:
    13px/1.45 "JetBrainsMono NFM",
    monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  outline: none;
}
@media (pointer: coarse), (max-height: 440px) {
  footer {
    display: none;
  }
}
</style>
