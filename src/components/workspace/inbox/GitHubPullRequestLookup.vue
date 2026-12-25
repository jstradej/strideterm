<template>
  <section class="github-pr-lookup" aria-label="Find a GitHub pull request">
    <form class="github-pr-lookup__form" @submit.prevent="findPullRequest()">
      <CustomSelect
        v-model="lookupConnection"
        aria-label="GitHub connection"
        :options="
          connections
            .filter((item) => item.enabled !== false)
            .map((item) => ({ value: item.id, label: item.label || item.id }))
        "
      />
      <input
        ref="lookupInput"
        v-model.trim="lookupText"
        aria-label="Pull request reference"
        placeholder="PR URL or owner/repository#number"
      />
      <button
        type="submit"
        class="button"
        :disabled="!lookupText || !lookupConnection || lookupBusy"
        title="Show this pull request here"
      >
        {{ lookupBusy ? "Looking up…" : "Look up" }}
      </button>
    </form>
    <details v-if="appStore.getApi()?.searchGitHubPullRequests" class="disclosure github-pr-lookup__search">
      <summary>Search GitHub pull requests</summary>
      <form class="github-pr-lookup__form github-pr-lookup__search-form" @submit.prevent="searchGitHubByTitle()">
        <input
          v-model.trim="providerSearchQuery"
          aria-label="Pull request title keywords"
          placeholder="Title keywords"
          maxlength="120"
        />
        <CustomSelect
          v-model="providerSearchState"
          aria-label="Pull request state"
          :options="providerSearchStateOptions"
        />
        <CustomSelect
          :model-value="providerSearchDraft === undefined ? 'all' : String(providerSearchDraft)"
          aria-label="Pull request draft status"
          :options="providerSearchDraftOptions"
          @update:model-value="providerSearchDraft = $event === 'all' ? undefined : $event === 'true'"
        />
        <input
          v-model.trim="providerSearchAuthor"
          aria-label="Pull request author"
          placeholder="Author username"
          maxlength="39"
        />
        <input
          v-model.trim="providerSearchLabel"
          aria-label="Pull request label"
          placeholder="Label name"
          maxlength="100"
        />
        <details class="disclosure github-pr-lookup__branch-filters">
          <summary>Branch filters</summary>
          <div class="github-pr-lookup__form">
            <input
              v-model.trim="providerSearchHead"
              aria-label="Source branch"
              placeholder="Source branch"
              maxlength="120"
            />
            <input
              v-model.trim="providerSearchBase"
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
            :disabled="!canSaveProviderSearch"
            title="Keep these search filters in the saved searches below"
            @click="updateSavedProviderSearch(currentProviderSearch, true)"
          >
            Save search
          </button>
          <button
            type="submit"
            class="button"
            :disabled="!validProviderSearch || !lookupConnection || providerSearchBusy"
            title="Search GitHub pull requests with these filters"
          >
            {{ providerSearchBusy && !providerSearchLoadingMore ? "Searching…" : "Search GitHub" }}
          </button>
        </div>
      </form>
      <p v-if="savedProviderSearches.length" class="github-pr-lookup__caption">Saved searches</p>
      <ul
        v-if="savedProviderSearches.length"
        class="plain-list github-pr-lookup__list"
        aria-label="Saved GitHub searches"
      >
        <li v-for="search in savedProviderSearches" :key="providerSearchKeyOf(search)">
          <button
            type="button"
            class="github-pr-lookup__item"
            title="Run this saved search again"
            @click="runSavedProviderSearch(search)"
          >
            {{ savedProviderSearchLabel(search) }}
          </button>
          <button
            type="button"
            class="github-pr-lookup__remove"
            :aria-label="`Remove saved search ${savedProviderSearchLabel(search)}`"
            title="Remove this saved search"
            @click="updateSavedProviderSearch(search, false)"
          >
            Remove
          </button>
        </li>
      </ul>
      <p v-if="providerSearchError" class="git-card__hint git-card__hint--warning" role="alert">
        {{ providerSearchError }}
      </p>
      <template v-if="providerSearchResult">
        <p v-if="providerSearchResult.reachedResultLimit" class="git-card__hint" role="status">
          Showing up to {{ providerSearchResult.reachedResultLimit }} results. Narrow the search to find other pull
          requests.
        </p>
        <p v-else-if="providerSearchResult.partial" class="git-card__hint" role="status">
          Showing partial search results.
        </p>
        <p v-if="!providerSearchResult.items.length" class="git-card__hint">No pull requests found.</p>
        <ul v-else class="plain-list github-pr-lookup__list">
          <li v-for="item in providerSearchResult.items" :key="item.webUrl">
            <button
              type="button"
              class="github-pr-lookup__item"
              title="Show this pull request here"
              @click="lookupFromLink(item.webUrl, currentProviderSearch)"
            >
              {{ item.repository }}#{{ item.number }} · {{ item.title }}
            </button>
            <span v-if="item.draft === true" class="workspace-chip">Draft</span>
          </li>
        </ul>
        <button
          v-if="providerSearchResult.nextPage"
          type="button"
          :class="['button', 'button--ghost', providerSearchLoadingMore && 'button--busy']"
          :disabled="providerSearchBusy"
          title="Load the next page of results"
          @click="searchGitHubByTitle(providerSearchResult.nextPage)"
        >
          {{ providerSearchLoadingMore ? "Loading…" : "Load more search results" }}
        </button>
      </template>
    </details>
    <details v-if="savedLookupReferences.length" class="disclosure github-pr-lookup__saved">
      <summary>Saved pull requests</summary>
      <ul class="plain-list github-pr-lookup__list">
        <li v-for="reference in savedLookupReferences" :key="reference.url">
          <button
            type="button"
            class="github-pr-lookup__item"
            title="Show this saved pull request here"
            @click="lookupFromLink(reference.url, reference)"
          >
            {{ savedLookupLabel(reference.url) }}
          </button>
          <button
            type="button"
            class="github-pr-lookup__remove"
            :aria-label="`Remove saved PR ${savedLookupLabel(reference.url)}`"
            title="Remove this pull request from the saved list"
            @click="updateSavedLookupReference(reference.url, false)"
          >
            Remove
          </button>
        </li>
      </ul>
    </details>
    <p v-if="lookupError" class="git-card__hint git-card__hint--warning" role="alert">{{ lookupError }}</p>
    <button
      v-if="lookupError && canFollowLookup && !lookupUnfollowed"
      type="button"
      :class="['button', 'button--ghost', followLookupBusy && 'button--busy']"
      :disabled="followLookupBusy"
      title="Stop the notifications about this pull request, even though it could not be loaded"
      @click="unfollowFailedLookup"
    >
      {{ followLookupBusy ? "Unfollowing…" : "Unfollow this PR" }}
    </button>
    <p v-if="lookupUnfollowed" class="git-card__hint" role="status">This PR is no longer followed.</p>
    <article v-if="lookupResult" class="git-card github-pr-lookup__result">
      <div class="section-head">
        <h3>{{ lookupResult.repository }} #{{ lookupResult.number }} · {{ lookupResult.title }}</h3>
        <span class="workspace-chip">{{ lookupResult.draft ? "draft" : lookupResult.state }}</span>
      </div>
      <p class="github-pr-lookup__branches">{{ lookupResult.sourceBranch }} → {{ lookupResult.targetBranch }}</p>
      <p v-if="lookupResult.mergeQueue === 'enqueued'" class="git-card__hint">In the GitHub merge queue</p>
      <!-- Rendered like GitHub shows it (Markdown with its HTML, sanitised), not as source. -->
      <MarkdownContent
        v-if="lookupResult.body"
        class="github-pr-lookup__body"
        :text="lookupResult.body"
        autolink-urls
      />
      <details v-if="lookupResult.stack?.status === 'member'" class="disclosure github-pr-lookup__stack" open>
        <summary>Stack #{{ lookupResult.stack.number }} · {{ lookupResult.stack.trunk }}</summary>
        <ol class="plain-list plain-list--numbered">
          <li v-for="layer in lookupResult.stack.layers" :key="layer.number">
            <button
              type="button"
              class="github-pr-lookup__item"
              :aria-current="layer.number === lookupResult.number ? 'true' : undefined"
              title="Show this pull request of the stack here"
              @click="lookupFromLink(layer.webUrl, { nodeId: layer.nodeId, restId: layer.restId })"
            >
              #{{ layer.number }} · {{ layer.title }}
            </button>
            <span class="workspace-chip">{{ layer.state }}</span>
          </li>
        </ol>
        <div
          v-if="lookupResult.state === 'open' && !lookupResult.draft && lookupResult.stack.mergeScope"
          class="github-pr-lookup__merge-scope"
        >
          <p>Merge scope for #{{ lookupResult.stack.mergeScope.target }} → {{ lookupResult.stack.trunk }}</p>
          <ul class="plain-list">
            <li v-for="layer in lookupResult.stack.mergeScope.layers" :key="layer.number">
              #{{ layer.number }} <code :title="layer.headSha">{{ layer.headSha.slice(0, 7) }}</code>
              <span v-if="layer.draft" class="workspace-chip">draft</span>
              <div v-if="layer.sourceBranch && layer.targetBranch" class="github-pr-lookup__branches">
                {{ layer.sourceBranch }} → {{ layer.targetBranch }}
              </div>
            </li>
          </ul>
          <button
            v-if="lookupResult.mergeQueue !== 'enqueued' && !mergeRequestInspection?.pendingForCurrentHead"
            type="button"
            class="button button--ghost"
            :disabled="stackMergeCheckBusy || mergeRequestBusy"
            title="Ask GitHub again which pull requests of the stack a merge would include"
            @click="checkStackMergeScope"
          >
            {{ stackMergeCheckBusy ? "Checking merge scope…" : "Recheck merge scope" }}
          </button>
          <a
            v-if="stackMergeHandoffUrl"
            class="button button--ghost github-pr-lookup__link"
            :href="stackMergeHandoffUrl"
            target="_blank"
            rel="noopener noreferrer"
            title="Open the merge of this stack on GitHub in the browser"
          >
            Review merge on GitHub
          </a>
        </div>
        <p v-else-if="lookupResult.state === 'open'" class="git-card__hint">
          Open this pull request on GitHub to verify its merge scope.
        </p>
      </details>
      <p v-else-if="lookupResult.stack" class="git-card__hint">
        {{
          lookupResult.stack.status === "none"
            ? "This pull request is not part of a stack."
            : lookupResult.stack.status === "unsupported"
              ? "This GitHub server does not support stacked pull requests."
              : "GitHub stack membership could not be verified."
        }}
      </p>
      <p v-if="stackMergeCheckMessage" class="git-card__hint" role="status">{{ stackMergeCheckMessage }}</p>
      <div v-if="lookupResult.stackRegistrationPending && appStore.getApi()?.retryGitHubStackRegistration">
        <button
          type="button"
          :class="['button', 'button--ghost', stackRetryBusy && 'button--busy']"
          :disabled="stackRetryBusy"
          title="Try again to record this pull request's stack"
          @click="retryStackRegistration"
        >
          {{ stackRetryBusy ? "Retrying…" : "Retry stack registration" }}
        </button>
      </div>
      <p v-if="stackRetryMessage" class="git-card__hint" role="status">{{ stackRetryMessage }}</p>
      <details class="disclosure github-pr-lookup__merge-request">
        <summary>Check a queued merge</summary>
        <form class="github-pr-lookup__form" @submit.prevent="inspectLookupMergeRequest">
          <input
            v-model.trim="mergeRequestId"
            aria-label="Queued merge request ID"
            placeholder="Request ID"
            :aria-invalid="mergeRequestId.length > 0 && !validMergeRequestId"
            :aria-describedby="mergeRequestId && !validMergeRequestId ? mergeRequestHintId : undefined"
            autocapitalize="off"
            spellcheck="false"
          />
          <button
            type="submit"
            class="button button--ghost"
            :disabled="!validMergeRequestId || mergeRequestBusy"
            title="Ask GitHub what happened to this queued merge"
          >
            {{ mergeRequestBusy ? "Checking…" : "Check merge status" }}
          </button>
        </form>
        <p v-if="mergeRequestId && !validMergeRequestId" :id="mergeRequestHintId" class="git-card__hint">
          Enter the complete request ID.
        </p>
        <p v-else class="git-card__hint">Paste the request ID GitHub returned when the merge was started.</p>
        <dl v-if="mergeRequestInspection" class="git-card__hint" role="status">
          <dt>Request</dt>
          <dd>{{ mergeRequestStatusLabels[mergeRequestInspection.request.status] }}</dd>
          <template v-if="mergeRequestInspection.request.status === 'pending'">
            <dt>Requested action</dt>
            <dd>{{ mergeActionLabels[mergeRequestInspection.request.action] }}</dd>
            <dt>Expected head</dt>
            <dd>
              <code>{{ mergeRequestInspection.request.expectedHeadSha }}</code>
            </dd>
          </template>
          <template v-else-if="mergeRequestInspection.request.status === 'merged'">
            <dt>Merge commit</dt>
            <dd>
              <code>{{ mergeRequestInspection.request.mergeCommitSha }}</code>
            </dd>
          </template>
          <template v-if="mergeRequestInspection.currentHeadSha">
            <dt>Current head</dt>
            <dd>
              <code>{{ mergeRequestInspection.currentHeadSha }}</code>
            </dd>
          </template>
          <dt>Current pull request</dt>
          <dd>{{ mergeRequestInspection.pullRequestState }}</dd>
          <template v-if="mergeRequestInspection.pullRequestState === 'open'">
            <dt>Current merge queue</dt>
            <dd>{{ mergeQueueStatusLabels[mergeRequestInspection.queue] }}</dd>
          </template>
        </dl>
        <p v-if="mergeRequestError" class="git-card__hint git-card__hint--warning" role="alert">
          {{ mergeRequestError }}
        </p>
      </details>
      <details class="disclosure github-pr-lookup__files" :open="lookupFilesOpen" @toggle="onLookupFilesToggle">
        <summary>Files</summary>
        <p v-if="lookupFilesTruncated" class="git-card__hint">
          {{
            lookupFilesNextPage
              ? "Showing loaded files. More files are available."
              : "Showing available files. Open GitHub for the complete list."
          }}
        </p>
        <button
          v-if="lookupFilesNextPage"
          type="button"
          class="button button--ghost"
          :disabled="lookupDiffLoading"
          title="Load the next changed files of this pull request"
          @click="loadLookupDiff(undefined, lookupFilesNextPage)"
        >
          Load more files
        </button>
        <p v-if="lookupDiffError" class="git-card__hint git-card__hint--warning" role="alert">
          {{ lookupDiffError }}
        </p>
        <button
          v-if="lookupDiffError && !lookupBusy"
          type="button"
          class="button button--ghost"
          title="Look up the pull request and its files again"
          @click="findPullRequest()"
        >
          Refresh PR preview
        </button>
        <p v-if="lookupDiffLoading" class="git-card__hint" role="status">Loading files…</p>
        <p v-if="lookupFiles && !lookupFiles.length" class="git-card__hint">No changed files.</p>
        <CustomSelect
          v-if="lookupFiles?.length"
          :model-value="lookupFile"
          aria-label="Changed file"
          placeholder="Choose a changed file"
          :options="lookupFiles.map((file) => ({ value: file.path, label: file.path }))"
          @update:model-value="openLookupPatch(String($event))"
        />
        <GitHubReviewPatch
          v-if="lookupPatch"
          v-model:split="lookupSplit"
          v-model:hide-whitespace="lookupHideWhitespace"
          v-model:wrap="lookupWrap"
          :file="lookupPatch"
          read-only
        />
        <p v-else-if="lookupFile && !lookupDiffLoading && !lookupDiffError" class="git-card__hint">
          No text patch available.
        </p>
      </details>
      <div class="git-operation-actions github-pr-lookup__actions">
        <span v-if="lookupAlreadySaved" class="git-card__hint">Saved PR</span>
        <span v-if="lookupLinkCopied" class="git-card__hint" role="status">Link copied</span>
        <a
          class="button button--ghost github-pr-lookup__link"
          :href="lookupResult.webUrl"
          target="_blank"
          rel="noopener noreferrer"
          title="Open this pull request on GitHub in the browser"
          >Open on GitHub</a
        >
        <button
          type="button"
          class="button button--ghost"
          title="Copy the link of this pull request to the clipboard"
          @click="copyLookupLink"
        >
          Copy PR link
        </button>
        <button
          v-if="canFollowLookup && (lookupResult.state === 'open' || lookupResult.followed)"
          type="button"
          :class="['button', 'button--ghost', followLookupBusy && 'button--busy']"
          :aria-pressed="Boolean(lookupResult.followed)"
          :disabled="followLookupBusy"
          :title="
            lookupResult.followed
              ? 'Stop the notifications about this pull request'
              : 'Get notifications when its checks finish, a review is requested, or it is merged or closed'
          "
          @click="toggleLookupFollow"
        >
          {{ followLookupBusy ? "Updating…" : lookupResult.followed ? "Unfollow PR" : "Follow PR" }}
        </button>
        <button
          v-if="canSaveLookup && !lookupAlreadySaved"
          type="button"
          class="button button--ghost"
          title="Keep this pull request in the saved list of Find pull request"
          @click="updateSavedLookupReference(lookupResult.webUrl, true)"
        >
          Save PR
        </button>
        <button
          v-if="appStore.getApi()?.githubQuickFixCreate && !appStore.getApi()?.isRemote"
          type="button"
          class="button button--ghost"
          title="Create a new branch and a workspace based on this pull request"
          @click="appStore.openGitHubPullRequestDevelopment(lookupConnection, lookupResult)"
        >
          Start development
        </button>
        <button
          v-if="lookupResult.state === 'open'"
          type="button"
          :class="['button', openingPrKey === lookupResult.prKey && 'button--busy']"
          :disabled="openingPrKey === lookupResult.prKey"
          title="Open this pull request for review in its own worktree"
          @click="
            onOpenPr({
              prKey: lookupResult.prKey,
              workspaceId: '',
              forceReview: true,
              expectedNodeId: lookupResult.pullRequestNodeId,
              expectedRestId: lookupResult.pullRequestRestId,
            })
          "
        >
          {{ openingPrKey === lookupResult.prKey ? "Opening…" : "Review in worktree" }}
        </button>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import CustomSelect from "../../common/CustomSelect.vue";
