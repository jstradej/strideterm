<template>
  <section v-if="rows.length" class="dev-servers" aria-label="Local dev servers">
    <p class="eyebrow">Local dev servers</p>
    <div v-for="row in rows" :key="row.sessionId + ':' + row.port" class="dev-servers__row">
      <span :title="row.label">{{ row.label }}</span>
      <strong v-if="row.conflict" role="status">:{{ row.port }} in use</strong>
      <button
        v-else
        type="button"
        :title="'Open ' + row.origin + ' in the built-in Browser'"
        @click="openDevServer(row)"
      >
        :{{ row.port }}
      </button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { LocalDevServer } from "../../../electron/shared/dev-server-detection.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";

const store = useAppStore();
const notifications = useNotificationStore();
const servers = ref<LocalDevServer[]>([]);
const rows = computed(() =>
  servers.value.flatMap((server) => {
    const workspace = store.filteredWorkspaces.find((item) => item.id === server.workspaceId);
    if (!workspace || (workspace.profileId || "default") !== (store.myActiveProfileId || "default")) return [];
    return [
      {
        ...server,
        label: workspace.name + " · " + server.title,
        origin: server.scheme + "://" + server.host + ":" + server.port,
      },
    ];
  }),
);

watch(
  () => store.myActiveProfileId,
  (_, __, onCleanup) => {
    servers.value = [];
    const api = store.getApi();
    if (api?.isRemote || !api?.listLocalDevServers) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    onCleanup(() => {
      active = false;
      clearTimeout(timer);
    });
    async function refresh() {
      try {
        const next = await api.listLocalDevServers!();
        if (active) servers.value = next;
      } catch {
        // A closed window or unavailable desktop bridge cannot vouch for a listener.
        if (active) servers.value = [];
      } finally {
        if (active) timer = setTimeout(refresh, 4000);
      }
    }
    void refresh();
  },
  { immediate: true },
);

async function openDevServer(server: LocalDevServer & { origin: string }) {
  try {
    await store.activateWorkspace(server.workspaceId);
    await store.quickAddTemplateTab(server.origin, ":" + server.port, "", { workspaceId: server.workspaceId });
  } catch (error) {
    notifications.showError("Could not open local server", error, { workspaceId: server.workspaceId });
  }
}
</script>
<style scoped>
.dev-servers {
  margin: 4px 8px 8px;
  max-height: 160px;
  overflow: auto;
  flex-shrink: 0;
}
.dev-servers p {
  margin: 4px 0;
}
.dev-servers__row {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  padding: 2px 0;
}
.dev-servers__row span {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.dev-servers__row button {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 2px 6px;
  font: inherit;
  cursor: pointer;
}
.dev-servers__row button:hover {
  border-color: currentColor;
}
.dev-servers__row strong {
  color: var(--warning, #ce9139);
  font-weight: 500;
}
</style>
