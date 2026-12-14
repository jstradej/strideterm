<template>
  <section class="provider-connections">
    <header>
      <h2 class="settings-section-heading">Connections</h2>
      <button type="button" class="button button--small" :disabled="busy" @click="emit('edit', provider.id, '')">
        Add connection
      </button>
    </header>
    <p v-if="!connections.length">No {{ provider.label }} connections in this profile.</p>
    <article v-for="connection in connections" :key="connection.id">
      <div>
        <strong>{{ connection.label }}</strong>
        <p>
          {{
            [connection.hostUrl || connection.orgUrl, connection.currentUserLogin || connection.login]
              .filter(Boolean)
              .join(" · ")
          }}
        </p>
        <p v-if="connection.enabled === false">Disabled</p>
        <p v-else-if="connection.status === 'error'" class="error">{{ connection.lastError || "Connection failed" }}</p>
        <p v-else-if="connection.status === 'ok'">Connected</p>
      </div>
      <div class="actions">
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="busy"
          @click="emit('edit', provider.id, connection.id)"
        >
          Edit
        </button>
        <button
          type="button"
          class="button button--ghost button--small danger"
          :disabled="busy"
          @click="remove(connection.id)"
        >
          Delete
        </button>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import type { ReviewProviderId, ReviewProviderInfo } from "../../../../electron/shared/review-providers.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";

interface Connection {
  id: string;
  profileId?: string;
  label: string;
  hostUrl?: string;
  orgUrl?: string;
  currentUserLogin?: string;
  login?: string;
  enabled?: boolean;
  status?: string;
  lastError?: string;
}

const props = defineProps<{ provider: ReviewProviderInfo }>();
const emit = defineEmits<{ edit: [provider: ReviewProviderId, id: string] }>();
const app = useAppStore();
const notifications = useNotificationStore();
const busy = ref(false);
const connections = computed(() => {
  const all: Connection[] = app.providerState(props.provider.workspaceKind).connections ?? [];
  const profile = app.myActiveProfileId || "default";
  return all.filter((connection) => (connection.profileId || "default") === profile);
});

async function remove(id: string) {
  const actions = {
    github: app.deleteGitHubConnection,
    gitlab: app.deleteGitLabConnection,
    gitea: app.deleteGiteaConnection,
    "azure-devops": app.deleteAzureConnection,
  } satisfies Record<ReviewProviderId, (_id: string) => Promise<void>>;
  busy.value = true;
  try {
    await notifications.runWithToast("Delete connection failed", () => actions[props.provider.id](id));
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
header,
article,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: space-between;
}
article {
  border-top: 1px solid var(--border);
  padding: 14px 0;
  overflow-wrap: anywhere;
}
p {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 13px;
}
.error {
  color: var(--danger);
}
</style>
