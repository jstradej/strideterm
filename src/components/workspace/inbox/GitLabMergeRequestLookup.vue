<template>
  <section class="github-pr-lookup" aria-label="Find a GitLab merge request">
    <form class="github-pr-lookup__form" @submit.prevent="searchGitLabByTitle()">
      <CustomSelect
        v-model="lookupConnection"
        aria-label="GitLab connection"
        :options="
          connections
            .filter((item) => item.enabled !== false)
            .map((item) => ({ value: item.id, label: item.label || item.id }))
        "
      />
      <input
        v-model.trim="gitlabSearchQuery"
        aria-label="Merge request title keywords"
        placeholder="Title keywords"
        maxlength="120"
      />
      <CustomSelect v-model="gitlabSearchState" aria-label="Merge request state" :options="gitlabSearchStateOptions" />
      <CustomSelect
        :model-value="gitlabSearchDraft === undefined ? 'all' : String(gitlabSearchDraft)"
        aria-label="Merge request draft status"
        :options="gitlabSearchDraftOptions"
        @update:model-value="gitlabSearchDraft = $event === 'all' ? undefined : $event === 'true'"
      />
      <input
        v-model.trim="gitlabSearchAuthor"
        aria-label="Merge request author"
        placeholder="Author username"
        maxlength="39"
      />
      <input
        v-model.trim="gitlabSearchLabel"
        aria-label="Merge request label"
        placeholder="Label name"
        maxlength="100"
      />
      <details class="disclosure github-pr-lookup__branch-filters">
        <summary>Branch filters</summary>
        <div class="github-pr-lookup__form">
          <input
            v-model.trim="gitlabSearchHead"
            aria-label="Source branch"
            placeholder="Source branch"
            maxlength="120"
          />
          <input
            v-model.trim="gitlabSearchBase"
            aria-label="Target branch"
            placeholder="Target branch"
            maxlength="120"
          />
        </div>
      </details>
      <div class="github-pr-lookup__submit">
        <button
          type="button"
          class="button button--ghost"
          :disabled="!canSaveGitLabSearch"
          title="Keep these search filters in the saved searches below"
          @click="updateSavedGitLabSearch(currentGitLabSearch, true)"
        >
          Save search
        </button>
        <button type="submit" class="button" :disabled="!validGitLabSearch || !lookupConnection || gitlabSearchBusy">
          {{ gitlabSearchBusy ? "Searching…" : "Search GitLab" }}
        </button>
      </div>
    </form>
    <p v-if="gitlabSavedSearches.length" class="github-pr-lookup__caption">Saved searches</p>
    <ul v-if="gitlabSavedSearches.length" class="plain-list github-pr-lookup__list" aria-label="Saved GitLab searches">
      <li v-for="search in gitlabSavedSearches" :key="gitlabSearchKeyOf(search)">
        <button
          type="button"
          class="github-pr-lookup__item"
          title="Run this saved search again"
          @click="runSavedGitLabSearch(search)"
        >
          {{ savedGitLabSearchLabel(search) }}
        </button>
        <button
          type="button"
          class="github-pr-lookup__remove"
          :aria-label="`Remove saved search ${savedGitLabSearchLabel(search)}`"
          title="Remove this saved search"
          @click="updateSavedGitLabSearch(search, false)"
        >
          Remove
        </button>
      </li>
    </ul>
    <form class="github-pr-lookup__form" @submit.prevent="previewGitLabMergeRequest(gitlabPreviewReference.trim())">
      <input
        v-model.trim="gitlabPreviewReference"
        aria-label="Merge request reference to preview"
        placeholder="GitLab MR URL or group/project!iid"
        maxlength="2048"
      />
      <button
        type="submit"
        class="button button--ghost"
        :disabled="!gitlabPreviewReference.trim() || gitlabPreviewBusy"
      >
        {{ gitlabPreviewBusy ? "Loading…" : "Preview by reference" }}
      </button>
    </form>
    <p v-if="gitlabSearchError" class="git-card__hint git-card__hint--warning" role="alert">
      {{ gitlabSearchError }}
    </p>
    <p v-if="gitlabSearchResult?.partial" class="git-card__hint" role="status">Showing partial search results.</p>
    <p v-if="gitlabSearchResult && !gitlabSearchResult.items.length" class="git-card__hint">No merge requests found.</p>
    <ul
      v-if="gitlabSearchResult?.items.length"
      class="plain-list github-pr-lookup__list"
      aria-label="GitLab merge request search results"
    >
      <li v-for="item in gitlabSearchResult.items" :key="item.prKey">
        <button
          type="button"
          class="github-pr-lookup__item"
          title="Preview this merge request"
          @click="previewGitLabMergeRequest(item.webUrl, item)"
        >
          {{ item.projectPath }}!{{ item.iid }} · {{ item.title }}
        </button>
        <span class="workspace-chip">{{ item.draft ? "draft" : item.state }}</span>
      </li>
    </ul>
    <button
      v-if="gitlabSearchResult?.nextPage"
      type="button"
      :class="['button', 'button--ghost', gitlabSearchBusy && 'button--busy']"
      :disabled="gitlabSearchBusy"
      title="Load more GitLab search results"
      @click="searchGitLabByTitle(gitlabSearchResult.nextPage)"
    >
      {{ gitlabSearchBusy ? "Loading…" : "Load more results" }}
    </button>
    <details v-if="gitlabSavedReferences.length" class="disclosure github-pr-lookup__saved" open>
      <summary>Saved merge requests</summary>
      <ul class="plain-list github-pr-lookup__list" aria-label="Saved GitLab merge requests">
        <li v-for="saved in gitlabSavedReferences" :key="saved.reference">
          <button
            type="button"
            class="github-pr-lookup__item"
            title="Validate and preview the saved merge request"
            @click="previewGitLabMergeRequest(saved.reference, saved)"
          >
            {{ saved.projectPath }}!{{ saved.iid }} · {{ saved.title }}
          </button>
          <button
            type="button"
            class="github-pr-lookup__remove"
            :aria-label="`Remove saved merge request ${saved.projectPath}!${saved.iid}`"
            @click="removeGitLabSavedReference(saved)"
          >
            Remove
          </button>
        </li>
      </ul>
    </details>
    <p v-if="gitlabPreviewError" class="git-card__hint git-card__hint--warning" role="alert">
      {{ gitlabPreviewError }}
    </p>
    <p v-if="gitlabPreviewBusy" class="git-card__hint" role="status">Loading merge request preview…</p>
    <article v-if="gitlabPreview" class="git-card github-pr-lookup__result">
      <div class="section-head">
        <h3>{{ gitlabPreview.projectPath }}!{{ gitlabPreview.iid }} · {{ gitlabPreview.title }}</h3>
        <span class="workspace-chip">{{ gitlabPreview.draft ? "draft" : gitlabPreview.state }}</span>
      </div>
      <p class="github-pr-lookup__branches">{{ gitlabPreview.sourceBranch }} → {{ gitlabPreview.targetBranch }}</p>
      <MarkdownContent
        v-if="gitlabPreview.body"
        class="github-pr-lookup__body"
        :text="gitlabPreview.body"
        autolink-urls
      />
      <details class="disclosure github-pr-lookup__files" open>
        <summary>Files · {{ gitlabPreview.files.length }}</summary>
        <p v-if="gitlabPreview.partial" class="git-card__hint" role="status">
          Some diff files are unavailable or truncated by GitLab.
        </p>
        <p v-if="!gitlabPreview.files.length" class="git-card__hint">No changed files.</p>
        <CustomSelect
          v-if="gitlabPreview.files.length"
          v-model="gitlabPreviewFile"
          aria-label="Changed file"
          placeholder="Choose a changed file"
          :options="gitlabPreview.files.map((file) => ({ value: file.path, label: file.path }))"
        />
        <p
          v-if="
            gitlabPreviewSelectedFile &&
            (gitlabPreviewSelectedFile.binary ||
              gitlabPreviewSelectedFile.collapsed ||
              gitlabPreviewSelectedFile.tooLarge)
          "
          class="git-card__hint"
        >
          GitLab did not include a text diff for this file.
        </p>
        <GitHubReviewPatch
          v-else-if="gitlabPreviewSelectedFile?.patch"
          v-model:split="lookupSplit"
          v-model:hide-whitespace="lookupHideWhitespace"
          v-model:wrap="lookupWrap"
          :file="gitlabPreviewSelectedFile"
          provider-label="GitLab"
          read-only
        />
      </details>
      <div class="git-operation-actions github-pr-lookup__actions">
        <button
          v-if="canRunRepositoryActions() && (gitlabPreview.state === 'open' || gitlabPreview.followed)"
          type="button"
          class="button button--ghost"
          :disabled="gitlabFollowBusy || !appStore.getApi()?.setGitLabMergeRequestFollow"
          @click="toggleGitLabPreviewFollow"
        >
          {{ gitlabFollowBusy ? "Updating…" : gitlabPreview.followed ? "Unfollow MR" : "Follow MR" }}
        </button>
        <button
          v-if="!gitlabSavedReferences.some((saved) => saved.reference === gitlabPreview?.webUrl)"
          type="button"
          class="button button--ghost"
          @click="saveGitLabPreview"
        >
          Save MR
        </button>
        <a
          class="button button--ghost github-pr-lookup__link"
          :href="gitlabPreview.webUrl"
          target="_blank"
          rel="noopener noreferrer"
          >Open on GitLab</a
        >
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import MarkdownContent from "../azure/MarkdownContent.vue";
import GitHubReviewPatch from "../azure/GitHubReviewPatch.vue";
import { useInboxContext } from "./inbox-context.js";
import { canRunRepositoryActions } from "../../../lib/repository-actions.js";

