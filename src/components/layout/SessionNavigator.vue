<template>
  <div v-if="open" class="navigator-backdrop" @mousedown.self="close">
    <section class="navigator" role="dialog" aria-modal="true" aria-label="Session navigator">
      <input ref="input" v-model="query" aria-label="Search workspaces and tabs" placeholder="Search workspaces, tabs, folders, branches, agents…" @keydown="onKeydown" />
      <div class="navigator__results" role="listbox" aria-label="Search results">
        <button v-for="(row, index) in rows" :key="row.key" type="button" role="option" :aria-selected="index === selected" :class="{ 'navigator__row--selected': index === selected }" @mouseenter="selected = index" @click="choose(row)">
          <span>{{ row.title }}</span><small>{{ row.detail }}</small>
        </button>
        <p v-if="!rows.length">No matching sessions</p>
      </div>
      <footer>↑ ↓ Navigate · Enter Open · Esc Close</footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useAppStore } from "../../stores/app.js";
import { getWorkspaceTabs } from "../../app/selectors.js";

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();
const store = useAppStore();
const input = ref<HTMLInputElement | null>(null);
const query = ref("");
const selected = ref(0);
type Row = { key: string; workspaceId: string; viewId?: string; title: string; detail: string };
const rows = computed<Row[]>(() => {
  const q = query.value.trim().toLowerCase();
  return store.filteredWorkspaces.flatMap((ws: any) => {
    if (ws.kind === "group") return [];
    const git = (store.payload as any)?.gitSummaries?.[ws.id] || (store.payload as any)?.git?.snapshots?.[ws.id] || {};
    const branch = git.branch || ws.gitBranch || ws.branch || "";
    const workspaceTitle = ws.name || ws.title || ws.cwd || "Workspace";
    const workspace: Row = { key: `ws:${ws.id}`, workspaceId: ws.id, title: workspaceTitle, detail: [ws.cwd, branch, ws.lastWorkedAt ? `Active ${new Date(ws.lastWorkedAt).toLocaleString()}` : ""].filter(Boolean).join(" · ") || "Workspace" };
    const sessions = (ws.panels || []).map((panel: any) => {
      const sessionId = `${ws.id}:${panel.id}`;
      const signal = (store.payload as any)?.attention?.sessions?.[sessionId];
      return { sessionId, panelId: panel.id, title: panel.title || panel.name || "Terminal", status: signal?.programStatus || signal?.activity || "idle" };
    });
    const tabs = getWorkspaceTabs({
      workspace: { workspace: { ...ws, sessions }, sessions } as any,
      payload: store.payload as any,
      hiddenViewIds: new Set(),
      isContainerRunning: (container: any) => container?.state === "running",
    });
    const agentText = (ws.panels || []).map((panel: any) => [panel.agent, panel.agentName, panel.provider, panel.launch?.command, panel.command].filter(Boolean).join(" ")).join(" ");
    const base = [workspaceTitle, ws.cwd, branch, agentText].filter(Boolean).join(" ").toLowerCase();
    const results: Row[] = [];
    if (!q || base.includes(q)) results.push(workspace);
    for (const tab of tabs) {
      const panel = (ws.panels || []).find((entry: any) => tab.id === `${ws.id}:${entry.id}` || tab.id.endsWith(`:${entry.id}`));
      const agent = panel?.agent || panel?.agentName || panel?.provider || panel?.launch?.command || "";
      const sessionId = `${ws.id}:${panel?.id || ""}`;
      const signal = (store.payload as any)?.attention?.sessions?.[sessionId];
      const lastActivity = signal?.lastActivityAt || signal?.lastChangeAt || panel?.lastActivityAt || ws.lastWorkedAt;
      const status = signal?.programStatus || signal?.activity || tab.status || tab.type || "Tab";
      const search = `${tab.title} ${status} ${tab.type || ""} ${agent}`.toLowerCase();
      if (!q || search.includes(q) || base.includes(q)) {
        results.push({ key: `tab:${tab.id}`, workspaceId: ws.id, viewId: tab.id, title: tab.title, detail: [workspaceTitle, agent, status, lastActivity ? `Active ${new Date(lastActivity).toLocaleString()}` : ""].filter(Boolean).join(" · ") });
      }
    }
    return results;
  }).slice(0, 40);
});
watch(() => props.open, async (open) => { if (open) { query.value = ""; selected.value = 0; await nextTick(); input.value?.focus(); } });
watch(rows, () => { selected.value = Math.min(selected.value, Math.max(0, rows.value.length - 1)); });
function close() { emit("close"); }
async function choose(row: Row) {
  if (row.workspaceId !== store.myActiveWorkspaceId) await store.activateWorkspace(row.workspaceId);
  if (row.viewId) await store.activateView(row.viewId);
  close();
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") { event.preventDefault(); close(); }
  else if (event.key === "ArrowDown" && rows.value.length) { event.preventDefault(); selected.value = (selected.value + 1) % rows.value.length; }
  else if (event.key === "ArrowUp" && rows.value.length) { event.preventDefault(); selected.value = (selected.value - 1 + rows.value.length) % rows.value.length; }
  else if (event.key === "Enter" && rows.value[selected.value]) { event.preventDefault(); void choose(rows.value[selected.value]); }
}
</script>

<style scoped>
.navigator-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: start center; padding: 12vh 1rem 1rem; background: #0008; }
.navigator { width: min(42rem, 100%); overflow: hidden; border: 1px solid var(--border-color, #555); border-radius: 10px; background: var(--surface, #222); box-shadow: 0 16px 48px #0008; }
.navigator input { box-sizing: border-box; width: 100%; padding: 1rem; border: 0; border-bottom: 1px solid var(--border-color, #555); color: inherit; background: transparent; font: inherit; outline: none; }
.navigator__results { max-height: 55vh; overflow: auto; padding: .35rem; }
.navigator__results button { display: flex; width: 100%; flex-direction: column; align-items: flex-start; gap: .2rem; padding: .65rem .75rem; border: 0; border-radius: 6px; color: inherit; background: transparent; text-align: left; }
.navigator__results button.navigator__row--selected { background: var(--hover-bg, #ffffff18); }
.navigator__results small, .navigator footer { opacity: .7; }
.navigator__results p, .navigator footer { padding: .5rem .75rem; }
.navigator footer { border-top: 1px solid var(--border-color, #555); font-size: .8rem; }
</style>
