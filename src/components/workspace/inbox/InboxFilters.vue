<template>
  <div v-if="ui" class="azure-inbox__filters">
    <div
      v-if="repoChips.length > 1 || repoFilter.length"
      class="azure-inbox__filter-row"
      role="group"
      aria-label="Repository"
    >
      <span class="azure-inbox__filter-label">{{ repoPrefix || "Repo" }}</span>
      <button
        type="button"
        class="azure-inbox__chip"
        :aria-pressed="!repoFilter.length"
        :title="`Show ${ui.prNoun}s across every project / repository.`"
        @click="repoFilter = []"
      >
        All repos
      </button>
      <button
        v-for="repo in repoChips"
        :key="repo.key"
        type="button"
        class="azure-inbox__chip"
        :aria-pressed="repoFilter.includes(repo.key)"
        :title="`Show ${ui.prNoun}s from ${repo.key}. Pick several repositories to see them together.`"
        @click="repoFilter = toggled(repoFilter, repo.key)"
      >
        {{ repo.label }}
      </button>
    </div>
    <div class="azure-inbox__filter-row azure-inbox__filter-row--split">
      <div
        v-if="ui.hasAuthorFilter && (authorOptions.length > 1 || authorFilter.length)"
        :ref="setAuthorGroup"
        class="azure-inbox__authors"
        role="group"
        aria-label="Author"
      >
        <span class="azure-inbox__filter-label">Author</span>
        <div class="azure-inbox__author-chips">
          <button
            type="button"
            class="azure-inbox__chip"
            :aria-pressed="!authorFilter.length"
            :title="`Show ${ui.prNoun}s from every author.`"
            @click="authorFilter = []"
          >
            All authors
          </button>
          <button
            v-for="author in visibleAuthors"
            :key="author.key"
            type="button"
            class="azure-inbox__chip azure-inbox__chip--counted"
            :aria-pressed="authorFilter.includes(author.key)"
            :title="author.uniqueName || author.login || author.name"
            @click="authorFilter = toggled(authorFilter, author.key)"
          >
            <span>{{ author.label }}</span>
            <span class="azure-inbox__pill">{{ author.count }}</span>
          </button>
        </div>
        <!-- A chip sized to its label, with an invisible CustomSelect laid over it
             to take the clicks and the keyboard; its list is teleported, so it shows. -->
        <label
          v-if="overflowAuthors.length"
          class="azure-inbox__chip azure-inbox__more"
          :data-active="overflowSelected.length ? 'true' : undefined"
          :title="overflowSelected.map((author) => author.uniqueName || author.name).join(', ') || 'More authors'"
        >
          <span class="azure-inbox__more-label">{{ overflowChipLabel }}</span>
          <span v-if="overflowSelected.length === 1" class="azure-inbox__pill">{{ overflowSelected[0].count }}</span>
          <svg class="pr-icon azure-inbox__more-chevron" viewBox="0 0 24 24" aria-hidden="true">
            <path v-for="d in icons.chevronDown" :key="d" :d="d" />
          </svg>
          <!-- Picking an author adds or removes them; the list itself stays on "+N more". -->
          <CustomSelect
            class="azure-inbox__more-select"
            aria-label="More authors"
            model-value=""
            :options="overflowOptions"
            @change="onOverflowPick"
          />
        </label>
        <div :ref="setMeasure" class="azure-inbox__measure" aria-hidden="true">
          <span class="azure-inbox__chip">All authors</span>
          <span v-for="author in authorOptions" :key="author.key" class="azure-inbox__chip azure-inbox__chip--counted">
            <span>{{ author.label }}</span>
            <span class="azure-inbox__pill">{{ author.count }}</span>
          </span>
        </div>
      </div>
      <div v-if="ui?.hasSavedInboxViews && (tabItems(activeTab).length || inboxQuery)" class="github-inbox__query">
        <svg class="pr-icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          v-model="inboxQuery"
          type="search"
          aria-label="Filter loaded pull requests"
          placeholder="Filter loaded pull requests"
          maxlength="120"
        />
      </div>
      <div class="azure-inbox__filter-tools">
        <label class="azure-inbox__tool">
          Sort
          <CustomSelect v-model="sortMode" class="azure-inbox__sort" aria-label="Sort" :options="SORT_OPTIONS" />
        </label>
        <label class="azure-inbox__tool">
          <input v-model="hideDrafts" type="checkbox" />
          Hide drafts
        </label>
        <details
          v-if="ui?.hasSavedInboxViews"
          :ref="setInboxViewsMenu"
          class="github-inbox__saved-views"
          :open="inboxViewsOpen"
          @toggle="inboxViewsOpen = ($event.target as HTMLDetailsElement).open"
          @keydown.esc="inboxViewsOpen = false"
        >
          <summary class="azure-inbox__chip">
            Views
            <span v-if="savedInboxViews.length" class="azure-inbox__pill">{{ savedInboxViews.length }}</span>
            <svg class="pr-icon azure-inbox__more-chevron" viewBox="0 0 24 24" aria-hidden="true">
              <path v-for="d in icons.chevronDown" :key="d" :d="d" />
            </svg>
          </summary>
          <div class="github-inbox__views-panel">
            <p class="github-inbox__views-caption">Saved inbox views</p>
            <ul v-if="savedInboxViews.length" class="plain-list github-pr-lookup__list">
              <li v-for="view in savedInboxViews" :key="view.name">
                <button
                  type="button"
                  class="github-pr-lookup__item"
                  title="Apply the filters saved in this view"
                  @click="applyInboxView(view)"
                >
                  {{ view.name }}
                </button>
                <button
                  type="button"
                  class="github-pr-lookup__remove"
                  :aria-label="`Remove inbox view ${view.name}`"
                  title="Remove this saved view"
                  @click="removeInboxView(view.name)"
                >
                  Remove
                </button>
              </li>
            </ul>
            <p v-else class="git-card__hint">No saved views yet.</p>
            <form class="github-pr-lookup__form" @submit.prevent="saveInboxView">
              <input v-model.trim="inboxViewName" aria-label="Inbox view name" placeholder="View name" maxlength="60" />
              <button
                type="submit"
                class="button"
                :disabled="!canSaveInboxView"
                :title="
                  existingInboxView
                    ? 'Replace the saved view of this name with the current filters'
                    : 'Save the current tab and filters under this name'
                "
              >
                {{ existingInboxView ? "Update view" : "Save view" }}
              </button>
            </form>
          </div>
        </details>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import { useInboxContext } from "./inbox-context.js";