const {
  searchGitLabByTitle,
  lookupConnection,
  connections,
  gitlabSearchQuery,
  gitlabSearchState,
  gitlabSearchStateOptions,
  gitlabSearchDraft,
  gitlabSearchDraftOptions,
  gitlabSearchAuthor,
  gitlabSearchLabel,
  gitlabSearchHead,
  gitlabSearchBase,
  canSaveGitLabSearch,
  updateSavedGitLabSearch,
  currentGitLabSearch,
  validGitLabSearch,
  gitlabSearchBusy,
  gitlabSavedSearches,
  gitlabSearchKeyOf,
  runSavedGitLabSearch,
  savedGitLabSearchLabel,
  previewGitLabMergeRequest,
  gitlabPreviewReference,
  gitlabPreviewBusy,
  gitlabSearchError,
  gitlabSearchResult,
  gitlabSavedReferences,
  removeGitLabSavedReference,
  gitlabPreviewError,
  gitlabPreview,
  gitlabPreviewFile,
  gitlabPreviewSelectedFile,
  lookupSplit,
  lookupHideWhitespace,
  lookupWrap,
  gitlabFollowBusy,
  appStore,
  toggleGitLabPreviewFollow,
  saveGitLabPreview,
} = useInboxContext();
</script>

<style scoped src="./inbox-pane.css"></style>
