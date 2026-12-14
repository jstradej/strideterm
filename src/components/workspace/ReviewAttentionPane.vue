<template>
  <section class="review-attention" aria-label="Waiting on me">
    <div class="azure-inbox__filters review-attention__filters">
      <CustomSelect v-model="preferences.provider" aria-label="Filter by provider" :options="providerOptions" />
      <CustomSelect v-model="preferences.account" aria-label="Filter by connection" :options="accountOptions" />
      <CustomSelect v-model="preferences.repository" aria-label="Filter by repository" :options="repositoryOptions" />
      <CustomSelect v-model="preferences.reason" aria-label="Filter by reason" :options="reasonOptions" />
    </div>
    <p v-if="!profileId" role="status" class="azure-empty">Waiting for the active profile.</p>
    <p v-else-if="waitingForProvider" role="status" class="azure-empty">Loading available provider inboxes…</p>
    <p v-else-if="!visibleRows.length" class="azure-empty">
      {{ hasFilters ? "No reviews match these filters." : "Nothing is waiting on you." }}
    </p>
    <div v-if="visibleRows.length" class="review-attention__body">
      <ul class="azure-repo-group review-attention__list">
        <li v-for="row in visibleRows" :key="row.key" class="review-attention__row">
          <div class="review-attention__main">
            <h3>{{ providerInfo(row.provider)?.prIdPrefix }}{{ row.number }} {{ row.title }}</h3>
            <p>{{ providerInfo(row.provider)?.label }} · {{ row.accountLabel }} · {{ row.repositoryLabel }}</p>
            <p>
              {{ row.reasons.map((reason) => reasonLabel(reason, row.provider)).join(" · ") }}
              <template v-if="row.activityAt">
                · <time :datetime="row.activityAt">{{ formatDate(row.activityAt) }}</time></template
              >
              <template v-if="row.stale"> · Last sync failed, showing earlier data</template>
              <template v-else-if="row.partial"> · Some results could not be loaded</template>
            </p>
          </div>
          <div class="review-attention__actions">
            <a
              v-if="row.webUrl"
              class="button button--ghost review-attention__link"
              :href="row.webUrl"
              target="_blank"
              rel="noopener noreferrer"
            >
              Open on {{ providerInfo(row.provider)?.label }}
            </a>
            <button type="button" class="button button--ghost" :disabled="opening" @click="$emit('open-review', row)">
              Open review
            </button>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { reviewProviderInfo, providerFromWorkspaceKind } from "../../../electron/shared/review-providers.js";
import { useAppStore } from "../../stores/app.js";
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import {
  projectReviewAttention,
  reviewAttentionFiltersSchema,
  reviewAttentionProviders,
  type ReviewAttentionProvider,
  type ReviewAttentionReason,
  type ReviewAttentionRow,
} from "../../lib/review-attention.js";
import CustomSelect from "../common/CustomSelect.vue";

defineProps<{ opening: boolean }>();
defineEmits<{ (event: "open-review", item: ReviewAttentionRow): void }>();

const appStore = useAppStore();
const availableProviders = computed(() =>
  reviewAttentionProviders.filter(
    (provider) => provider.knownToLegacyClients || appStore.payload?.[provider.payloadKey],
  ),
);
useResourceInterest(() => availableProviders.value.map((provider) => provider.inboxResourceKey));
const profileId = computed(() => appStore.myActiveProfileId || "");
const draftContexts = computed(
  () => (appStore.payload?.reviewBridge as { pullRequests?: Record<string, unknown> } | undefined)?.pullRequests,
);
const providers = computed(() =>
  Object.fromEntries(
    availableProviders.value.map((provider) => [provider.workspaceKind, appStore.providerState(provider.id)]),
  ),
);
const waitingForProvider = computed(
  () =>
    appStore.isRemoteTransport &&
    Object.values(providers.value).some(
      (state) =>
        !Array.isArray(state?.inbox?.recentlyUpdated) &&
        Array.isArray(state?.connections) &&
        state.connections.some(
          (connection: { profileId?: string; enabled?: boolean }) =>
            (connection.profileId || "default") === profileId.value && connection.enabled !== false,
        ),
    ),
);
const rows = computed(() =>
  projectReviewAttention(providers.value, profileId.value, (prKey) => draftContexts.value?.[prKey]),
);

