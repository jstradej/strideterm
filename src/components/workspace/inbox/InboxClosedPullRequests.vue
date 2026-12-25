<template>
  <section class="github-inbox__closed" aria-label="Recently closed pull requests">
    <form class="github-pr-lookup__form github-inbox__bar" @submit.prevent="findClosedPullRequests()">
      <CustomSelect
        v-model="lookupConnection"
        aria-label="GitHub connection for closed pull requests"
        :options="
          connections
            .filter((item) => item.enabled !== false)
            .map((item) => ({ value: item.id, label: item.label || item.id }))
        "
      />
      <button
        type="submit"
        class="button"
        :disabled="!lookupConnection || closedBusy"
        title="Read the pull requests you were involved in that closed in the last 30 days"
      >
        {{
          closedBusy && !closedLoadingMore ? "Loading…" : closedPullRequests ? "Refresh closed PRs" : "Load closed PRs"
        }}
      </button>
      <p class="git-card__hint github-inbox__bar-hint">
        Pull requests you were involved in that closed in the last 30 days.
      </p>
    </form>
    <div class="github-inbox__closed-body">
      <GitHubFailureCallout v-if="closedError" :message="closedError" />
      <template v-if="closedPullRequests">
        <p v-if="closedPullRequests.reachedResultLimit" class="git-card__hint" role="status">
          Showing up to {{ closedPullRequests.reachedResultLimit }} recently closed pull requests.
        </p>
        <p v-else-if="closedPullRequests.partial" class="git-card__hint" role="status">Showing partial results.</p>
        <p v-if="!closedPullRequests.items.length" class="azure-empty">No closed pull requests returned.</p>
        <div v-else class="azure-repo-group">
          <article v-for="item in closedPullRequests.items" :key="item.webUrl" class="github-inbox__closed-row">
            <h3>{{ item.repository }}#{{ item.number }} · {{ item.title }}</h3>
            <p>
              {{ item.merged ? "Merged" : "Closed" }} ·
              <time :datetime="item.closedAt">{{ new Date(item.closedAt).toLocaleDateString() }}</time>
            </p>
            <button
              type="button"
              class="button button--ghost"
              title="Show this pull request in Find pull request"
              @click="previewClosedPullRequest(item.webUrl)"
            >
              Preview pull request
            </button>
          </article>
        </div>
        <button
          v-if="closedPullRequests.nextPage"
          type="button"
          :class="['button', 'button--ghost', 'github-inbox__more', closedLoadingMore && 'button--busy']"
          :disabled="closedBusy"
          title="Load the next closed pull requests"
          @click="findClosedPullRequests(closedPullRequests.nextPage)"
        >
          {{ closedLoadingMore ? "Loading…" : "Load more closed PRs" }}
        </button>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import GitHubFailureCallout from "../../common/GitHubFailureCallout.vue";
import { useInboxContext } from "./inbox-context.js";

const {
  findClosedPullRequests,
  lookupConnection,
  connections,
  closedBusy,
  closedLoadingMore,
  closedPullRequests,
  closedError,
  previewClosedPullRequest,
} = useInboxContext();
</script>

<style scoped src="./inbox-pane.css"></style>

<style scoped>
/* Recently closed: a toolbar row like the filter bar, then the results as rows of one group. */
.github-inbox__bar {
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
}
.github-inbox__bar-hint {
  flex: 1 1 200px;
  margin: 0;
  color: var(--inbox-mute);
  font-size: 12px;
}
.github-inbox__closed-body {
  display: grid;
  gap: 8px;
  justify-items: stretch;
  padding: 16px 20px 32px;
  font-size: 12px;
}
.github-inbox__closed-body > p {
  margin: 0;
}
.github-inbox__closed-body > .github-inbox__more {
  justify-self: start;
}
.github-inbox__closed-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 16px;
  padding: 8px 14px;
}
.github-inbox__closed-row + .github-inbox__closed-row {
  border-top: 1px solid var(--border);
}
.github-inbox__closed-row:hover {
  background: rgba(var(--tint), 0.03);
}
.github-inbox__closed-row h3 {
  flex: 1 1 240px;
  min-width: 0;
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.github-inbox__closed-row p {
  margin: 0;
  color: var(--inbox-soft);
  white-space: nowrap;
}
@media (max-width: 768px), (max-height: 500px) {
  /* The bar sits inside the 4px-padded section, the lookup panel does not: both line up with the filter bar. */
  .github-inbox__bar {
    padding: 8px 12px;
  }
  /* Closed rows: the preview button keeps to the right edge when it wraps under the title. */
  .github-inbox__bar > .custom-select {
    flex: 1 1 0;
    --cs-width: 100%;
  }
  .github-inbox__closed-row {
    padding: 8px 12px;
  }
  .github-inbox__closed-body {
    padding: 12px;
  }
}
</style>
