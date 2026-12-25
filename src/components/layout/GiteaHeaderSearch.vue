<template>
  <section class="gitea-header-search" aria-label="Gitea issue search">
    <div v-if="!selected" class="gitea-header-search__filters">
      <CustomSelect
        :model-value="connectionId"
        aria-label="Gitea connection"
        :options="
          connections.map((connection) => ({
            value: connection.id,
            label: connection.label || connection.hostUrl || connection.id,
          }))
        "
        @update:model-value="connectionId = String($event ?? '')"
      />
      <CustomSelect
        :model-value="repository"
        aria-label="Gitea search repository"
        :disabled="!connectionId || repositoriesLoading"
        :options="[
          { value: '', label: 'All repositories' },
          ...repositories.map((entry) => ({ value: entry.fullName, label: entry.fullName })),
        ]"
        @update:model-value="repository = String($event ?? '')"
      />
    </div>
    <p v-if="repositoryError" class="gitea-header-search__notice" role="status">{{ repositoryError }}</p>
    <p v-if="busy" class="gitea-header-search__notice" role="status">Searching Gitea issues…</p>
    <p v-else-if="error" class="gitea-header-search__notice gitea-header-search__notice--error" role="alert">
      {{ error }}
    </p>
    <p v-else-if="!query.trim() || query.trim().length < 2" class="gitea-header-search__notice" role="status">
      Enter at least 2 characters to search Gitea issues.
    </p>
    <p v-else-if="!results.length && searchedQuery === query.trim()" class="gitea-header-search__notice" role="status">
      No Gitea issues found.
    </p>
    <ul v-if="!selected && results.length" class="gitea-header-search__results">
      <li v-for="issue in results" :key="`${connectionId}:${issue.repositoryName}#${issue.number}`">
        <button type="button" class="gitea-header-search__result" @click="openIssue(issue)">
          <strong>{{ issue.title }}</strong>
          <span>{{ issue.repositoryName }}#{{ issue.number }} · {{ issue.state }}</span>
        </button>
        <button
          v-if="canStartDevelopment"
          type="button"
          class="gitea-header-search__start button button--ghost"
          :disabled="!issue.repositoryName"
          title="Create a branch and workspace for this issue"
          @click="startDevelopment(issue)"
        >
          Start development
        </button>
      </li>
    </ul>
    <article v-if="selected" class="gitea-header-search__detail">
      <header>
        <button type="button" class="button button--ghost" :disabled="busy" @click="selected = null">
          Back to results
        </button>
        <a :href="selected.webUrl" target="_blank" rel="noopener noreferrer" aria-label="Open issue on Gitea">↗</a>
      </header>
      <p v-if="busy" role="status">Loading issue…</p>
      <p v-if="error" class="gitea-header-search__notice gitea-header-search__notice--error" role="alert">
        {{ error }}
      </p>
      <template v-if="selected.issue">
        <h3>{{ selected.issue.title }}</h3>
        <p>{{ selected.repositoryName }}#{{ selected.issue.number }} · {{ selected.issue.state }}</p>
        <p v-if="selected.issue.user?.login">Opened by {{ selected.issue.user.login }}</p>
        <p v-if="selected.issue.labels?.length">
          Labels: {{ selected.issue.labels.map((label) => label.name).join(", ") }}
        </p>
        <pre v-if="selected.issue.body" class="gitea-header-search__body">{{ selected.issue.body }}</pre>
        <button v-if="canStartDevelopment" type="button" class="button" @click="startDevelopment(selected)">
          Start development
        </button>
      </template>
    </article>
    <p v-if="partial" class="gitea-header-search__notice" role="status">Showing a partial result set.</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { GiteaIssue } from "../../../electron/backend/gitea-api.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { canStartProviderIssueDevelopment } from "../../lib/issue-development.js";
import CustomSelect from "../common/CustomSelect.vue";

type GiteaConnection = {
  id: string;
  label?: string;
  hostUrl?: string;
  enabled?: boolean;
  profileId?: string;
};
type GiteaRepository = { fullName: string };
type GiteaIssueResult = GiteaIssue & { repositoryName: string; html_url: string };
type GiteaSearchResult = { items: GiteaIssueResult[]; partial: boolean };
type SelectedGiteaIssue = GiteaIssueResult & { webUrl: string; issue?: GiteaIssue };

const props = defineProps<{ query: string; profileId: string }>();
const emit = defineEmits<{ startDevelopment: [] }>();
const store = useAppStore();
const notifications = useNotificationStore();
const connections = computed(() => {
  const settings = store.payload?.appState?.settings?.integrations?.gitea as
    { connections?: GiteaConnection[] } | undefined;
  const snapshot = store.payload?.gitea as { connections?: GiteaConnection[] } | undefined;
  return (settings?.connections || snapshot?.connections || []).filter(
    (connection) => connection.enabled !== false && (connection.profileId || "default") === props.profileId,
  );
});
const connectionId = ref("");
const repository = ref("");
const repositories = ref<GiteaRepository[]>([]);
const repositoriesLoading = ref(false);
const repositoryError = ref("");
const results = ref<GiteaIssueResult[]>([]);
const selected = ref<SelectedGiteaIssue | null>(null);
const busy = ref(false);
const error = ref("");
const partial = ref(false);
const searchedQuery = ref("");
const canStartDevelopment = computed(() => canStartProviderIssueDevelopment("gitea", store.getApi(), store.payload));
let repositoryGeneration = 0;
let searchGeneration = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  connections,
  (items) => {
    if (items.some((connection) => connection.id === connectionId.value)) return;
    const active = store.payload?.appState?.workspaces?.find(
      (workspace) => workspace.id === store.activeWorkspace?.id && workspace.review?.provider === "gitea",
    )?.review?.connectionId;
    connectionId.value = items.find((connection) => connection.id === active)?.id || items[0]?.id || "";
  },
  { immediate: true },
);