function providerInfo(kind: ReviewAttentionProvider) {
  return reviewProviderInfo(providerFromWorkspaceKind(kind));
}
const reasonLabels: Record<ReviewAttentionReason, string> = {
  review: "Review requested",
  checks: "Failed checks on my changes",
  discussion: "Unread discussion",
  draft: "Draft to publish",
};
function reasonLabel(reason: ReviewAttentionReason, provider: ReviewAttentionProvider) {
  if (reason !== "checks") return reasonLabels[reason];
  return `My ${providerInfo(provider)?.prNounShort} has failed checks`;
}
const preferences = ref(reviewAttentionFiltersSchema.parse({}));
const preferenceKey = computed(() => profileId.value && `strideterm-review-attention-v1:${profileId.value}`);
watch(
  preferenceKey,
  (key) => {
    try {
      const parsed = reviewAttentionFiltersSchema.safeParse(JSON.parse(key ? localStorage.getItem(key) || "{}" : "{}"));
      preferences.value = parsed.success ? parsed.data : reviewAttentionFiltersSchema.parse({});
    } catch {
      preferences.value = reviewAttentionFiltersSchema.parse({});
    }
  },
  { immediate: true, flush: "sync" },
);
watch(
  preferences,
  (filters) => {
    if (!preferenceKey.value) return;
    try {
      localStorage.setItem(preferenceKey.value, JSON.stringify(filters));
    } catch {
      // Filters still apply in this pane if local storage is unavailable.
    }
  },
  { deep: true, flush: "sync" },
);

const providerOptions = computed(() => [
  { value: "", label: "All providers" },
  ...availableProviders.value.map(({ workspaceKind: value, label }) => ({ value, label })),
]);
const reasonOptions = [
  { value: "", label: "All reasons" },
  ...Object.entries(reasonLabels).map(([value, label]) => ({ value, label })),
];
function facetOptions(
  key: "accountKey" | "repositoryKey",
  label: "accountLabel" | "repositoryLabel",
  unset: string,
  current: string,
  unavailable: string,
) {
  const values = new Map<string, string>();
  for (const row of rows.value) {
    values.set(row[key], key === "repositoryKey" ? `${row[label]} · ${row.scopeLabel}` : row[label]);
  }
  if (current && !values.has(current)) values.set(current, unavailable);
  return [{ value: "", label: unset }, ...Array.from(values, ([value, title]) => ({ value, label: title }))];
}
const accountOptions = computed(() =>
  facetOptions(
    "accountKey",
    "accountLabel",
    "All connections",
    preferences.value.account,
    "Saved connection (no reviews now)",
  ),
);
const repositoryOptions = computed(() =>
  facetOptions(
    "repositoryKey",
    "repositoryLabel",
    "All repositories",
    preferences.value.repository,
    "Saved repository (no reviews now)",
  ),
);
const hasFilters = computed(() => Object.values(preferences.value).some(Boolean));
const visibleRows = computed(() => {
  const { provider, account, repository, reason } = preferences.value;
  return rows.value.filter(
    (row) =>
      (!provider || provider === row.provider) &&
      (!account || account === row.accountKey) &&
      (!repository || repository === row.repositoryKey) &&
      (!reason || row.reasons.includes(reason)),
  );
});
function formatDate(value: string) {
  return new Date(value).toLocaleString();
}
</script>

<style scoped>
/* The filter bar is the inbox's (.azure-inbox__filters); the rows sit in one bordered group like the PR list. */
.review-attention__filters {
  --cs-width: auto;
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
}
.review-attention__filters :deep(.custom-select__button) {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.review-attention__body {
  padding: 16px 20px 32px;
}
.review-attention__list {
  display: block;
  margin: 0;
  padding: 0;
  list-style: none;
}
.review-attention__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 8px 14px;
  font-size: 12px;
}
.review-attention__row + .review-attention__row {
  border-top: 1px solid var(--border);
}
.review-attention__row:hover {
  background: rgba(var(--tint), 0.03);
}
.review-attention__main {
  flex: 1 1 320px;
  min-width: 0;
}
.review-attention__main h3 {
  margin: 0 0 2px;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.review-attention__main p {
  margin: 0;
  color: var(--inbox-soft, var(--muted));
  overflow-wrap: anywhere;
}
.review-attention__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.review-attention__actions .button {
  padding: 5px 12px;
  font-size: 12px;
  white-space: nowrap;
}
.review-attention__link {
  text-decoration: none;
}
@media (max-width: 768px), (max-height: 500px) {
  .review-attention__body {
    padding: 12px;
  }
  /* Even columns instead of ragged rows: two on a portrait phone, all four in landscape. */
  .review-attention__filters {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    --cs-width: 100%;
  }
  .review-attention__filters :deep(.custom-select__button) {
    min-height: 36px;
  }
  .review-attention__row {
    padding: 8px 12px;
  }
  .review-attention__actions .button {
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    min-height: 36px;
  }
}
</style>