const {
  repoChips,
  repoFilter,
  repoPrefix,
  ui,
  toggled,
  authorOptions,
  authorFilter,
  setAuthorGroup,
  visibleAuthors,
  overflowAuthors,
  overflowSelected,
  overflowChipLabel,
  icons,
  overflowOptions,
  onOverflowPick,
  setMeasure,
  tabItems,
  activeTab,
  inboxQuery,
  sortMode,
  SORT_OPTIONS,
  hideDrafts,
  setInboxViewsMenu,
  inboxViewsOpen,
  savedInboxViews,
  applyInboxView,
  removeInboxView,
  saveInboxView,
  inboxViewName,
  canSaveInboxView,
  existingInboxView,
} = useInboxContext();
</script>

<style scoped src="./inbox-pane.css"></style>

<style scoped>
/* Text filter in the left slot of the filter bar, where the Azure inbox shows its author chips. */
.github-inbox__query {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 140px;
  min-width: 0;
  max-width: 360px;
}
.github-inbox__query input {
  max-width: none;
  padding-left: 27px;
}

/* Saved views: a chip in the filter tools that opens a small menu. */
.github-inbox__saved-views {
  position: relative;
}
.github-inbox__saved-views > summary {
  gap: 4px;
  padding: 0 8px 0 10px;
  border-color: rgba(var(--tint), 0.12);
  list-style: none;
}
.github-inbox__saved-views > summary::-webkit-details-marker {
  display: none;
}
.github-inbox__saved-views[open] > summary {
  background: rgba(var(--tint), 0.1);
  color: var(--text);
}
.github-inbox__views-panel {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  display: grid;
  gap: 6px;
  width: 280px;
  max-width: calc(100vw - 32px);
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel-elevated, var(--panel));
  backdrop-filter: blur(12px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
}
.github-inbox__views-caption {
  margin: 0 0 0 6px;
  color: var(--inbox-mute);
  font-size: 11px;
}
/* The pane's styles live in styles/review.css; these reach into its CustomSelects. */

/* Invisible over the "+N more" chip, so its trigger takes the clicks and the keyboard;
   the list is teleported to <body>, so it stays visible. */
.azure-inbox__more .azure-inbox__more-select {
  position: absolute;
  inset: 0;
  opacity: 0;
}

/* Sized like the native select it replaced, and a fixed width so the row does not
   shift with the picked option. */
.azure-inbox__sort {
  flex: 0 0 auto;
  --cs-width: 160px;
}
@media (max-width: 768px), (max-height: 500px) {
  /* Views shares the search row; Sort and Hide drafts take the next one. */
  .azure-inbox__filter-row--split:has(.github-inbox__saved-views) .azure-inbox__filter-tools {
    display: contents;
  }
  .azure-inbox__filter-row--split:has(.github-inbox__saved-views) .azure-inbox__tool {
    order: 1;
  }
  .github-inbox__query {
    max-width: none;
  }
  .github-inbox__saved-views > summary {
    height: 36px;
  }
  /* The Views chip wraps to the left on a phone: the menu spans the filter bar instead of hanging off the chip. */
  .azure-inbox__filters {
    position: relative;
  }
  .github-inbox__saved-views {
    position: static;
  }
  .github-inbox__views-panel {
    top: calc(100% - 4px);
    right: 12px;
    left: 12px;
    width: auto;
    max-width: none;
  }
  .azure-inbox__sort :deep(.custom-select__button) {
    min-height: 36px;
  }
}
</style>