async function loadRepositories(id: string): Promise<void> {
  const current = ++repositoryGeneration;
  repositories.value = [];
  repository.value = "";
  repositoryError.value = "";
  if (!id) return;
  repositoriesLoading.value = true;
  try {
    const result = await store.giteaRequest<{ repositories: GiteaRepository[] }>({
      operation: "repositories",
      connectionId: id,
    });
    if (current !== repositoryGeneration) return;
    repositories.value = result.repositories || [];
  } catch (cause) {
    if (current !== repositoryGeneration) return;
    repositoryError.value = userFacingMessage(cause, "Could not load Gitea repositories.");
    notifications.showError("Could not load Gitea repositories", cause);
  } finally {
    if (current === repositoryGeneration) repositoriesLoading.value = false;
  }
}

async function searchNow(): Promise<void> {
  if (searchTimer) clearTimeout(searchTimer);
  const query = props.query.trim();
  const connection = connectionId.value;
  const current = ++searchGeneration;
  selected.value = null;
  error.value = "";
  results.value = [];
  partial.value = false;
  searchedQuery.value = "";
  if (query.length < 2 || !connection) {
    busy.value = false;
    return;
  }
  busy.value = true;
  try {
    const result = await store.giteaRequest<GiteaSearchResult>({
      operation: "issues",
      connectionId: connection,
      ...(repository.value && { repository: repository.value }),
      query,
      state: "all",
    });
    if (current !== searchGeneration) return;
    results.value = result.items || [];
    partial.value = result.partial;
    searchedQuery.value = query;
  } catch (cause) {
    if (current !== searchGeneration) return;
    error.value = userFacingMessage(cause, "Could not search Gitea issues.");
    notifications.showError("Could not search Gitea issues", cause);
  } finally {
    if (current === searchGeneration) busy.value = false;
  }
}

function scheduleSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  const query = props.query.trim();
  if (query.length < 2 || !connectionId.value) {
    searchGeneration++;
    selected.value = null;
    results.value = [];
    searchedQuery.value = "";
    busy.value = false;
    return;
  }
  error.value = "";
  busy.value = true;
  searchTimer = setTimeout(() => void searchNow(), 450);
}

async function openIssue(item: GiteaIssueResult): Promise<void> {
  if (searchTimer) clearTimeout(searchTimer);
  selected.value = { ...item, webUrl: item.html_url };
  error.value = "";
  busy.value = true;
  const current = ++searchGeneration;
  try {
    const result = await store.giteaRequest<{ issue: GiteaIssue }>({
      operation: "issue",
      connectionId: connectionId.value,
      repository: item.repositoryName,
      number: item.number,
    });
    if (current === searchGeneration && selected.value)
      selected.value = { ...item, webUrl: item.html_url, issue: result.issue };
  } catch (cause) {
    if (current !== searchGeneration) return;
    error.value = userFacingMessage(cause, "Could not load the Gitea issue.");
    notifications.showError("Could not load the Gitea issue", cause);
  } finally {
    if (current === searchGeneration) busy.value = false;
  }
}

function startDevelopment(issue: GiteaIssueResult | SelectedGiteaIssue): void {
  try {
    store.openGiteaIssueDevelopment({
      connectionId: connectionId.value,
      repository: issue.repositoryName,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
    });
    emit("startDevelopment");
  } catch (cause) {
    notifications.showError("Could not start Gitea issue development", cause);
  }
}

watch(connectionId, (id) => void loadRepositories(id));
watch([() => props.query, connectionId, repository], scheduleSearch, { immediate: true });
onMounted(() => void loadRepositories(connectionId.value));
onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
  searchGeneration++;
  repositoryGeneration++;
});

defineExpose({ searchNow });
</script>

<style scoped>
.gitea-header-search {
  min-width: 0;
  padding: 8px;
}
.gitea-header-search__filters {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}
.gitea-header-search__filters > :deep(*) {
  min-width: 0;
  flex: 1;
}
.gitea-header-search__notice {
  margin: 8px 0;
  color: var(--text-muted);
}
.gitea-header-search__notice--error {
  color: var(--danger);
}
.gitea-header-search__results {
  display: grid;
  gap: 4px;
  max-height: 320px;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}
.gitea-header-search__results li {
  display: flex;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--border-subtle);
}
.gitea-header-search__result {
  display: grid;
  flex: 1;
  gap: 3px;
  min-width: 0;
  padding: 8px;
  border: 0;
  color: inherit;
  text-align: left;
  background: transparent;
  cursor: pointer;
}
.gitea-header-search__result span,
.gitea-header-search__detail p {
  color: var(--text-muted);
}
.gitea-header-search__start {
  flex-shrink: 0;
}
.gitea-header-search__detail {
  max-height: 420px;
  overflow: auto;
  padding: 8px;
}
.gitea-header-search__detail header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.gitea-header-search__detail h3 {
  margin: 12px 0 4px;
}
.gitea-header-search__body {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
}
</style>