import MarkdownContent from "../azure/MarkdownContent.vue";
import GitHubReviewPatch from "../azure/GitHubReviewPatch.vue";
import { useInboxContext } from "./inbox-context.js";

const {
  findPullRequest,
  lookupConnection,
  connections,
  lookupText,
  lookupBusy,
  appStore,
  searchGitHubByTitle,
  providerSearchQuery,
  providerSearchState,
  providerSearchStateOptions,
  providerSearchDraft,
  providerSearchDraftOptions,
  providerSearchAuthor,
  providerSearchLabel,
  providerSearchHead,
  providerSearchBase,
  canSaveProviderSearch,
  updateSavedProviderSearch,
  currentProviderSearch,
  validProviderSearch,
  providerSearchBusy,
  providerSearchLoadingMore,
  savedProviderSearches,
  providerSearchKeyOf,
  runSavedProviderSearch,
  savedProviderSearchLabel,
  providerSearchError,
  providerSearchResult,
  lookupFromLink,
  savedLookupReferences,
  savedLookupLabel,
  updateSavedLookupReference,
  lookupError,
  canFollowLookup,
  lookupUnfollowed,
  followLookupBusy,
  unfollowFailedLookup,
  lookupResult,
  mergeRequestInspection,
  stackMergeCheckBusy,
  mergeRequestBusy,
  checkStackMergeScope,
  stackMergeHandoffUrl,
  stackMergeCheckMessage,
  stackRetryBusy,
  retryStackRegistration,
  stackRetryMessage,
  inspectLookupMergeRequest,
  mergeRequestId,
  validMergeRequestId,
  mergeRequestHintId,
  mergeRequestStatusLabels,
  mergeActionLabels,
  mergeQueueStatusLabels,
  mergeRequestError,
  lookupFilesOpen,
  onLookupFilesToggle,
  lookupFilesTruncated,
  lookupFilesNextPage,
  lookupDiffLoading,
  loadLookupDiff,
  lookupDiffError,
  lookupFiles,
  lookupFile,
  openLookupPatch,
  lookupPatch,
  lookupSplit,
  lookupHideWhitespace,
  lookupWrap,
  lookupAlreadySaved,
  lookupLinkCopied,
  copyLookupLink,
  toggleLookupFollow,
  canSaveLookup,
  openingPrKey,
  onOpenPr,
  lookupInput,
} = useInboxContext();
</script>

<style scoped src="./inbox-pane.css"></style>

<style scoped>
.github-pr-lookup__search-form {
  margin-bottom: 8px;
}
.github-pr-lookup__stack summary,
.github-pr-lookup__stack li > button {
  max-width: 100%;
  overflow-wrap: anywhere;
  white-space: normal;
  text-align: start;
}
.github-pr-lookup__merge-scope {
  display: grid;
  gap: 6px;
  justify-items: start;
  color: var(--muted);
}
.github-pr-lookup__merge-request dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 2px 12px;
  margin: 8px 0 0;
}
.github-pr-lookup__merge-request dd {
  margin: 0;
  color: var(--text);
}
@media (max-width: 768px), (max-height: 500px) {
  /* Search fields: keywords on their own row, the rest in two even columns, actions full width. */
  .github-pr-lookup__search-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    --cs-width: 100%;
  }
  .github-pr-lookup__search-form input,
  .github-pr-lookup__merge-request input {
    min-width: 0;
    max-width: none;
  }
}
</style>
