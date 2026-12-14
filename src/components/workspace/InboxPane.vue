<template>
  <div ref="inboxRoot" class="workspace-pane__body workspace-pane__body--git">
    <PaneShell
      v-if="showHeader"
      :title="ui?.label ?? 'Review provider'"
      :status="headerStatus"
      :actions="headerActions"
      @action="onHeaderAction"
    />
    <div v-if="!ui" class="terminal-empty" role="alert" data-testid="inbox-unknown-provider">
      <p>Unsupported review provider</p>
      <small>This version of strIDEterm does not know the provider “{{ String(props.provider) }}”.</small>
    </div>
    <div v-else-if="!connections.length" class="terminal-empty" style="align-content: start; padding-top: 32px">
      <p>No {{ ui.label }} connections yet</p>
      <small>{{ ui.emptyHint }}</small>
      <div v-if="canEditConnections" class="docker-card__actions" style="margin-top: 12px">
        <button
          type="button"
          class="button"
          :title="`${ui.addLabel}: account, host and token`"
          @click="openConnectionDialog('')"
        >
          {{ ui.addLabel }}
        </button>
      </div>
    </div>
    <div
      v-else
      :class="[
        'azure-inbox',
        isMobile && menuOpen && 'azure-inbox--menu-open',
        isMobile && tabsMenuOpen && 'azure-inbox--tabs-menu-open',
      ]"
    >
      <button
        v-if="isMobile"
        type="button"
        class="azure-inbox__tabs-trigger"
        :aria-expanded="tabsMenuOpen"
        :aria-label="tabsMenuOpen ? 'Close tabs menu' : 'Open tabs menu'"
        @click="toggleTabsMenu"
      >
        <span class="azure-inbox__tabs-trigger__label">{{ activeTabInfo.label }}</span>
        <span v-if="activeTabInfo.count != null" class="azure-tab__count">{{ activeTabInfo.count }}</span>
        <span class="disclosure-chevron disclosure-chevron--down azure-inbox__tabs-trigger__caret" aria-hidden="true" />
      </button>
      <button
        v-if="isMobile"
        type="button"
        class="azure-inbox__menu-trigger"
        :aria-expanded="menuOpen"
        :aria-label="menuOpen ? 'Close actions menu' : 'Open actions menu'"
        @click="toggleActionsMenu"
      >
        <span class="azure-inbox__menu-trigger__dot" aria-hidden="true">⋮</span>
        <span>{{ menuOpen ? "Close" : "Actions" }}</span>
      </button>
      <div
        v-if="isMobile && (menuOpen || tabsMenuOpen)"
        class="azure-inbox__menu-backdrop"
        aria-hidden="true"
        @click="closeAllMenus"
      ></div>
      <div class="azure-inbox__toolbar subtabs">
        <div class="azure-inbox__tabs">
          <button
            v-for="tab in inboxTabs"
            :key="tab.id"
            type="button"
            :class="[
              'azure-tab',
              'subtabs__tab',
              activeTab === tab.id && 'azure-tab--active subtabs__tab--active',
              tab.alert && 'azure-tab--alert subtabs__tab--alert',
            ]"
            @click="onTabClick(tab.id)"
          >
            {{ tab.label }} <span v-if="tab.count != null" class="azure-tab__count">{{ tab.count }}</span>
          </button>
        </div>
        <div class="azure-inbox__actions">
          <button
            v-if="isGitHub"
            type="button"
            class="button button--ghost"
            :aria-expanded="lookupOpen"
            title="Open a GitHub pull request by its URL or owner/repository#number, or search for one"
            @click="togglePrLookup"
          >
            Find pull request
          </button>
          <button
            v-if="provider === 'gitlab' && activeTab !== 'issues'"
            type="button"
            class="button button--ghost"
            :aria-expanded="lookupOpen"
            title="Search GitLab merge requests or preview one by URL or project!iid"
            @click="togglePrLookup"
          >
            Find merge request
          </button>
          <button type="button" class="button" :title="ui.quickFixTitle" @click="openQuickFixWizard">New Branch</button>
          <button
            type="button"
            :class="['button', 'button--ghost', busyAction === 'refresh' && 'button--busy']"
            :disabled="!!busyAction"
            :title="ui.refreshTitle"
            @click="handleRefresh"
          >
            {{ busyAction === "refresh" ? "Refreshing…" : "Refresh" }}
          </button>
          <button
            v-if="canEditConnections"
            type="button"
            class="button button--ghost"
            :title="ui.addConnectionTitle"
            @click="openConnectionDialog('')"
          >
            Add connection
          </button>
        </div>
      </div>

      <form
        v-if="ui?.hasOpenByReference && activeTab !== 'project-pipelines' && activeTab !== 'issues'"
        class="azure-inbox__open-ref"
        role="search"
        :aria-label="`Open a ${ui.prNoun} by link or reference`"
        @submit.prevent="handleOpenByReference"
      >
        <input
          v-model="openReference"
          type="text"
          class="input azure-inbox__open-ref-input"
          :placeholder="
            isGitea
              ? 'Open a pull request: paste a link or owner/repository#123'
              : 'Open a merge request: paste a link or group/project!123'
          "
          :aria-label="
            isGitea ? 'Pull request link or owner/repository#number' : 'Merge request link or group/project!iid'
          "
          autocomplete="off"
          spellcheck="false"
          :disabled="openingReference"
        />
        <CustomSelect
          v-if="connections.length > 1"
          :model-value="openTargetConnectionId"
          class="azure-inbox__open-ref-connection"
          :aria-label="`${ui.label} connection`"
          data-testid="open-ref-connection"
          placeholder="Choose connection…"
          :options="openConnectionOptions"
          :disabled="openingReference"
          @update:model-value="openConnectionId = String($event ?? '')"
        />
        <button
          type="submit"
          :class="['button', 'button--ghost', openingReference && 'button--busy']"
          :disabled="!openReference.trim() || openingReference || !!openingPrKey || !openTargetConnectionId"
          :title="`Open a ${ui.prNoun} from a connected instance by URL or reference.`"
        >
          {{ openingReference ? "Opening…" : "Open" }}
        </button>
        <button
          v-if="provider === 'gitlab' && appStore.getApi()?.setGitLabMergeRequestFollow"
          type="button"
          :class="['button', 'button--ghost', followReferenceBusy && 'button--busy']"
          :disabled="!openReference.trim() || followReferenceBusy || !openTargetConnectionId || openingReference"
          :aria-pressed="Boolean(openReferenceFollowed)"
          :title="
            openReferenceFollowed
              ? 'Stop notifications about this merge request.'
              : 'Follow this merge request without opening a worktree.'
          "
          @click="toggleOpenReferenceFollow"
        >
          {{ followReferenceBusy ? "Updating…" : openReferenceFollowed ? "Unfollow MR" : "Follow MR" }}
        </button>
        <a
          v-if="openReferenceFollowed && followedReference"
          class="git-card__hint"
          :href="followedReference.webUrl"
          target="_blank"
          rel="noopener noreferrer"
          role="status"
        >
          Following !{{ followedReference.iid }}
        </a>
      </form>

      <section v-if="isGitHub && lookupOpen" class="github-pr-lookup" aria-label="Find a GitHub pull request">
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

      <section
        v-if="provider === 'gitlab' && lookupOpen"
        class="github-pr-lookup"
        aria-label="Find a GitLab merge request"
      >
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
          <CustomSelect
            v-model="gitlabSearchState"
            aria-label="Merge request state"
            :options="gitlabSearchStateOptions"
          />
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
            <button
              type="submit"
              class="button"
              :disabled="!validGitLabSearch || !lookupConnection || gitlabSearchBusy"
            >
              {{ gitlabSearchBusy ? "Searching…" : "Search GitLab" }}
            </button>
          </div>
        </form>
        <p v-if="gitlabSavedSearches.length" class="github-pr-lookup__caption">Saved searches</p>
        <ul
          v-if="gitlabSavedSearches.length"
          class="plain-list github-pr-lookup__list"
          aria-label="Saved GitLab searches"
        >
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
        <p v-if="gitlabSearchResult && !gitlabSearchResult.items.length" class="git-card__hint">
          No merge requests found.
        </p>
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
              v-if="gitlabPreview.state === 'open' || gitlabPreview.followed"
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

      <div
        v-if="openError"
        style="
          padding: 8px 12px;
          font-size: 12px;
          background: rgba(255, 80, 80, 0.08);
          border-bottom: 1px solid var(--border);
          display: flex;
          align-items: center;
          gap: 8px;
        "
      >
        <span :style="{ color: 'var(--danger, #e53935)', whiteSpace: ui?.preWrapErrors ? 'pre-wrap' : 'normal' }">{{
          openError
        }}</span>
        <button
          type="button"
          class="button button--ghost"
          style="font-size: 10px; padding: 1px 8px; margin-left: auto"
          title="Hide this error"
          @click="openError = ''"
        >
          Dismiss
        </button>
      </div>

      <!-- GitLab: a poll that hit its page limit lists only part of the merge requests. Said per connection, never hidden. -->
      <div
        v-for="conn in partialConnections"
        :key="`partial-${conn.id}`"
        class="azure-inbox__partial"
        role="status"
        data-testid="inbox-partial"
      >
        <strong>{{ conn.label || conn.hostUrl || conn.id }}:</strong>
        {{ conn.partialReason || "This list is incomplete: GitLab returned more merge requests than were read." }}
      </div>

      <div class="azure-inbox__content subtabs-panel">
        <section
          v-for="tab in inboxTabs"
          :key="tab.id"
          :class="[
            'azure-section',
            activeTab === tab.id && 'azure-section--active',
            (tab.id === 'pipelines' || tab.id === 'issues') && 'azure-section--fill',
            tab.id === 'connections' && 'azure-section--connections',
          ]"
        >
          <!-- Connections tab -->
          <template v-if="tab.id === 'connections' && activeTab === 'connections'">
            <div class="section-head connection-list__head">
              <div>
                <p class="eyebrow">{{ ui.label }} Connections</p>
                <h3>{{ connections.length }} connection{{ connections.length !== 1 ? "s" : "" }}</h3>
              </div>
            </div>
            <div ref="connectionListRef" class="connection-list">
              <article
                v-for="conn in connections"
                :key="conn.id"
                :data-connection-id="conn.id"
                :class="[
                  'connection-card',
                  conn.status === 'ok' && 'connection-card--ok',
                  conn.status === 'error' && 'connection-card--error',
                  highlightedConnectionId === conn.id && 'connection-card--focus',
                ]"
                :style="
                  ui?.connectionDetails === 'gitlab'
                    ? `border-left:3px solid ${conn.status === 'ok' ? ui.accent : conn.status === 'error' ? 'var(--danger)' : 'var(--muted)'};`
                    : undefined
                "
              >
                <div class="connection-card__head">
                  <h4 class="connection-card__name">
                    <span
                      v-if="conn.status === 'error'"
                      class="connection-card__alert"
                      title="This connection has an error — see the details below."
                      >❗</span
                    >{{ conn.label }}
                  </h4>
                  <span :class="['workspace-chip', conn.status !== 'ok' && 'workspace-chip--alert']">{{
                    conn.status === "ok" ? "Connected" : conn.status || "idle"
                  }}</span>
                  <div v-if="canEditConnections" class="connection-card__actions">
                    <button
                      type="button"
                      class="button button--ghost button--small"
                      :title="ui.editConnectionTitle"
                      @click="openConnectionDialog(conn.id)"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      :class="[
                        'button',
                        'button--ghost',
                        'button--small',
                        'danger',
                        busyAction === `delete-${conn.id}` && 'button--busy',
                      ]"
                      :disabled="!!busyAction"
                      :title="ui.deleteConnectionTitle"
                      @click="handleDeleteConnection(conn.id)"
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <p class="connection-card__meta">{{ connectionMeta(conn) }}</p>
                <dl
                  v-if="ui?.connectionDetails === 'gitlab'"
                  class="azure-connection-facts"
                  data-testid="gitlab-connection-facts"
                >
                  <div v-if="conn.server?.version">
                    <dt>Server</dt>
                    <dd>
                      GitLab {{ conn.server.version
                      }}{{
                        conn.server.enterprise
                          ? " (Enterprise)"
                          : conn.server.enterprise === false
                            ? " (Community)"
                            : ""
                      }}
                    </dd>
                  </div>
                  <div v-if="conn.token">
                    <dt>Token scopes</dt>
                    <dd>
                      {{
                        conn.token.scopes?.length
                          ? conn.token.scopes.join(", ")
                          : conn.token.granular
                            ? "granular permissions"
                            : "not reported"
                      }}
                    </dd>
                  </div>
                  <div v-if="conn.token">
                    <dt>Token expires</dt>
                    <dd>{{ tokenExpiryText(conn.token.expiresAt) }}</dd>
                  </div>
                  <div v-if="conn.isBot">
                    <dt>Account</dt>
                    <dd>project / group access token (bot user)</dd>
                  </div>
                </dl>
                <ul
                  v-if="ui?.connectionDetails === 'gitlab' && connectionWarnings(conn).length"
                  class="azure-connection-warnings"
                  role="list"
                >
                  <li v-for="warning in connectionWarnings(conn)" :key="warning">⚠ {{ warning }}</li>
                </ul>
                <p
                  v-if="ui?.hasGroupMembership && conn.groupMembership?.status === 'ok'"
                  class="connection-card__meta connection-card__meta--small"
                >
                  Reviewer groups: {{ conn.groupMembership.count }} recognised
                </p>
                <p
                  v-else-if="ui?.hasGroupMembership && conn.groupMembership?.status === 'error'"
                  class="connection-card__meta connection-card__meta--small connection-card__meta--danger"
                >
                  Reviewer groups not recognised: {{ conn.groupMembership.error }}
                </p>
                <div v-if="conn.lastError" class="connection-error" :title="conn.lastError">
                  <strong>Error:</strong>
                  {{ connectionErrorText(conn) }}
                </div>
                <p
                  :class="['connection-card__sync', connectionSync(conn).failed && 'connection-card__sync--failed']"
                  :title="connectionSync(conn).title"
                >
                  {{ connectionSync(conn).text }}
                </p>
              </article>
            </div>
            <p class="connection-review-root">
              {{ ui?.azureStyleCard ? "📂 " : "" }}Review root: <code>{{ reviewRoot || "not set" }}</code>
            </p>
          </template>
          <!-- Activity log tab -->
          <template v-else-if="tab.id === 'activity' && activeTab === 'activity'">
            <AuditLog :provider="provider" />
          </template>
          <GiteaWorkspaceTab
            v-else-if="isGitea && activeTab === tab.id && giteaTabs.has(tab.id)"
            :mode="tab.id"
            :connections="connections"
          />
          <template v-else-if="tab.id === 'issues' && activeTab === 'issues'">
            <GitLabIssuesPane v-if="providerId === 'gitlab'" :connections="connections" />
            <JiraHeaderSearch v-else :ref="setIssuesSearch" github-pane />
          </template>
          <ReviewAttentionPane
            v-else-if="tab.id === 'waiting' && activeTab === 'waiting'"
            :opening="Boolean(openingPrKey)"
            @open-review="(row) => onOpenPr({ ...row, targetProvider: row.provider })"
          />
          <GitHubActionsPane v-else-if="tab.id === 'actions' && activeTab === 'actions'" :connections="connections" />
          <GitLabProjectPipelinesPane
            v-else-if="tab.id === 'project-pipelines' && activeTab === 'project-pipelines'"
            :connections="connections"
          />
          <template v-else-if="tab.id === 'projects' && activeTab === 'projects'">
            <GitHubProjectsPane
              :connections="connections"
              :initial-view="projectsRequest"
              @view-consumed="onProjectsViewConsumed"
            />
          </template>
          <section
            v-else-if="tab.id === 'closed' && activeTab === 'closed'"
            class="github-inbox__closed"
            aria-label="Recently closed pull requests"
          >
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
                  closedBusy && !closedLoadingMore
                    ? "Loading…"
                    : closedPullRequests
                      ? "Refresh closed PRs"
                      : "Load closed PRs"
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
                <p v-else-if="closedPullRequests.partial" class="git-card__hint" role="status">
                  Showing partial results.
                </p>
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
          <!-- Pipelines tab (Azure only; GitLab's pipelines live in the merge request) -->
          <template v-else-if="tab.id === 'pipelines' && activeTab === 'pipelines'">
            <AzurePipelinesTab :connections="connections" :workspace-id="workspaceId" />
          </template>
          <!-- PR list tabs -->
          <template v-else-if="activeTab === tab.id">
            <GitHubFailureCallout
              v-for="account in githubInboxSyncFailures"
              :key="account.id"
              inset
              auto-retry
              :message="account.lastError || ''"
              :subject="account.label || account.id"
              :lead="`${account.label || account.id} · Pull requests could not be refreshed.`"
              :note="githubInboxStaleNote(account)"
            />
            <div v-if="githubInboxPartialAccounts.length" class="git-card__hint git-card__hint--warning" role="status">
              <p v-for="account in githubInboxPartialAccounts" :key="account.id">
                {{ account.label || account.id }} · GitHub inbox search results are incomplete.
              </p>
            </div>
            <p v-if="githubInboxDeferredCount" class="git-card__hint" role="status">
              {{ githubInboxDeferredCount }} pull request{{ githubInboxDeferredCount === 1 ? "" : "s" }} will be
              refreshed in later syncs.
            </p>
            <div
              v-if="ui?.hasSavedInboxViews || tabItems(activeTab).length || hasActiveFilters"
              class="azure-inbox__filters"
            >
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
                    :title="
                      overflowSelected.map((author) => author.uniqueName || author.name).join(', ') || 'More authors'
                    "
                  >
                    <span class="azure-inbox__more-label">{{ overflowChipLabel }}</span>
                    <span v-if="overflowSelected.length === 1" class="azure-inbox__pill">{{
                      overflowSelected[0].count
                    }}</span>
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
                    <span
                      v-for="author in authorOptions"
                      :key="author.key"
                      class="azure-inbox__chip azure-inbox__chip--counted"
                    >
                      <span>{{ author.label }}</span>
                      <span class="azure-inbox__pill">{{ author.count }}</span>
                    </span>
                  </div>
                </div>
                <div
                  v-if="ui?.hasSavedInboxViews && (tabItems(activeTab).length || inboxQuery)"
                  class="github-inbox__query"
                >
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
                    <CustomSelect
                      v-model="sortMode"
                      class="azure-inbox__sort"
                      aria-label="Sort"
                      :options="SORT_OPTIONS"
                    />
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
                        <input
                          v-model.trim="inboxViewName"
                          aria-label="Inbox view name"
                          placeholder="View name"
                          maxlength="60"
                        />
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
            <div v-if="displayGroups.length" class="azure-inbox__groups">
              <section v-for="group in displayGroups" :key="group.key" class="azure-repo-group">
                <h2 class="azure-repo-group__heading">
                  <button
                    type="button"
                    class="azure-repo-group__header"
                    :aria-expanded="!isCollapsed(group.key)"
                    :title="isCollapsed(group.key) ? 'Show this group' : 'Hide this group'"
                    @click="toggleGroup(group.key)"
                  >
                    <svg class="pr-icon azure-repo-group__chevron" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        v-for="d in isCollapsed(group.key) ? icons.chevronRight : icons.chevronDown"
                        :key="d"
                        :d="d"
                      />
                    </svg>
                    <span v-if="group.kind === 'repo'" class="azure-repo-group__tile" aria-hidden="true">
                      <svg class="pr-icon" viewBox="0 0 24 24">
                        <path v-for="d in icons.folderGit" :key="d" :d="d" />
                      </svg>
                    </span>
                    <span class="azure-repo-group__title">
                      <span v-if="group.project" class="azure-repo-group__project">{{ group.project }} /</span>
                      <span class="azure-repo-group__name">{{ group.label }}</span>
                    </span>
                    <span class="azure-repo-group__count">{{ group.items.length }}</span>
                    <small v-if="group.hint" class="azure-repo-group__hint">{{ group.hint }}</small>
                    <span v-if="group.kind === 'repo'" class="azure-repo-group__stats">
                      <span v-if="group.unread">{{ group.unread }} unread</span>
                      <span v-if="group.attention" class="azure-repo-group__attention"
                        >{{ group.attention }} {{ group.attention === 1 ? "needs" : "need" }} attention</span
                      >
                    </span>
                  </button>
                </h2>
                <div v-if="!isCollapsed(group.key)" class="azure-repo-group__body">
                  <template v-for="row in group.rows" :key="row.id">
                    <button
                      v-if="row.type === 'toggle'"
                      type="button"
                      class="azure-repo-group__older"
                      :aria-expanded="row.open"
                      :title="row.open ? 'Hide the older items' : 'Show the older items'"
                      @click="toggleOlder(group.key)"
                    >
                      <svg class="pr-icon" viewBox="0 0 24 24" aria-hidden="true">
                        <path v-for="d in row.open ? icons.chevronDown : icons.chevronRight" :key="d" :d="d" />
                      </svg>
                      <span class="azure-repo-group__older-label">{{ row.label }}</span>
                      <span>{{ row.sub }}</span>
                    </button>
                    <PrRow
                      v-else
                      :item="row.item"
                      :provider="provider"
                      :focused="
                        focusedPr?.prKey === row.item.prKey && focusedPr?.connectionId === row.item.connectionId
                      "
                      :show-repo="group.kind === 'bucket'"
                      :implied-reason-codes="group.impliedReasonCodes"
                      :current-user-login="connectionLogin(row.item.connectionId)"
                      :opening="row.item.prKey === openingPrKey"
                      :can-follow="provider === 'gitlab' && Boolean(appStore.getApi()?.setGitLabMergeRequestFollow)"
                      :follow-busy="row.item.prKey === followUpdatingKey"
                      @open="onOpenPr"
                      @browser="onOpenBrowser"
                      @seen="onMarkSeen"
                      @follow="onToggleGitLabFollow"
                    />
                  </template>
                </div>
              </section>
            </div>
            <div v-else-if="githubInboxNeverLoaded && !hasActiveFilters" class="azure-empty" role="status">
              <p>Pull requests couldn't be loaded yet.</p>
              <p class="git-card__hint">See the message above. strIDEterm tries again on the next refresh.</p>
            </div>
            <div v-else class="azure-empty">
              <p>
                {{ hasActiveFilters ? `No ${ui.prNoun}s match the selected filters.` : tab.emptyMessage }}
              </p>
            </div>
          </template>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, useId, watch, nextTick } from "vue";
import { useAppStore } from "../../stores/app.js";
import { useAzurePipelinesStore } from "../../stores/azure-pipelines.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useMobileShellMenus } from "../../composables/useMobileShellMenus.js";
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import { useInboxConnectionFocus } from "../../composables/useInboxConnectionFocus.js";
import { useDismissable } from "../../composables/useDismissable.js";
import PaneShell from "../layout/PaneShell.vue";
import CustomSelect from "../common/CustomSelect.vue";
import PrRow from "./PrRow.vue";
import { PR_ICONS, daysSince, isUnread } from "./prRowFormat.js";
import { formatRelativeAge } from "../../app/relative-age.js";
import AuditLog from "./azure/AzureAuditLog.vue";
import { useGitHubProjectsNavigation, type GitHubProjectsNavigation } from "../../stores/github-projects-navigation.js";
import { useGitHubIssuesNavigation } from "../../stores/github-issues-navigation.js";
import type { GitHubIssue } from "../../../electron/shared/github-issue.js";
import GitHubReviewPatch from "./azure/GitHubReviewPatch.vue";
import {
  gitHubMergeRequestIdPattern,
  gitHubPullRequestTitleQueryPattern,
  gitHubPullRequestSearchStates,
  gitHubPullRequestSearchAuthorPattern,
  gitHubPullRequestSearchLabelPattern,
  gitHubPullRequestSearchBranchPattern,
  type GitHubClosedPullRequests,
  type GitHubMergeRequestInspection,
  type GitHubPullRequestLookup,
  type GitHubPullRequestSearchResult,
  type GitHubPullRequestSearchState,
} from "../../../electron/shared/github-pr-lookup.js";
import {
  gitLabMergeRequestSearchAuthorPattern,
  gitLabMergeRequestSearchBranchPattern,
  gitLabMergeRequestSearchLabelPattern,
  gitLabMergeRequestSearchStates,
  gitLabMergeRequestSearchTitlePattern,
  type GitLabMergeRequestSearchState,
} from "../../../electron/shared/gitlab-merge-request-discovery.js";
import { gitHubWorkItemOrigin } from "../../../electron/shared/github-work-item.js";
import ReviewAttentionPane from "./ReviewAttentionPane.vue";
import GitHubActionsPane from "./GitHubActionsPane.vue";
import GitLabProjectPipelinesPane from "./GitLabProjectPipelinesPane.vue";
import GitLabIssuesPane from "./GitLabIssuesPane.vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import { userFacingMessage } from "../../lib/error-message.js";
import { readableGitHubFailure } from "../../lib/github-failure.js";
import { rlog } from "../../lib/renderer-log.js";
import GitHubProjectsPane from "./GitHubProjectsPane.vue";
import JiraHeaderSearch from "../layout/JiraHeaderSearch.vue";
import MarkdownContent from "./azure/MarkdownContent.vue";
import AzurePipelinesTab from "./azure/AzurePipelinesTab.vue";
import GiteaWorkspaceTab from "./gitea/GiteaWorkspaceTab.vue";
import {
  REVIEW_PROVIDERS,
  providerFromWorkspaceKind,
  type ReviewWorkspaceKind,
} from "../../../electron/shared/review-providers.js";
import { GITLAB_MIN_SUPPORTED_VERSION } from "../../../electron/shared/gitlab-types.js";
import type {
  GitLabMergeRequestPreview,
  GitLabMergeRequestSearchItem,
  GitLabMergeRequestSearchResult,
} from "../../../electron/shared/gitlab-merge-request-discovery.js";

const props = withDefaults(
  defineProps<{ workspaceId: string; showHeader?: boolean; provider?: ReviewWorkspaceKind }>(),
  { showHeader: false, provider: "azure" },
);

// What each inbox offers: the feature flags (author filter, attention buckets, inbox Pipelines tab) come from the
// registry's `capabilities`; this table only holds the per-kind copy. The record type makes a new provider a compile error.
interface InboxUi {
  accent: string;
  emptyHint: string;
  addLabel: string;
  quickFixTitle?: string;
  refreshTitle?: string;
  addConnectionTitle?: string;
  editConnectionTitle?: string;
  deleteConnectionTitle?: string;
  /** What a connection card shows under its name: the Azure organization URL, or host URL and signed-in login. */
  connectionHost: "org-url" | "host-url-and-login";
  /** Connection card body: which filters and facts it lists. */
  connectionDetails: ReviewWorkspaceKind;
  /** Open a merge request by pasted reference or URL (the form above the lists). */
  hasOpenByReference: boolean;
  /** Reviewer-group recognition status on the connection card (Azure DevOps). */
  hasGroupMembership: boolean;
  /** Azure DevOps errors carry multi-line server text. */
  preWrapErrors: boolean;
  /** Azure DevOps decorates the review root and right-aligns the card actions. */
  azureStyleCard: boolean;
}
const INBOX_UI: Record<ReviewWorkspaceKind, InboxUi> = {
  azure: {
    accent: "var(--accent)",
    emptyHint: "Add a connection with organization URL, login, PAT and review checkout path.",
    addLabel: "Add Azure connection",
    quickFixTitle:
      "Open the Quick-fix wizard: pick an Azure project & repo, branch off and start work without leaving the IDE.",
    refreshTitle:
      "Force re-poll all Azure DevOps connections now (PR list, comments, votes). Skips the configured poll interval.",
    addConnectionTitle: "Add a new Azure DevOps connection (organization URL, login, PAT, project filters).",
    editConnectionTitle: "Edit this connection (organization URL, PAT, project filters, poll interval, review root).",
    deleteConnectionTitle: "Delete this Azure DevOps connection. PR cache and audit log entries for it remain on disk.",
    connectionHost: "org-url",
    connectionDetails: "azure",
    hasOpenByReference: false,
    hasGroupMembership: true,
    preWrapErrors: true,
    azureStyleCard: true,
  },
  github: {
    accent: REVIEW_PROVIDERS.github.color,
    emptyHint: "Add a connection with host URL, PAT, and review checkout path.",
    addLabel: "Add GitHub connection",
    editConnectionTitle:
      "Edit this connection (host URL, token, owner and repository filters, poll interval, review root).",
    deleteConnectionTitle: "Delete this GitHub connection and its stored token. Nothing changes on GitHub.",
    connectionHost: "host-url-and-login",
    connectionDetails: "github",
    hasOpenByReference: false,
    hasGroupMembership: false,
    preWrapErrors: false,
    azureStyleCard: false,
  },
  gitea: {
    accent: REVIEW_PROVIDERS.gitea.color,
    emptyHint: "Add a Gitea instance and access token from the desktop.",
    addLabel: "Add Gitea connection",
    quickFixTitle: "Create a branch workspace from a Gitea repository.",
    connectionHost: "host-url-and-login",
    connectionDetails: "gitea",
    hasOpenByReference: true,
    hasGroupMembership: false,
    preWrapErrors: false,
    azureStyleCard: false,
  },
  gitlab: {
    accent: REVIEW_PROVIDERS.gitlab.color,
    emptyHint: "Add a connection with the GitLab host URL, an access token and a review checkout path.",
    addLabel: "Add GitLab connection",
    quickFixTitle:
      "Open the Quick-fix wizard: pick a GitLab project, branch off and start work without leaving the IDE.",
    refreshTitle: "Force re-poll all GitLab connections now. Skips the configured poll interval.",
    addConnectionTitle: "Add a new GitLab connection (host URL, access token, project filters).",
    editConnectionTitle: "Edit this connection (host URL, token, project filters, poll interval, review root).",
    deleteConnectionTitle:
      "Delete this GitLab connection. The token is removed from the credential store; the audit log entries remain.",
    connectionHost: "host-url-and-login",
    connectionDetails: "gitlab",
    hasOpenByReference: true,
    hasGroupMembership: false,
    preWrapErrors: false,
    azureStyleCard: false,
  },
};
// An unknown provider is an error state, never another provider's inbox.
const providerId = computed(() => providerFromWorkspaceKind(props.provider));
const ui = computed(() => {
  const id = providerId.value;
  if (!id) return null;
  // eslint-disable-next-line security/detect-object-injection -- keyed by a registry workspace kind
  const info = REVIEW_PROVIDERS[id];
  const { hasAuthorFilter, hasPipelinesTab, hasProjectPipelinesTab, hasAttentionBuckets, hasWaitingOnMe } =
    info.capabilities;
  return {
    ...INBOX_UI[info.workspaceKind],
    hasAuthorFilter,
    hasSavedInboxViews: info.capabilities.hasSavedInboxViews,
    hasAttentionBuckets,
    hasWaitingOnMe,
    hasInboxPipelinesTab: hasPipelinesTab,
    hasProjectPipelinesTab,
    defaultTab: hasAttentionBuckets ? ("attention" as const) : ("all" as const),
    label: info.label,
    prNoun: info.prNoun,
    color: info.color,
    prNounShort: info.prNounShort,
    repoOwnerSplit: info.repoOwnerSplit,
    hasProjectLevel: info.capabilities.hasProjectLevel,
  };
});
const isGitHub = computed(() => providerId.value === "github");
const isGitea = computed(() => providerId.value === "gitea");
const giteaTabs = new Set(["issues", "actions", "projects", "closed", "find"]);

const provider = computed(() => props.provider);

const appStore = useAppStore();
const pipelinesStore = useAzurePipelinesStore();
const notifications = useNotificationStore();
const canEditConnections = computed(() => !isGitea.value || !!appStore.getApi()?.saveGiteaConnection);
// Fetch + keep this provider's inbox (lists + connections) current while mounted.
useResourceInterest(() => (providerId.value ? REVIEW_PROVIDERS[providerId.value].inboxResourceKey : []));
const { isMobile, menuOpen, tabsMenuOpen, toggleActionsMenu, toggleTabsMenu, closeAllMenus, onTabClick } =
  useMobileShellMenus({
    onSelectTab: (id) => {
      activeTab.value = id;
    },
  });

const busyAction = ref<string>("");
// prKey currently being opened — drives the per-row spinner and disables the
// button so a slow clone/checkout can't be double-clicked. Single-flight:
// while one PR is opening, other Review buttons are ignored too.
const openingPrKey = ref<string>("");
const followUpdatingKey = ref<string>("");
// Azure DevOps and GitLab default to "Needs attention" so the most actionable items surface first (they sub-bucket
// it by role); GitHub has no equivalent tab content, so it defaults to the generic All tab.
const activeTab = ref<string>(ui.value?.defaultTab ?? "all");
const projectsNavigation = useGitHubProjectsNavigation();
const projectsRequest = ref<GitHubProjectsNavigation | null>(null);
function onProjectsViewConsumed(view: GitHubProjectsNavigation): void {
  if (projectsRequest.value === view) projectsRequest.value = null;
}
watch(
  [() => projectsNavigation.request, () => props.workspaceId, isGitHub],
  ([request, workspaceId, github]) => {
    if (!github || projectsRequest.value?.workspaceId !== workspaceId) projectsRequest.value = null;
    if (!github || request?.workspaceId !== workspaceId) return;
    projectsRequest.value = request;
    projectsNavigation.request = null;
    activeTab.value = "projects";
  },
  { immediate: true },
);

const openError = ref<string>("");

// Provider state = core badges/connections + the on-demand inbox detail
// fetched via the resource interest above. Backend ships connections for
// every open profile (see getAzureConnections/getGitHubConnections); each
// window shows only its own profile's connections.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const providerData = computed<Record<string, any>>(() =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ui.value ? (appStore.providerState(props.provider) as any) || {} : {},
);
const connections = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all = (providerData.value.connections || []) as any[];
  const myProfileId = appStore.myActiveProfileId || "default";
  return all.filter((c) => (c.profileId || "default") === myProfileId);
});
function connectionErrorText(conn: { lastError: string; label: string }): string {
  // GitHub errors are rewritten into advice; the other providers' messages are shown as they are.
  if (isGitHub.value) return readableGitHubFailure(conn.lastError, conn.label, true);
  return conn.lastError;
}
const githubInboxSyncFailures = computed(() => {
  if (!isGitHub.value) return [];
  return connections.value.filter((account) => account.enabled !== false && account.status === "error");
});
/** The failure is the only thing that happened in this session: no list was ever loaded to keep showing. */
const githubInboxNeverLoaded = computed(
  () =>
    githubInboxSyncFailures.value.some((account) => !account.inboxStale) &&
    !(inbox.value.recentlyUpdated?.length || inbox.value.needsAttention?.length),
);
function githubInboxStaleNote(account: { inboxStale?: boolean; lastSuccessAt?: string | null }): string {
  if (!account.inboxStale) return "";
  return account.lastSuccessAt
    ? `Showing pull requests from the last successful sync (${new Date(account.lastSuccessAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}).`
    : "Showing pull requests from the last successful sync.";
}
const githubInboxPartialAccounts = computed(() => {
  if (!isGitHub.value) return [];
  return connections.value.filter((account) => account.enabled !== false && account.inboxSearchPartial === true);
});
const githubInboxDeferredCount = computed(() => {
  if (!isGitHub.value) return 0;
  return connections.value.reduce(
    (sum, account) => sum + (account.enabled === false ? 0 : Number(account.inboxDeferred) || 0),
    0,
  );
});
// PR summaries in the backend snapshot aggregate across all profiles. Scope
// them to this window by keeping only PRs whose connection belongs to the
// filtered `connections` list. Without this, a window viewing profile A
// still showed PR counts and listings for profile B's connections — and
// clicking Review on one of those leaked PRs created the review sub-
// workspace under profile B, surfacing the cross-profile leak visibly.
// Read defensively: only a GitLab snapshot sets these (`partial`, `partialReason`).
const partialConnections = computed(() => connections.value.filter((c) => c.partial === true));
const lookupOpen = ref(false);
const lookupInput = ref<HTMLInputElement | null>(null);
const lookupConnection = ref("");
const lookupText = ref("");
const lookupResult = ref<GitHubPullRequestLookup | null>(null);
const stackMergeCheckBusy = ref(false);
const stackMergeHandoffUrl = ref("");
const stackMergeCheckMessage = ref("");
let stackMergeCheckGeneration = 0;
let stackMergeRead: AbortController | undefined;
watch(
  lookupResult,
  () => {
    stackMergeRead?.abort();
    stackMergeCheckGeneration++;
    stackMergeCheckBusy.value = false;
    stackMergeHandoffUrl.value = "";
    stackMergeCheckMessage.value = "";
  },
  { flush: "sync" },
);
const mergeRequestId = ref("");
const mergeRequestHintId = useId();
const validMergeRequestId = computed(() => gitHubMergeRequestIdPattern.test(mergeRequestId.value));
const mergeRequestInspection = ref<
  GitHubMergeRequestInspection & { currentHeadSha?: string; pendingForCurrentHead: boolean }
>();
const mergeRequestError = ref("");
const mergeRequestBusy = ref(false);
let mergeRequestGeneration = 0;
let mergeRequestRead: AbortController | undefined;
const mergeRequestStatusLabels = {
  pending: "Pending",
  merged: "Merged",
  enqueued: "Added to merge queue",
  failed: "Failed",
  "not-found": "Result not found or expired",
  unavailable: "Result unavailable",
};
const mergeActionLabels = { default: "Repository default", direct_merge: "Direct merge", merge_queue: "Merge queue" };
const mergeQueueStatusLabels = {
  enqueued: "In merge queue",
  "not-enqueued": "Outside merge queue",
  unknown: "Unknown",
};
watch(
  lookupResult,
  (result, previous) => {
    if (
      result &&
      previous &&
      result.prKey === previous.prKey &&
      result.webUrl === previous.webUrl &&
      result.pullRequestNodeId === previous.pullRequestNodeId &&
      result.pullRequestRestId === previous.pullRequestRestId
    )
      return;
    mergeRequestId.value = "";
  },
  { flush: "sync" },
);
watch(
  [lookupResult, mergeRequestId],
  () => {
    mergeRequestRead?.abort();
    mergeRequestGeneration++;
    mergeRequestInspection.value = undefined;
    mergeRequestError.value = "";
    mergeRequestBusy.value = false;
  },
  { flush: "sync" },
);
const stackRetryBusy = ref(false);
const stackRetryMessage = ref("");
watch(
  lookupResult,
  () => {
    stackRetryMessage.value = "";
  },
  { flush: "sync" },
);

const lookupError = ref("");
const lookupUnfollowed = ref(false);
const lookupBusy = ref(false);
const followLookupBusy = ref(false);
const canFollowLookup = computed(() => Boolean(appStore.getApi()?.setGitHubPullRequestFollow));
const lookupLinkCopied = ref(false);
const lookupFiles = ref<GitHubPullRequestLookup["files"]>();
const lookupFilesOpen = ref(false);
const lookupFilesTruncated = ref(false);
const lookupFilesNextPage = ref<number>();
const lookupFile = ref("");
const lookupPatch = ref<{ path: string; patch: string; additions?: number; deletions?: number }>();
const lookupSplit = ref(false);
const lookupHideWhitespace = ref(false);
const lookupWrap = ref<boolean>();
const lookupDiffError = ref("");
const lookupDiffLoading = ref(false);
let lookupDiffGeneration = 0;
let lookupDiffRead: AbortController | undefined;
watch(lookupResult, () => {
  lookupDiffRead?.abort();
  lookupLinkCopied.value = false;
  lookupDiffGeneration++;
  lookupFiles.value = undefined;
  lookupFilesOpen.value = false;
  lookupFilesTruncated.value = false;
  lookupFilesNextPage.value = undefined;
  lookupFile.value = "";
  lookupPatch.value = undefined;
  lookupDiffError.value = "";
  lookupDiffLoading.value = false;
});

function onLookupFilesToggle(event: Event) {
  lookupFilesOpen.value = (event.currentTarget as HTMLDetailsElement).open;
  if (lookupFilesOpen.value && !lookupFiles.value && !lookupDiffLoading.value) {
    void loadLookupDiff();
  }
}
function openLookupPatch(path: string) {
  lookupFile.value = path;
  lookupPatch.value = undefined;
  if (path) return loadLookupDiff(path);
}
async function loadLookupDiff(filePath?: string, fileListPage?: number) {
  const api = appStore.getApi();
  const result = lookupResult.value;
  if (!api?.lookupGitHubPullRequest || !result) return;
  lookupDiffRead?.abort();
  const controller = new AbortController();
  lookupDiffRead = controller;
  const request = ++lookupDiffGeneration;
  lookupDiffError.value = "";
  lookupDiffLoading.value = true;
  try {
    const diff = await api.lookupGitHubPullRequest(
      {
        connectionId: lookupConnection.value,
        reference: result.webUrl,
        ...(result.headSha && { expectedHeadSha: result.headSha }),
        ...(result.baseSha && { expectedBaseSha: result.baseSha }),
        ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
        ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
        ...(filePath ? { filePath } : { includeFiles: true }),
        ...(fileListPage && { fileListPage }),
      },
      controller.signal,
    );
    if (controller.signal.aborted || request !== lookupDiffGeneration) return;
    if (
      diff.prKey.toLowerCase() !== result.prKey.toLowerCase() ||
      (result.pullRequestNodeId && result.pullRequestNodeId !== diff.pullRequestNodeId) ||
      (result.pullRequestRestId !== undefined && result.pullRequestRestId !== diff.pullRequestRestId) ||
      (result.headSha && result.headSha !== diff.headSha) ||
      (result.baseSha && result.baseSha !== diff.baseSha)
    ) {
      throw new Error("The pull request revision changed. Refresh the PR preview before viewing its diff.");
    }
    if (filePath) {
      lookupPatch.value = diff.patch
        ? { path: filePath, patch: diff.patch, additions: diff.patchAdditions, deletions: diff.patchDeletions }
        : undefined;
    } else {
      const files = new Map((fileListPage ? lookupFiles.value || [] : []).map((file) => [file.path, file]));
      for (const file of diff.files || []) files.set(file.path, file);
      lookupFiles.value = [...files.values()];
      lookupFilesNextPage.value =
        diff.filesNextPage && diff.filesNextPage > (fileListPage ?? 1) ? diff.filesNextPage : undefined;
      lookupFilesTruncated.value = Boolean(diff.filesTruncated);
    }
  } catch (error) {
    if (controller.signal.aborted || request !== lookupDiffGeneration) return;
    lookupDiffError.value = readableGitHubFailure(userFacingMessage(error, "GitHub could not load the diff."));
  } finally {
    if (lookupDiffRead === controller) lookupDiffRead = undefined;
    if (request === lookupDiffGeneration) lookupDiffLoading.value = false;
  }
}
let lookupGeneration = 0;
let lookupRead: AbortController | undefined;
const lookupAccount = computed(() => connections.value.find((item) => item.id === lookupConnection.value));
const gitlabSearchConnectionScope = computed(() => {
  const account = lookupAccount.value;
  return account?.enabled !== false && account?.id && account.hostUrl
    ? JSON.stringify([
        account.id,
        account.currentUserId || account.userId || "",
        account.currentUserLogin || account.login || "",
        account.hostUrl,
        account.apiBaseUrl,
        account.tokenRef,
        account.connectionScopeRevision,
        account.projectFilters,
      ])
    : "";
});
const gitlabSavedSearchKey = computed(() =>
  gitlabSearchConnectionScope.value
    ? `strideterm.gitlab-title-searches.${encodeURIComponent(
        JSON.stringify([appStore.myActiveProfileId || "default", gitlabSearchConnectionScope.value]),
      )}`
    : "",
);
const gitlabSearchQuery = ref("");
const gitlabPreviewReference = ref("");
const gitlabSearchState = ref<GitLabMergeRequestSearchState>("all");
const gitlabSearchStateOptions = [
  { value: "all", label: "Any state" },
  { value: "opened", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "merged", label: "Merged" },
];
const gitlabSearchDraft = ref<boolean>();
const gitlabSearchDraftOptions = [
  { value: "all", label: "Any draft status" },
  { value: "true", label: "Draft" },
  { value: "false", label: "Ready for review" },
];
const gitlabSearchAuthor = ref("");
const gitlabSearchLabel = ref("");
const gitlabSearchHead = ref("");
const gitlabSearchBase = ref("");
const gitlabSearchResult = ref<GitLabMergeRequestSearchResult | null>(null);
const gitlabSearchBusy = ref(false);
const gitlabSearchError = ref("");
type SavedGitLabSearch = {
  query: string;
  state: GitLabMergeRequestSearchState;
  draft?: boolean;
  author?: string;
  label?: string;
  head?: string;
  base?: string;
};
const gitlabSearchStateLabels: Record<GitLabMergeRequestSearchState, string> = {
  all: "Any state",
  opened: "Open",
  closed: "Closed",
  merged: "Merged",
};
const currentGitLabSearch = computed<SavedGitLabSearch>(() => ({
  query: gitlabSearchQuery.value,
  state: gitlabSearchState.value,
  ...(gitlabSearchDraft.value !== undefined && { draft: gitlabSearchDraft.value }),
  ...(gitlabSearchAuthor.value && { author: gitlabSearchAuthor.value.toLowerCase() }),
  ...(gitlabSearchLabel.value && { label: gitlabSearchLabel.value }),
  ...(gitlabSearchHead.value && { head: gitlabSearchHead.value }),
  ...(gitlabSearchBase.value && { base: gitlabSearchBase.value }),
}));
const gitlabSavedSearchLimit = 20;
const gitlabSavedSearches = ref<SavedGitLabSearch[]>([]);
function gitlabSearchKeyOf(search: SavedGitLabSearch): string {
  return JSON.stringify([
    search.query,
    search.state,
    search.draft,
    search.author?.toLowerCase(),
    search.label?.toLowerCase(),
    search.head,
    search.base,
  ]);
}
function savedGitLabSearchLabel(search: SavedGitLabSearch): string {
  return [
    search.query,
    ...(search.state !== "all" ? [gitlabSearchStateLabels[search.state]] : []),
    ...(search.draft === undefined ? [] : [search.draft ? "Draft" : "Ready for review"]),
    ...(search.author ? [`@${search.author}`] : []),
    ...(search.label ? [search.label] : []),
    ...(search.head ? [`From ${search.head}`] : []),
    ...(search.base ? [`Into ${search.base}`] : []),
  ]
    .filter(Boolean)
    .join(" · ");
}
function isValidGitLabSearch(value: unknown): value is SavedGitLabSearch {
  if (!value || typeof value !== "object") return false;
  const { query, state, author, head, base, label, draft } = value as Partial<SavedGitLabSearch>;
  const validBranch = (branch: unknown) =>
    branch === undefined || (typeof branch === "string" && gitLabMergeRequestSearchBranchPattern.test(branch));
  return (
    typeof query === "string" &&
    query.length <= 120 &&
    query === query.trim() &&
    ((query.length >= 2 && gitLabMergeRequestSearchTitlePattern.test(query)) ||
      (query === "" && Boolean(head || base || author || label || draft !== undefined))) &&
    state !== undefined &&
    gitLabMergeRequestSearchStates.includes(state) &&
    (draft === undefined || typeof draft === "boolean") &&
    (author === undefined || (typeof author === "string" && gitLabMergeRequestSearchAuthorPattern.test(author))) &&
    (label === undefined ||
      (typeof label === "string" && label === label.trim() && gitLabMergeRequestSearchLabelPattern.test(label))) &&
    validBranch(head) &&
    validBranch(base)
  );
}
const validGitLabSearch = computed(() => isValidGitLabSearch(currentGitLabSearch.value));
function readGitLabSavedSearches(key: string): SavedGitLabSearch[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    const searches = new Map<string, SavedGitLabSearch>();
    for (const search of stored.slice(0, gitlabSavedSearchLimit)) {
      if (!isValidGitLabSearch(search)) continue;
      const normalized: SavedGitLabSearch = {
        query: search.query,
        state: search.state,
        ...(search.draft !== undefined && { draft: search.draft }),
        ...(search.author && { author: search.author.toLowerCase() }),
        ...(search.label && { label: search.label }),
        ...(search.head && { head: search.head }),
        ...(search.base && { base: search.base }),
      };
      searches.set(gitlabSearchKeyOf(normalized), normalized);
    }
    return [...searches.values()];
  } catch {
    return [];
  }
}
watch(
  gitlabSavedSearchKey,
  (key) => {
    gitlabSearchQuery.value = "";
    gitlabSearchState.value = "all";
    gitlabSearchDraft.value = undefined;
    gitlabSearchAuthor.value = "";
    gitlabSearchLabel.value = "";
    gitlabSearchHead.value = "";
    gitlabSearchBase.value = "";
    gitlabSavedSearches.value = readGitLabSavedSearches(key);
  },
  { immediate: true },
);
const canSaveGitLabSearch = computed(
  () =>
    Boolean(gitlabSavedSearchKey.value) &&
    validGitLabSearch.value &&
    gitlabSavedSearches.value.length < gitlabSavedSearchLimit &&
    !gitlabSavedSearches.value.some(
      (search) => gitlabSearchKeyOf(search) === gitlabSearchKeyOf(currentGitLabSearch.value),
    ),
);
function updateSavedGitLabSearch(search: SavedGitLabSearch, save: boolean) {
  const key = gitlabSavedSearchKey.value;
  if (!key || !isValidGitLabSearch(search)) return;
  const stored = readGitLabSavedSearches(key);
  const remaining = stored.filter((entry) => gitlabSearchKeyOf(entry) !== gitlabSearchKeyOf(search));
  const next = save ? [search, ...remaining] : remaining;
  if (next.length > gitlabSavedSearchLimit) return;
  try {
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    gitlabSavedSearches.value = next;
  } catch (error) {
    notifications.showError("Could not update saved GitLab searches", error);
  }
}
async function runSavedGitLabSearch(search: SavedGitLabSearch) {
  const key = gitlabSavedSearchKey.value;
  gitlabSearchQuery.value = search.query;
  gitlabSearchState.value = search.state;
  gitlabSearchDraft.value = search.draft;
  gitlabSearchAuthor.value = search.author || "";
  gitlabSearchLabel.value = search.label || "";
  gitlabSearchHead.value = search.head || "";
  gitlabSearchBase.value = search.base || "";
  await nextTick();
  if (
    key === gitlabSavedSearchKey.value &&
    gitlabSearchKeyOf(currentGitLabSearch.value) === gitlabSearchKeyOf(search)
  ) {
    await searchGitLabByTitle();
  }
}
const gitlabPreview = ref<GitLabMergeRequestPreview | null>(null);
const gitlabPreviewBusy = ref(false);
const gitlabPreviewError = ref("");
const gitlabPreviewFile = ref("");
const gitlabPreviewSelectedFile = computed(() =>
  gitlabPreview.value?.files.find((file) => file.path === gitlabPreviewFile.value),
);
const gitlabFollowBusy = ref(false);
type SavedGitLabMergeRequest = {
  reference: string;
  projectPath: string;
  projectId: number;
  iid: number;
  title: string;
  headSha?: string;
};
const gitlabSavedKey = computed(() => {
  const account = lookupAccount.value;
  return account?.enabled !== false && account?.id && account.hostUrl
    ? `strideterm.gitlab-saved-mrs.${encodeURIComponent(
        JSON.stringify([
          appStore.myActiveProfileId || "default",
          account.id,
          account.currentUserId || account.userId || "",
          account.currentUserLogin || account.login || "",
          account.hostUrl,
        ]),
      )}`
    : "";
});
const gitlabSavedReferences = ref<SavedGitLabMergeRequest[]>([]);
function isGitLabSavedReference(value: unknown): value is SavedGitLabMergeRequest {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<SavedGitLabMergeRequest>;
  if (
    typeof entry.reference !== "string" ||
    entry.reference.length > 2048 ||
    !Number.isSafeInteger(entry.projectId) ||
    !Number.isSafeInteger(entry.iid) ||
    Number(entry.projectId) < 1 ||
    Number(entry.iid) < 1 ||
    typeof entry.projectPath !== "string" ||
    !entry.projectPath ||
    typeof entry.title !== "string"
  )
    return false;
  try {
    const url = new URL(entry.reference);
    const hostUrl = new URL(String(lookupAccount.value?.hostUrl || ""));
    const prefix = hostUrl.pathname.replace(/\/+$/, "");
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === hostUrl.origin &&
      (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) &&
      url.pathname.endsWith(`/-/merge_requests/${entry.iid}`)
    );
  } catch {
    return false;
  }
}
function readGitLabSavedReferences(key: string): SavedGitLabMergeRequest[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    const rows = new Map<string, SavedGitLabMergeRequest>();
    for (const item of stored) {
      if (isGitLabSavedReference(item) && !rows.has(item.reference.toLowerCase()))
        rows.set(item.reference.toLowerCase(), item);
      if (rows.size >= 20) break;
    }
    return [...rows.values()];
  } catch {
    return [];
  }
}
watch(gitlabSavedKey, (key) => (gitlabSavedReferences.value = readGitLabSavedReferences(key)), { immediate: true });
watch(
  [
    gitlabSearchConnectionScope,
    gitlabSearchQuery,
    gitlabSearchState,
    gitlabSearchDraft,
    gitlabSearchAuthor,
    gitlabSearchLabel,
    gitlabSearchHead,
    gitlabSearchBase,
    () => appStore.myActiveProfileId,
  ],
  () => {
    gitlabSearchGeneration++;
    gitlabSearchResult.value = null;
    gitlabSearchError.value = "";
    gitlabSearchBusy.value = false;
  },
);
watch(gitlabPreview, () => (gitlabPreviewFile.value = ""));
let gitlabSearchGeneration = 0;
let gitlabPreviewGeneration = 0;
async function searchGitLabByTitle(page?: number) {
  const api = appStore.getApi();
  const connectionId = lookupConnection.value;
  const query = gitlabSearchQuery.value;
  const connectionScope = gitlabSearchConnectionScope.value;
  if (
    !api?.searchGitLabMergeRequests ||
    !connectionId ||
    !connectionScope ||
    lookupAccount.value?.enabled === false ||
    !validGitLabSearch.value ||
    gitlabSearchBusy.value
  )
    return;
  const previous = page ? gitlabSearchResult.value : null;
  if (page && previous?.nextPage !== page) return;
  const generation = ++gitlabSearchGeneration;
  const profile = appStore.myActiveProfileId;
  gitlabSearchBusy.value = true;
  gitlabSearchError.value = "";
  if (!previous) gitlabSearchResult.value = null;
  try {
    const result = await api.searchGitLabMergeRequests({
      connectionId,
      query,
      ...(gitlabSearchState.value !== "all" && { state: gitlabSearchState.value }),
      ...(gitlabSearchDraft.value !== undefined && { draft: gitlabSearchDraft.value }),
      ...(currentGitLabSearch.value.author && { author: currentGitLabSearch.value.author }),
      ...(gitlabSearchLabel.value && { label: gitlabSearchLabel.value }),
      ...(gitlabSearchHead.value && { head: gitlabSearchHead.value }),
      ...(gitlabSearchBase.value && { base: gitlabSearchBase.value }),
      ...(page && { page }),
    });
    if (
      generation !== gitlabSearchGeneration ||
      profile !== appStore.myActiveProfileId ||
      connectionId !== lookupConnection.value ||
      connectionScope !== gitlabSearchConnectionScope.value
    )
      return;
    if (!previous) gitlabSearchResult.value = result;
    else {
      const items = new Map(previous.items.map((item) => [item.prKey, item]));
      for (const item of result.items) if (!items.has(item.prKey)) items.set(item.prKey, item);
      gitlabSearchResult.value = { ...result, items: [...items.values()], partial: previous.partial || result.partial };
    }
  } catch (error) {
    if (generation === gitlabSearchGeneration)
      gitlabSearchError.value = userFacingMessage(error, "GitLab merge request search failed.");
  } finally {
    if (generation === gitlabSearchGeneration) gitlabSearchBusy.value = false;
  }
}
async function previewGitLabMergeRequest(
  reference: string,
  pin?: Partial<GitLabMergeRequestSearchItem> | SavedGitLabMergeRequest,
) {
  const api = appStore.getApi();
  const connectionId = lookupConnection.value;
  if (!api?.lookupGitLabMergeRequest || !connectionId || gitlabPreviewBusy.value) return;
  const generation = ++gitlabPreviewGeneration;
  const profile = appStore.myActiveProfileId;
  gitlabPreviewBusy.value = true;
  gitlabPreviewError.value = "";
  gitlabPreview.value = null;
  try {
    const result = await api.lookupGitLabMergeRequest({
      connectionId,
      reference,
      ...(pin?.projectId !== undefined && { expectedProjectId: pin.projectId }),
      ...(pin?.iid !== undefined && { expectedIid: pin.iid }),
      ...(pin?.headSha && { expectedHeadSha: pin.headSha }),
    });
    if (
      generation !== gitlabPreviewGeneration ||
      profile !== appStore.myActiveProfileId ||
      connectionId !== lookupConnection.value
    )
      return;
    if (
      result.connectionId !== connectionId ||
      (pin && /^https?:\/\//i.test(reference) && result.webUrl.toLowerCase() !== reference.toLowerCase()) ||
      (pin?.projectId !== undefined && result.projectId !== pin.projectId) ||
      (pin?.iid !== undefined && result.iid !== pin.iid) ||
      (pin?.headSha && result.headSha.toLowerCase() !== pin.headSha.toLowerCase())
    )
      throw new Error("GitLab returned a different merge request or revision. Search again to refresh it.");
    gitlabPreview.value = result;
  } catch (error) {
    if (generation === gitlabPreviewGeneration)
      gitlabPreviewError.value = userFacingMessage(error, "Could not load the GitLab merge request preview.");
  } finally {
    if (generation === gitlabPreviewGeneration) gitlabPreviewBusy.value = false;
  }
}
function saveGitLabPreview() {
  const preview = gitlabPreview.value;
  const key = gitlabSavedKey.value;
  if (!preview || !key || gitlabSavedReferences.value.some((entry) => entry.reference === preview.webUrl)) return;
  const saved = [
    {
      reference: preview.webUrl,
      projectPath: preview.projectPath,
      projectId: preview.projectId,
      iid: preview.iid,
      title: preview.title,
      ...(preview.headSha && { headSha: preview.headSha }),
    },
    ...gitlabSavedReferences.value,
  ].slice(0, 20);
  try {
    localStorage.setItem(key, JSON.stringify(saved));
    gitlabSavedReferences.value = saved;
  } catch (error) {
    notifications.showError("Could not save merge request", error);
  }
}
function removeGitLabSavedReference(saved: SavedGitLabMergeRequest) {
  const key = gitlabSavedKey.value;
  if (!key) return;
  const next = gitlabSavedReferences.value.filter((entry) => entry.reference !== saved.reference);
  try {
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    gitlabSavedReferences.value = next;
  } catch (error) {
    notifications.showError("Could not remove saved merge request", error);
  }
}
async function toggleGitLabPreviewFollow() {
  const preview = gitlabPreview.value;
  const api = appStore.getApi();
  if (!preview || !api?.setGitLabMergeRequestFollow || gitlabFollowBusy.value) return;
  gitlabFollowBusy.value = true;
  try {
    const result = await api.setGitLabMergeRequestFollow({
      connectionId: preview.connectionId,
      reference: preview.webUrl,
      prKey: preview.prKey,
      expectedProjectId: preview.projectId,
      expectedIid: preview.iid,
      follow: !preview.followed,
    });
    if (gitlabPreview.value === preview) gitlabPreview.value = { ...preview, followed: result.followed };
  } catch (error) {
    if (gitlabPreview.value === preview) notifications.showError("Could not update merge request following", error);
  } finally {
    gitlabFollowBusy.value = false;
  }
}
const lookupAccountScope = computed(() => {
  const account = lookupAccount.value;
  return JSON.stringify([
    account?.id,
    account?.enabled,
    account?.accessDenied,
    account?.connectionScopeRevision,
    account?.hostUrl,
    account?.apiBaseUrl,
    account?.currentUserLogin,
    account?.tokenRef,
    account?.repositoryFilters,
    account?.ownerFilters,
  ]);
});
const lookupOrigin = computed(() => gitHubWorkItemOrigin(lookupAccount.value?.hostUrl || "https://github.com"));
const savedLookupKey = computed(() => {
  const account = lookupAccount.value;
  return account?.enabled !== false && account?.id && account.currentUserLogin && lookupOrigin.value
    ? `strideterm.github-saved-prs.${encodeURIComponent(
        JSON.stringify([
          appStore.myActiveProfileId || "default",
          account.id,
          account.currentUserLogin,
          lookupOrigin.value,
        ]),
      )}`
    : "";
});
const savedLookupLimit = 20;
type SavedPullRequestReference = { url: string; nodeId?: string; restId?: number };
const savedLookupReferences = ref<SavedPullRequestReference[]>([]);
function savedLookupLabel(value: string) {
  return new URL(value).pathname.slice(1).replace("/pull/", "#");
}
function isSavedLookupReference(value: unknown): value is string {
  if (
    !lookupOrigin.value ||
    typeof value !== "string" ||
    value.length > 512 ||
    gitHubWorkItemOrigin(value) !== lookupOrigin.value
  )
    return false;
  return /^\/[a-z\d-]+\/[a-z\d_.-]+\/pull\/[1-9]\d{0,15}$/i.test(new URL(value).pathname);
}
function savedLookupIdentityKey(key: string) {
  return `${key}.identity`;
}
function readSavedLookupReferences(key: string): SavedPullRequestReference[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    const identities = new Map<string, { nodeId?: unknown; restId?: unknown }>();
    try {
      const pairs: unknown = JSON.parse(localStorage.getItem(savedLookupIdentityKey(key)) || "[]");
      if (Array.isArray(pairs)) {
        for (const pair of pairs as unknown[]) {
          if (!Array.isArray(pair)) continue;
          const [url, identity] = pair as unknown[];
          if (!isSavedLookupReference(url) || !identity || typeof identity !== "object") continue;
          identities.set(url.toLowerCase(), identity);
        }
      }
    } catch {
      // Keep reading saved URLs if the optional identity data cannot be read.
    }
    const references = new Map<string, SavedPullRequestReference>();
    for (const value of stored as unknown[]) {
      const entry = typeof value === "string" ? { url: value } : value;
      if (
        !entry ||
        typeof entry !== "object" ||
        !("url" in entry) ||
        !isSavedLookupReference(entry.url) ||
        references.has(entry.url.toLowerCase())
      )
        continue;
      const { url } = entry;
      const identity = identities.get(url.toLowerCase());
      const nodeId = "nodeId" in entry ? entry.nodeId : identity?.nodeId;
      const restId = "restId" in entry ? entry.restId : identity?.restId;
      references.set(url.toLowerCase(), {
        url,
        ...(typeof nodeId === "string" && nodeId.length > 0 && nodeId.length <= 500 && { nodeId }),
        ...(typeof restId === "number" && Number.isSafeInteger(restId) && restId > 0 && { restId }),
      });
      if (references.size >= savedLookupLimit) break;
    }
    return [...references.values()];
  } catch {
    // A corrupt or inaccessible local list does not block pull request lookup.
  }
  return [];
}
watch(
  savedLookupKey,
  (key) => {
    savedLookupReferences.value = readSavedLookupReferences(key);
  },
  { immediate: true },
);
function syncSavedGitHubViews(event: StorageEvent) {
  if (
    event.key === savedLookupKey.value ||
    event.key === savedLookupIdentityKey(savedLookupKey.value) ||
    event.key === null
  ) {
    savedLookupReferences.value = readSavedLookupReferences(savedLookupKey.value);
  }
  if (event.key === savedProviderSearchKey.value || event.key === null) {
    savedProviderSearches.value = readSavedProviderSearches(savedProviderSearchKey.value);
  }
  if (event.key === savedInboxViewsKey.value || event.key === null) {
    savedInboxViews.value = readInboxViews(savedInboxViewsKey.value);
  }
}
onMounted(() => window.addEventListener("storage", syncSavedGitHubViews));
onUnmounted(() => window.removeEventListener("storage", syncSavedGitHubViews));
const canSaveLookup = computed(
  () =>
    Boolean(savedLookupKey.value) &&
    isSavedLookupReference(lookupResult.value?.webUrl) &&
    savedLookupReferences.value.length < savedLookupLimit,
);
const lookupAlreadySaved = computed(() =>
  savedLookupReferences.value.some(
    (reference) => reference.url.toLowerCase() === lookupResult.value?.webUrl.toLowerCase(),
  ),
);
function updateSavedLookupReference(reference: string, save: boolean) {
  const key = savedLookupKey.value;
  if (!key || !isSavedLookupReference(reference)) return;
  const stored = readSavedLookupReferences(key);
  const remaining = stored.filter((entry) => entry.url.toLowerCase() !== reference.toLowerCase());
  const result = lookupResult.value;
  if (save && result?.webUrl !== reference) return;
  const references =
    save && result
      ? [
          {
            url: reference,
            ...(result.pullRequestNodeId && { nodeId: result.pullRequestNodeId }),
            ...(result.pullRequestRestId !== undefined && { restId: result.pullRequestRestId }),
          },
          ...remaining,
        ]
      : remaining;
  if (references.length > savedLookupLimit) {
    savedLookupReferences.value = stored;
    return;
  }
  try {
    const identityKey = savedLookupIdentityKey(key);
    const identities = references
      .filter(({ nodeId, restId }) => nodeId || restId !== undefined)
      .map(({ url, nodeId, restId }) => [url, { nodeId, restId }]);
    if (identities.length) localStorage.setItem(identityKey, JSON.stringify(identities));
    else localStorage.removeItem(identityKey);
    if (references.length) localStorage.setItem(key, JSON.stringify(references.map((entry) => entry.url)));
    else localStorage.removeItem(key);
    savedLookupReferences.value = references;
  } catch (error) {
    notifications.showError("Could not update saved pull requests", error);
  }
}
type PullRequestLookupPin = Pick<SavedProviderSearch, "head" | "base"> & { nodeId?: string; restId?: number };

async function lookupFromLink(reference: string, pin?: PullRequestLookupPin) {
  const scope = lookupAccountScope.value;
  const profile = appStore.myActiveProfileId;
  lookupText.value = reference;
  await nextTick();
  if (scope === lookupAccountScope.value && profile === appStore.myActiveProfileId && lookupText.value === reference) {
    await findPullRequest(pin);
  }
}

function invalidatePrLookup(): void {
  lookupRead?.abort();
  lookupDiffRead?.abort();
  lookupGeneration++;
  lookupResult.value = null;
  lookupError.value = "";
  lookupUnfollowed.value = false;
  lookupBusy.value = false;
}

watch([lookupConnection, lookupText, lookupAccountScope, () => appStore.myActiveProfileId], invalidatePrLookup, {
  flush: "sync",
});

const closedPullRequests = ref<GitHubClosedPullRequests | null>(null);
const closedBusy = ref(false);
/** Which button the running load belongs to: only that one says it is working. */
const closedLoadingMore = ref(false);
const closedError = ref("");
let closedGeneration = 0;
watch(
  [lookupAccountScope, () => appStore.myActiveProfileId],
  () => {
    closedGeneration++;
    closedPullRequests.value = null;
    closedBusy.value = false;
    closedLoadingMore.value = false;
    closedError.value = "";
  },
  { flush: "sync" },
);
watch(activeTab, (tab) => {
  if (tab === "closed") ensureLookupAccount();
  // The pull request preview sits above the tabs; it belongs to where it was opened, not to every tab after it.
  if (lookupOpen.value) togglePrLookup();
});
async function findClosedPullRequests(page?: number) {
  const api = appStore.getApi();
  if (
    !api?.listGitHubClosedPullRequests ||
    !lookupAccount.value ||
    lookupAccount.value.enabled === false ||
    closedBusy.value
  )
    return;
  const previous = page ? closedPullRequests.value : null;
  if (page && previous?.nextPage !== page) return;
  const generation = ++closedGeneration;
  closedBusy.value = true;
  closedLoadingMore.value = Boolean(page);
  closedError.value = "";
  try {
    const result = await api.listGitHubClosedPullRequests({
      connectionId: lookupConnection.value,
      ...(page && { page }),
    });
    if (generation !== closedGeneration) return;
    if (!previous) {
      closedPullRequests.value = result;
      return;
    }
    const items = new Map(previous.items.map((item) => [item.webUrl.toLowerCase(), item]));
    for (const item of result.items) {
      const key = item.webUrl.toLowerCase();
      const existing = items.get(key);
      if (!existing || Date.parse(item.closedAt) > Date.parse(existing.closedAt)) items.set(key, item);
    }
    closedPullRequests.value = {
      ...result,
      items: [...items.values()].sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)),
      partial: previous.partial || result.partial || items.size < previous.items.length + result.items.length,
    };
  } catch (error) {
    if (generation === closedGeneration)
      closedError.value = userFacingMessage(error, "Could not load closed pull requests.");
  } finally {
    if (generation === closedGeneration) {
      closedBusy.value = false;
      closedLoadingMore.value = false;
    }
  }
}
async function previewClosedPullRequest(url: string) {
  lookupOpen.value = true;
  await lookupFromLink(url);
  lookupInput.value?.focus();
}

function ensureLookupAccount() {
  if (!connections.value.some((item) => item.id === lookupConnection.value && item.enabled !== false)) {
    lookupConnection.value = connections.value.find((item) => item.enabled !== false)?.id || "";
  }
}
function togglePrLookup() {
  lookupOpen.value = !lookupOpen.value;
  closeAllMenus();
  if (lookupOpen.value) {
    ensureLookupAccount();
    void nextTick(() => lookupInput.value?.focus());
  } else {
    lookupRead?.abort();
    lookupDiffRead?.abort();
    stackMergeRead?.abort();
    mergeRequestRead?.abort();
    lookupBusy.value = false;
    lookupDiffLoading.value = false;
    mergeRequestGeneration++;
    mergeRequestBusy.value = false;
    stackMergeCheckGeneration++;
    stackMergeCheckBusy.value = false;
    stackMergeHandoffUrl.value = "";
    stackMergeCheckMessage.value = "";
  }
}
async function copyLookupLink(): Promise<void> {
  const result = lookupResult.value;
  if (!result) return;
  lookupLinkCopied.value = false;
  const copied = await notifications.runWithToast("Could not copy the pull request link", () =>
    navigator.clipboard.writeText(result.webUrl),
  );
  if (copied && lookupResult.value === result) lookupLinkCopied.value = true;
}
async function checkStackMergeScope(): Promise<void> {
  const result = lookupResult.value;
  const api = appStore.getApi();
  if (
    !result ||
    result.stack?.status !== "member" ||
    !result.stack.mergeScope ||
    !api?.lookupGitHubPullRequest ||
    stackMergeCheckBusy.value ||
    mergeRequestBusy.value ||
    mergeRequestInspection.value?.pendingForCurrentHead
  )
    return;
  const { stack } = result;
  const previous = stack.mergeScope;
  const generation = ++stackMergeCheckGeneration;
  const controller = new AbortController();
  stackMergeRead = controller;
  stackMergeCheckBusy.value = true;
  stackMergeHandoffUrl.value = "";
  stackMergeCheckMessage.value = "";
  try {
    const fresh = await api.lookupGitHubPullRequest(
      {
        connectionId: lookupConnection.value,
        reference: result.webUrl,
        includeStack: true,
        ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
        ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
      },
      controller.signal,
    );
    if (generation !== stackMergeCheckGeneration || lookupResult.value !== result) return;
    if (
      fresh.prKey !== result.prKey ||
      fresh.webUrl !== result.webUrl ||
      (result.pullRequestNodeId && fresh.pullRequestNodeId !== result.pullRequestNodeId) ||
      (result.pullRequestRestId !== undefined && fresh.pullRequestRestId !== result.pullRequestRestId)
    ) {
      throw new Error("GitHub did not confirm the selected pull request.");
    }
    if (fresh.mergeQueue === "enqueued") {
      lookupResult.value = fresh;
      return;
    }
    const current = fresh.stack?.status === "member" ? fresh.stack.mergeScope : undefined;
    const sameScope =
      fresh.state === "open" &&
      !fresh.draft &&
      fresh.stack?.status === "member" &&
      fresh.stack.number === stack.number &&
      fresh.stack.trunk === stack.trunk &&
      current &&
      previous &&
      current.stackId === previous.stackId &&
      current.target === previous.target &&
      fresh.pullRequestNodeId === result.pullRequestNodeId &&
      fresh.sourceRepository === result.sourceRepository &&
      fresh.sourceBranch === result.sourceBranch &&
      fresh.targetBranch === result.targetBranch &&
      fresh.baseSha &&
      fresh.headSha &&
      fresh.baseSha === result.baseSha &&
      fresh.headSha === result.headSha &&
      current.layers.length === previous.layers.length &&
      current.layers.every((layer, index) => {
        const expected = previous.layers[index];
        return (
          layer.number === expected.number &&
          layer.nodeId === expected.nodeId &&
          layer.restId === expected.restId &&
          layer.headSha === expected.headSha &&
          layer.baseSha === expected.baseSha &&
          layer.sourceBranch === expected.sourceBranch &&
          layer.targetBranch === expected.targetBranch &&
          layer.sourceRepositoryId === expected.sourceRepositoryId &&
          layer.targetRepositoryId === expected.targetRepositoryId &&
          layer.draft === expected.draft
        );
      });
    if (sameScope) {
      stackMergeHandoffUrl.value = fresh.webUrl;
    } else {
      lookupResult.value = fresh;
      stackMergeCheckMessage.value = "Merge scope changed or could not be verified. Review the current pull request.";
    }
  } catch (error) {
    if (generation === stackMergeCheckGeneration && lookupResult.value === result) {
      stackMergeCheckMessage.value = readableGitHubFailure(
        userFacingMessage(error, "Could not recheck the merge scope."),
      );
    }
  } finally {
    if (stackMergeRead === controller) stackMergeRead = undefined;
    if (generation === stackMergeCheckGeneration && lookupResult.value === result) stackMergeCheckBusy.value = false;
  }
}

async function inspectLookupMergeRequest(): Promise<void> {
  const result = lookupResult.value;
  const api = appStore.getApi();
  if (!result || !validMergeRequestId.value || !api?.lookupGitHubPullRequest || mergeRequestBusy.value) return;
  const generation = ++mergeRequestGeneration;
  const controller = new AbortController();
  mergeRequestRead = controller;
  mergeRequestBusy.value = true;
  mergeRequestError.value = "";
  try {
    const inspected = await api.lookupGitHubPullRequest(
      {
        connectionId: lookupConnection.value,
        reference: result.webUrl,
        mergeRequestId: mergeRequestId.value,
        ...(result.pullRequestNodeId && { expectedDiffNodeId: result.pullRequestNodeId }),
        ...(result.pullRequestRestId !== undefined && { expectedDiffRestId: result.pullRequestRestId }),
      },
      controller.signal,
    );
    if (generation !== mergeRequestGeneration || lookupResult.value !== result) return;
    if (
      inspected.prKey !== result.prKey ||
      inspected.webUrl !== result.webUrl ||
      (result.pullRequestNodeId && inspected.pullRequestNodeId !== result.pullRequestNodeId) ||
      (result.pullRequestRestId !== undefined && inspected.pullRequestRestId !== result.pullRequestRestId) ||
      !inspected.mergeRequest
    ) {
      throw new Error("Merge request status is unavailable for the selected pull request.");
    }
    const { request } = inspected.mergeRequest;
    const pendingForCurrentHead =
      request.status === "pending" && inspected.headSha?.toLowerCase() === request.expectedHeadSha.toLowerCase();
    if (
      result.stack?.status === "member" &&
      (pendingForCurrentHead ||
        inspected.mergeRequest.pullRequestState !== "open" ||
        inspected.mergeRequest.queue === "enqueued" ||
        inspected.draft ||
        inspected.headSha !== result.headSha ||
        inspected.sourceRepository !== result.sourceRepository ||
        inspected.sourceBranch !== result.sourceBranch ||
        inspected.baseSha !== result.baseSha ||
        inspected.targetBranch !== result.targetBranch)
    ) {
      stackMergeRead?.abort();
      stackMergeCheckGeneration++;
      stackMergeCheckBusy.value = false;
      stackMergeHandoffUrl.value = "";
      stackMergeCheckMessage.value = pendingForCurrentHead
        ? "A merge request is pending for this revision."
        : "Pull request state changed. Recheck the merge scope.";
    }
    const currentHeadSha =
      request.status === "pending" && inspected.headSha?.toLowerCase() !== request.expectedHeadSha.toLowerCase()
        ? inspected.headSha
        : undefined;
    mergeRequestInspection.value = { ...inspected.mergeRequest, currentHeadSha, pendingForCurrentHead };
  } catch (error) {
    if (generation === mergeRequestGeneration) {
      mergeRequestError.value = readableGitHubFailure(
        userFacingMessage(error, "Could not check merge request status."),
      );
    }
  } finally {
    if (mergeRequestRead === controller) mergeRequestRead = undefined;
    if (generation === mergeRequestGeneration) mergeRequestBusy.value = false;
  }
}

async function retryStackRegistration(): Promise<void> {
  const result = lookupResult.value;
  const api = appStore.getApi();
  if (!result?.stackRegistrationPending || !api?.retryGitHubStackRegistration || stackRetryBusy.value) return;
  const connectionId = lookupConnection.value;
  stackRetryBusy.value = true;
  try {
    const retry = await api.retryGitHubStackRegistration({
      connectionId,
      reference: result.webUrl,
      ...(result.pullRequestNodeId && { expectedNodeId: result.pullRequestNodeId }),
      ...(result.pullRequestRestId !== undefined && { expectedRestId: result.pullRequestRestId }),
    });
    if (lookupResult.value !== result) return;
    if (retry.status === "registered") {
      result.stackRegistrationPending = false;
      result.stack = undefined;
      const message = `Registered in stack #${retry.stackNumber}.`;
      stackRetryMessage.value = message;
      const refreshed = await api
        .lookupGitHubPullRequest?.({
          connectionId,
          reference: result.webUrl,
          includeStack: true,
        })
        .catch(() => undefined);
      if (
        lookupResult.value === result &&
        refreshed?.prKey === result.prKey &&
        refreshed.webUrl === result.webUrl &&
        (!result.pullRequestNodeId || refreshed.pullRequestNodeId === result.pullRequestNodeId) &&
        (result.pullRequestRestId === undefined || refreshed.pullRequestRestId === result.pullRequestRestId) &&
        refreshed.stack?.status === "member" &&
        refreshed.stack.number === retry.stackNumber
      ) {
        lookupResult.value = { ...refreshed, stackRegistrationPending: false };
        stackRetryMessage.value = message;
      }
    } else {
      stackRetryMessage.value = "Stack registration is still pending.";
    }
  } catch (error) {
    if (lookupResult.value === result) notifications.showError("Could not register the GitHub stack", error);
  } finally {
    stackRetryBusy.value = false;
  }
}

async function toggleLookupFollow(): Promise<void> {
  const result = lookupResult.value;
  const api = appStore.getApi();
  if (!result || !api?.setGitHubPullRequestFollow || followLookupBusy.value) return;
  followLookupBusy.value = true;
  try {
    const updated = await api.setGitHubPullRequestFollow({
      connectionId: lookupConnection.value,
      reference: result.webUrl,
      follow: !result.followed,
      ...(result.pullRequestNodeId && { expectedNodeId: result.pullRequestNodeId }),
      ...(result.pullRequestRestId !== undefined && { expectedRestId: result.pullRequestRestId }),
    });
    if (lookupResult.value === result) result.followed = updated.followed;
  } catch (error) {
    if (lookupResult.value === result) notifications.showError("Could not update pull request following", error);
  } finally {
    followLookupBusy.value = false;
  }
}

async function unfollowFailedLookup(): Promise<void> {
  const api = appStore.getApi();
  if (!lookupError.value || !api?.setGitHubPullRequestFollow || followLookupBusy.value) return;
  const generation = lookupGeneration;
  const reference =
    lookupRepository.value && /^#?\d+$/.test(lookupText.value)
      ? `${lookupRepository.value}#${lookupText.value.replace(/^#/, "")}`
      : lookupText.value;
  followLookupBusy.value = true;
  try {
    await api.setGitHubPullRequestFollow({ connectionId: lookupConnection.value, reference, follow: false });
    if (generation === lookupGeneration) lookupUnfollowed.value = true;
  } catch (error) {
    if (generation === lookupGeneration) notifications.showError("Could not stop following the pull request", error);
  } finally {
    followLookupBusy.value = false;
  }
}

async function findPullRequest(pin?: PullRequestLookupPin) {
  lookupRead?.abort();
  const controller = new AbortController();
  lookupRead = controller;
  const request = ++lookupGeneration;
  lookupBusy.value = true;
  lookupError.value = "";
  lookupUnfollowed.value = false;
  lookupResult.value = null;
  try {
    const api = appStore.getApi();
    if (!api?.lookupGitHubPullRequest) throw new Error("Pull request lookup is unavailable in this client.");
    const result = await api.lookupGitHubPullRequest(
      {
        connectionId: lookupConnection.value,
        reference: lookupText.value,
        includeStack: true,
        ...(pin?.nodeId && { expectedDiffNodeId: pin.nodeId }),
        ...(pin?.restId !== undefined && { expectedDiffRestId: pin.restId }),
        ...(lookupRepository.value && { repository: lookupRepository.value }),
      },
      controller.signal,
    );
    if (controller.signal.aborted || request !== lookupGeneration) return;
    if (
      (pin?.nodeId && pin.nodeId !== result.pullRequestNodeId) ||
      (pin?.restId !== undefined && pin.restId !== result.pullRequestRestId)
    ) {
      rlog("warn", "[github-pr] lookup result did not match the pinned pull request", { reason: "identity" });
      throw new Error("The pull request identity changed. Reload the stack before continuing.");
    }
    if ((pin?.head && pin.head !== result.sourceBranch) || (pin?.base && pin.base !== result.targetBranch)) {
      rlog("warn", "[github-pr] lookup result did not match the pinned pull request", { reason: "branches" });
      throw new Error("The pull request no longer matches the selected branches.");
    }
    lookupResult.value = result;
  } catch (error) {
    if (!controller.signal.aborted && request === lookupGeneration) {
      // One surface: the lookup panel shows the error inline (a toast would repeat it). A failing request is
      // already logged by its IPC handler; the checks below are local, so they log themselves.
      lookupError.value = readableGitHubFailure(userFacingMessage(error, "GitHub could not find this pull request."));
    }
  } finally {
    if (lookupRead === controller) lookupRead = undefined;
    if (request === lookupGeneration) lookupBusy.value = false;
  }
}
const myConnectionIds = computed(() => new Set(connections.value.map((c) => c.id)));
const inbox = computed(() => {
  const raw = providerData.value.inbox || {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mine = (prs: any) =>
    Array.isArray(prs)
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (prs as any[]).filter((pr) => myConnectionIds.value.has(pr.connectionId))
      : [];
  return {
    ...raw,
    needsAttention: mine(raw.needsAttention),
    needsMyReview: mine(raw.needsMyReview),
    myPullRequests: mine(raw.myPullRequests),
    recentlyUpdated: mine(raw.recentlyUpdated),
  };
});
/** One muted line per connection: host/org · account · scope · poll interval. */
function connectionMeta(conn: (typeof connections.value)[number]): string {
  const poll = `poll ${conn.pollSeconds || 120}s`;
  if (isGitHub.value) {
    const scope = [
      conn.ownerFilters?.length ? conn.ownerFilters.join(", ") : "all owners",
      ...(conn.repositoryFilters?.length ? [conn.repositoryFilters.join(", ")] : []),
    ].join(" · ");
    return [conn.hostUrl, conn.currentUserLogin || "unknown user", scope, poll].filter(Boolean).join(" · ");
  }
  if (isGitea.value) {
    return [
      conn.hostUrl,
      conn.currentUserLogin,
      conn.version && `Gitea ${conn.version}`,
      conn.repositoryFilters?.join(", ") || "all repositories",
      poll,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (providerId.value === "gitlab") {
    return [
      conn.hostUrl,
      conn.currentUserLogin || "unknown user",
      conn.projectFilters?.join(", ") || "all projects",
      poll,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  return [conn.orgUrl, conn.login, conn.projectFilters?.join(", ") || "all projects", poll].filter(Boolean).join(" · ");
}

function syncAge(iso: string | number | undefined): string {
  const age = formatRelativeAge(typeof iso === "number" ? new Date(iso).toISOString() : iso);
  return age === "now" ? "just now" : /^\d+[mhdw]$/.test(age) ? `${age} ago` : `on ${age}`;
}

/** The single sync line of a connection card. A failed last attempt is told apart from the last good sync. */
function connectionSync(conn: (typeof connections.value)[number]): { text: string; title: string; failed: boolean } {
  const attempt = conn.lastSyncAt;
  const success = conn.lastSuccessAt ?? (conn.status === "ok" ? attempt : undefined);
  const abs = (v: string | number | undefined) => (v ? new Date(v).toLocaleString() : "");
  if (conn.status === "error" || conn.lastError) {
    const last = success ? `last success ${syncAge(success)}` : "never synced successfully";
    return {
      text: `Last attempt failed${attempt ? ` ${syncAge(attempt)}` : ""} · ${last}`,
      title: [attempt && `Last attempt: ${abs(attempt)}`, success && `Last success: ${abs(success)}`]
        .filter(Boolean)
        .join("\n"),
      failed: true,
    };
  }
  const when = success ?? attempt;
  if (!when) return { text: "Not synced yet", title: "", failed: false };
  return { text: `Synced ${syncAge(when)}`, title: abs(when), failed: false };
}

const reviewRoot = computed(
  () =>
    (providerId.value
      ? appStore.payload?.appState?.settings?.integrations?.[REVIEW_PROVIDERS[providerId.value].settingsKey]
      : undefined
    )?.reviewRoot || "",
);

// Deep-link: when the user clicks a "connection error" notification, the
// store carries a focus request targeting one of this pane's connections.
// See useInboxConnectionFocus for the shared switch-tab/highlight/scroll logic.
const { connectionListRef, highlightedConnectionId } = useInboxConnectionFocus(myConnectionIds, activeTab);

// Pipelines with a failed/canceled latest run (Azure only) — surfaced as the
// Pipelines tab badge so failures stand out without opening the tab. Reflects
// whatever the pipelines store has loaded (see the eager background load below).
const failingPipelineCount = computed(() => {
  if (!ui.value?.hasInboxPipelinesTab) return 0;
  let n = 0;
  for (const c of connections.value) {
    const entry = pipelinesStore.byConnection[c.id];
    if (!entry) continue;
    for (const p of entry.pipelines) {
      const result = (p.lastRun?.result || "").toLowerCase();
      if (result === "failed" || result === "canceled") n++;
    }
  }
  return n;
});

// Eagerly load pipelines (Azure only) for this profile's connections so the
// failing badge populates without opening the tab. Cached in the store —
// re-runs only when the connection set changes, not on every render.
watch(
  () => connections.value.map((c) => c.id).join(","),
  () => {
    if (!ui.value?.hasInboxPipelinesTab) return;
    for (const c of connections.value) void pipelinesStore.load(c.id);
  },
  { immediate: true },
);

const inboxTabs = computed(() => {
  const tabs = [
    {
      id: "all",
      label: "All",
      count: inbox.value.recentlyUpdated?.length || 0,
      alert: false,
      emptyMessage: `No active ${ui.value?.prNoun ?? "pull request"}s.`,
    },
    {
      id: "attention",
      label: "Needs attention",
      count: inbox.value.needsAttention?.length || 0,
      alert: false,
      emptyMessage: `No ${ui.value?.prNoun ?? "pull request"}s need your attention right now.`,
    },
    {
      id: "needs-review",
      label: "Needs review",
      count: inbox.value.needsMyReview?.length || 0,
      alert: false,
      emptyMessage: `No ${ui.value?.prNoun ?? "pull request"}s waiting for your review.`,
    },
    {
      id: "my-prs",
      label: `My ${ui.value?.prNounShort ?? "PR"}s`,
      count: inbox.value.myPullRequests?.length || 0,
      alert: false,
      emptyMessage: `You have no active ${ui.value?.prNoun ?? "pull request"}s.`,
    },
  ];
  if (ui.value?.hasWaitingOnMe) {
    tabs.push({ id: "waiting", label: "Waiting on me", count: null, alert: false, emptyMessage: "" });
  }
  if (isGitHub.value) {
    if (appStore.getApi()?.listGitHubClosedPullRequests) {
      tabs.push({ id: "closed", label: "Recently closed", count: null, alert: false, emptyMessage: "" });
    }
    if (appStore.getApi()?.getGitHubActionsCatalog) {
      tabs.push({ id: "actions", label: "Actions", count: null, alert: false, emptyMessage: "" });
    }
    tabs.push({ id: "issues", label: "Issues", count: null, alert: false, emptyMessage: "" });
    tabs.push({ id: "projects", label: "Projects", count: null, alert: false, emptyMessage: "" });
  } else if (
    providerId.value === "gitlab" &&
    appStore.getApi()?.listGitLabIssueProjects &&
    appStore.getApi()?.searchGitLabIssues
  ) {
    tabs.push({ id: "issues", label: "Issues", count: null, alert: false, emptyMessage: "" });
  } else if (isGitea.value) {
    for (const [id, label] of [
      ["find", "Find PR"],
      ["closed", "Recently closed"],
      ["actions", "Actions"],
      ["issues", "Issues"],
      ["projects", "Projects"],
    ]) {
      tabs.push({ id, label, count: null, alert: false, emptyMessage: "" });
    }
  } else if (ui.value?.hasInboxPipelinesTab) {
    tabs.push({
      id: "pipelines",
      label: "Pipelines",
      count: failingPipelineCount.value || null,
      alert: false,
    } as (typeof tabs)[number]);
  }
  if (
    ui.value?.hasProjectPipelinesTab &&
    appStore.getApi()?.listGitLabProjectPipelines &&
    appStore.getApi()?.listGitLabProjectPipelineProjects
  ) {
    tabs.push({ id: "project-pipelines", label: "CI/CD", count: null, alert: false } as (typeof tabs)[number]);
  }
  tabs.push(
    {
      id: "connections",
      label: "Connections",
      count: connections.value.length,
      alert: connections.value.some((c) => c.status === "error"),
    } as (typeof tabs)[number],
    { id: "activity", label: "Activity Log", count: null, alert: false } as (typeof tabs)[number],
  );
  return tabs;
});

// Several repositories / authors can be picked at once; an empty list means all.
const repoFilter = ref<string[]>([]);
const lookupRepository = computed(() => (repoFilter.value.length === 1 ? repoFilter.value[0] : ""));
watch(lookupRepository, invalidatePrLookup, { flush: "sync" });
const providerSearchQuery = ref("");
const providerSearchState = ref<GitHubPullRequestSearchState>("all");
const providerSearchDraft = ref<boolean>();
const providerSearchDraftOptions = [
  { value: "all", label: "Any draft status" },
  { value: "true", label: "Draft" },
  { value: "false", label: "Ready for review" },
];
const providerSearchAuthor = ref("");
const providerSearchLabel = ref("");
const providerSearchHead = ref("");
const providerSearchBase = ref("");
const providerSearchStateLabels: Record<GitHubPullRequestSearchState, string> = {
  all: "Any state",
  open: "Open",
  closed: "Closed",
  merged: "Merged",
};
const providerSearchStateOptions = gitHubPullRequestSearchStates.map((value) => ({
  value,
  label: providerSearchStateLabels[value],
}));
type SavedProviderSearch = {
  query: string;
  state: GitHubPullRequestSearchState;
  draft?: boolean;
  author?: string;
  label?: string;
  head?: string;
  base?: string;
};
const currentProviderSearch = computed<SavedProviderSearch>(() => ({
  query: providerSearchQuery.value,
  state: providerSearchState.value,
  ...(providerSearchDraft.value !== undefined && { draft: providerSearchDraft.value }),
  ...(providerSearchAuthor.value && { author: providerSearchAuthor.value.toLowerCase() }),
  ...(providerSearchLabel.value && { label: providerSearchLabel.value }),
  ...(providerSearchHead.value && { head: providerSearchHead.value }),
  ...(providerSearchBase.value && { base: providerSearchBase.value }),
}));
function providerSearchKeyOf(search: SavedProviderSearch): string {
  return JSON.stringify([
    search.query,
    search.state,
    search.author,
    search.head,
    search.base,
    search.label?.toLowerCase(),
    search.draft,
  ]);
}

function savedProviderSearchLabel(search: SavedProviderSearch): string {
  return [
    search.query,
    ...(search.state !== "all" ? [providerSearchStateLabels[search.state]] : []),
    ...(search.draft === undefined ? [] : [search.draft ? "Draft" : "Ready for review"]),
    ...(search.author ? [`@${search.author}`] : []),
    ...(search.label ? [search.label] : []),
    ...(search.head ? [`From ${search.head}`] : []),
    ...(search.base ? [`Into ${search.base}`] : []),
  ]
    .filter(Boolean)
    .join(" · ");
}
const savedProviderSearchKey = computed(() =>
  savedLookupKey.value
    ? `strideterm.github-title-searches.${encodeURIComponent(JSON.stringify([savedLookupKey.value, lookupRepository.value.toLowerCase()]))}`
    : "",
);
const savedProviderSearches = ref<SavedProviderSearch[]>([]);
function isValidProviderSearch(value: unknown): value is SavedProviderSearch {
  if (!value || typeof value !== "object") return false;
  const { query, state, author, head, base, label, draft } = value as Partial<SavedProviderSearch>;
  const validBranch = (branch: unknown) =>
    branch === undefined || (typeof branch === "string" && gitHubPullRequestSearchBranchPattern.test(branch));
  return (
    typeof query === "string" &&
    query.length <= 120 &&
    query === query.trim() &&
    ((query.length >= 2 && gitHubPullRequestTitleQueryPattern.test(query)) ||
      (query === "" && Boolean(head || base || author || label || draft !== undefined))) &&
    state !== undefined &&
    gitHubPullRequestSearchStates.includes(state) &&
    (draft === undefined || typeof draft === "boolean") &&
    (author === undefined || (typeof author === "string" && gitHubPullRequestSearchAuthorPattern.test(author))) &&
    (label === undefined ||
      (typeof label === "string" && label === label.trim() && gitHubPullRequestSearchLabelPattern.test(label))) &&
    validBranch(head) &&
    validBranch(base)
  );
}
const validProviderSearch = computed(() => isValidProviderSearch(currentProviderSearch.value));
function readSavedProviderSearches(key: string): SavedProviderSearch[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    const searches = new Map<string, SavedProviderSearch>();
    for (const entry of stored.slice(0, savedLookupLimit)) {
      const search = typeof entry === "string" ? { query: entry, state: "all" as const } : entry;
      if (!isValidProviderSearch(search)) continue;
      const normalized: SavedProviderSearch = {
        query: search.query,
        state: search.state,
        ...(search.draft !== undefined && { draft: search.draft }),
        ...(search.author && { author: search.author.toLowerCase() }),
        ...(search.label && { label: search.label }),
        ...(search.head && { head: search.head }),
        ...(search.base && { base: search.base }),
      };
      searches.set(providerSearchKeyOf(normalized), normalized);
    }
    return [...searches.values()];
  } catch {
    // An unavailable saved list leaves manual search usable.
  }
  return [];
}
watch(
  savedProviderSearchKey,
  (key) => {
    providerSearchQuery.value = "";
    providerSearchState.value = "all";
    providerSearchDraft.value = undefined;
    providerSearchAuthor.value = "";
    providerSearchLabel.value = "";
    providerSearchHead.value = "";
    providerSearchBase.value = "";
    savedProviderSearches.value = readSavedProviderSearches(key);
  },
  { immediate: true },
);

const canSaveProviderSearch = computed(
  () =>
    Boolean(savedProviderSearchKey.value) &&
    validProviderSearch.value &&
    savedProviderSearches.value.length < savedLookupLimit &&
    !savedProviderSearches.value.some(
      (search) => providerSearchKeyOf(search) === providerSearchKeyOf(currentProviderSearch.value),
    ),
);

function updateSavedProviderSearch(search: SavedProviderSearch, save: boolean) {
  const key = savedProviderSearchKey.value;
  if (!key || !isValidProviderSearch(search)) return;
  const stored = readSavedProviderSearches(key);
  const remaining = stored.filter((entry) => providerSearchKeyOf(entry) !== providerSearchKeyOf(search));
  const next = save ? [search, ...remaining] : remaining;
  if (next.length > savedLookupLimit) return;
  try {
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
    savedProviderSearches.value = next;
  } catch (error) {
    notifications.showError("Could not update saved GitHub searches", error);
  }
}

async function runSavedProviderSearch(search: SavedProviderSearch) {
  const key = savedProviderSearchKey.value;
  providerSearchQuery.value = search.query;
  providerSearchState.value = search.state;
  providerSearchDraft.value = search.draft;
  providerSearchAuthor.value = search.author || "";
  providerSearchLabel.value = search.label || "";
  providerSearchHead.value = search.head || "";
  providerSearchBase.value = search.base || "";
  await nextTick();
  if (
    key === savedProviderSearchKey.value &&
    providerSearchKeyOf(currentProviderSearch.value) === providerSearchKeyOf(search)
  ) {
    await searchGitHubByTitle();
  }
}

const providerSearchResult = ref<GitHubPullRequestSearchResult | null>(null);
const providerSearchBusy = ref(false);
/** Which button the running search belongs to: only that one says it is working. */
const providerSearchLoadingMore = ref(false);
const providerSearchError = ref("");
let providerSearchGeneration = 0;
watch(
  [
    lookupAccountScope,
    lookupRepository,
    providerSearchQuery,
    providerSearchState,
    providerSearchDraft,
    providerSearchAuthor,
    providerSearchLabel,
    providerSearchHead,
    providerSearchBase,
    () => appStore.myActiveProfileId,
  ],
  () => {
    providerSearchGeneration++;
    providerSearchResult.value = null;
    providerSearchError.value = "";
    providerSearchBusy.value = false;
    providerSearchLoadingMore.value = false;
  },
  { flush: "sync" },
);

async function searchGitHubByTitle(page?: number) {
  const api = appStore.getApi();
  const query = providerSearchQuery.value;
  if (
    !api?.searchGitHubPullRequests ||
    !lookupAccount.value ||
    lookupAccount.value.enabled === false ||
    !validProviderSearch.value ||
    providerSearchBusy.value
  )
    return;
  const previous = page ? providerSearchResult.value : null;
  if (page && previous?.nextPage !== page) return;
  const generation = ++providerSearchGeneration;
  providerSearchBusy.value = true;
  providerSearchLoadingMore.value = Boolean(page);
  if (!previous) providerSearchResult.value = null;
  providerSearchError.value = "";
  try {
    const result = await api.searchGitHubPullRequests({
      connectionId: lookupConnection.value,
      ...(page && { page }),
      query,
      ...(providerSearchState.value !== "all" && { state: providerSearchState.value }),
      ...(providerSearchDraft.value !== undefined && { draft: providerSearchDraft.value }),
      ...(currentProviderSearch.value.author && { author: currentProviderSearch.value.author }),
      ...(providerSearchLabel.value && { label: providerSearchLabel.value }),
      ...(providerSearchHead.value && { head: providerSearchHead.value }),
      ...(providerSearchBase.value && { base: providerSearchBase.value }),
      ...(lookupRepository.value && { repository: lookupRepository.value }),
    });
    if (generation !== providerSearchGeneration) return;
    if (!previous) {
      providerSearchResult.value = result;
      return;
    }
    const items = new Map(previous.items.map((item) => [item.webUrl.toLowerCase(), item]));
    for (const item of result.items) {
      const key = item.webUrl.toLowerCase();
      if (!items.has(key)) items.set(key, item);
    }
    providerSearchResult.value = {
      ...result,
      items: [...items.values()],
      partial: previous.partial || result.partial || items.size < previous.items.length + result.items.length,
    };
  } catch (error) {
    if (generation === providerSearchGeneration) {
      providerSearchError.value = readableGitHubFailure(userFacingMessage(error, "GitHub pull request search failed."));
    }
  } finally {
    if (generation === providerSearchGeneration) {
      providerSearchBusy.value = false;
      providerSearchLoadingMore.value = false;
    }
  }
}

const authorFilter = ref<string[]>([]);
type SortMode = "activity" | "attention" | "created";
const SORT_MODES: SortMode[] = ["activity", "attention", "created"];
const SORT_OPTIONS: { value: SortMode; label: string }[] = [
  { value: "activity", label: "Last activity" },
  { value: "attention", label: "Needs attention first" },
  { value: "created", label: "Created" },
];
const sortMode = ref<SortMode>("activity");
const hideDrafts = ref(false);
const inboxQuery = ref("");
const inboxQueryTerms = computed(() => inboxQuery.value.toLowerCase().trim().split(/\s+/).filter(Boolean));
// Names of picked authors, so a restored pick still reads as a name while that author has no PR in the inbox.
const savedAuthorNames = ref(new Map<string, string>());
const savedInboxTabs = ["all", "attention", "needs-review", "my-prs"] as const;
const savedInboxViewLimit = 20;
type SavedInboxTab = (typeof savedInboxTabs)[number];
interface SavedInboxView {
  name: string;
  tab: SavedInboxTab;
  repos: string[];
  sort: SortMode;
  hideDrafts: boolean;
  query: string;
}
// Keep the GitHub key stable for existing saved views; each provider gets its own namespace.
const savedInboxViewsKey = computed(() => {
  if (!providerId.value || !ui.value?.hasSavedInboxViews) return "";
  return `strideterm.${providerId.value}-inbox-views.${encodeURIComponent(JSON.stringify([appStore.myActiveProfileId || "default", props.workspaceId]))}`;
});
const savedInboxViews = ref<SavedInboxView[]>([]);
const inboxViewName = ref("");
const existingInboxView = computed(() =>
  savedInboxViews.value.some((view) => view.name.toLowerCase() === inboxViewName.value.toLowerCase()),
);
const canSaveInboxView = computed(
  () => Boolean(inboxViewName.value) && (existingInboxView.value || savedInboxViews.value.length < savedInboxViewLimit),
);

function readInboxViews(key: string): SavedInboxView[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    const views = new Map<string, SavedInboxView>();
    for (const value of stored.slice(0, savedInboxViewLimit)) {
      if (!value || typeof value !== "object") continue;
      const { name, tab, repos, sort, hideDrafts: drafts, query } = value as Partial<SavedInboxView>;
      if (typeof name !== "string" || !name.trim() || name.length > 60 || !tab || !savedInboxTabs.includes(tab))
        continue;
      views.set(name.toLowerCase(), {
        name,
        tab,
        repos: stringList(repos),
        sort: sort && SORT_MODES.includes(sort) ? sort : "activity",
        hideDrafts: drafts === true,
        query: typeof query === "string" ? query.slice(0, 120) : "",
      });
    }
    return [...views.values()];
  } catch {
    return [];
  }
}
watch(
  savedInboxViewsKey,
  (key) => {
    inboxViewName.value = "";
    inboxQuery.value = "";
    savedInboxViews.value = readInboxViews(key);
  },
  { immediate: true },
);

function writeInboxViews(views: SavedInboxView[]) {
  const key = savedInboxViewsKey.value;
  if (!key || views.length > savedInboxViewLimit) return;
  try {
    if (views.length) localStorage.setItem(key, JSON.stringify(views));
    else localStorage.removeItem(key);
    savedInboxViews.value = views;
  } catch (error) {
    notifications.showError("Could not update saved inbox views", error);
  }
}
function saveInboxView() {
  const tab = savedInboxTabs.find((entry) => entry === activeTab.value);
  const name = inboxViewName.value;
  if (!tab || !name || name.length > 60) return;
  const views = readInboxViews(savedInboxViewsKey.value);
  const view = {
    name,
    tab,
    repos: [...repoFilter.value],
    sort: sortMode.value,
    hideDrafts: hideDrafts.value,
    query: inboxQuery.value.trim(),
  };
  writeInboxViews([view, ...views.filter((entry) => entry.name.toLowerCase() !== name.toLowerCase())]);
}
function removeInboxView(name: string) {
  writeInboxViews(readInboxViews(savedInboxViewsKey.value).filter((entry) => entry.name !== name));
}
// The saved views open as a menu from the filter bar; picking one or clicking elsewhere closes it.
const inboxViewsOpen = ref(false);
const inboxViewsMenu = ref<HTMLElement | null>(null);
useDismissable(inboxViewsOpen, inboxViewsMenu, { onDismiss: () => (inboxViewsOpen.value = false) });
// A function ref: the filter bar sits inside the v-for over the tabs, where a plain ref would collect an array.
function setInboxViewsMenu(el: unknown) {
  inboxViewsMenu.value = el instanceof HTMLElement ? el : null;
}
function applyInboxView(view: SavedInboxView) {
  inboxViewsOpen.value = false;
  activeTab.value = view.tab;
  repoFilter.value = [...view.repos];
  sortMode.value = view.sort;
  hideDrafts.value = view.hideDrafts;
  inboxQuery.value = view.query;
  inboxViewName.value = view.name;
}

function toggled(list: string[], key: string): string[] {
  return list.includes(key) ? list.filter((entry) => entry !== key) : [...list, key];
}

// The filters are this client's view preference — the desktop and a phone each keep their own — remembered
// per inbox workspace, so the next start opens the inbox the way it was left.
const FILTERS_STORAGE_PREFIX = "strideterm-inbox-filters-v1:";

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry !== "")
    : [];
}

function loadFilters(workspaceId: string) {
  let saved: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(FILTERS_STORAGE_PREFIX + workspaceId) || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>;
  } catch {
    // No storage, or an unreadable entry: start unfiltered.
  }
  repoFilter.value = stringList(saved.repos);
  authorFilter.value = stringList(saved.authors);
  const names = saved.authorNames;
  savedAuthorNames.value = new Map(
    names && typeof names === "object"
      ? Object.entries(names).filter((entry): entry is [string, string] => typeof entry[1] === "string")
      : [],
  );
  sortMode.value = SORT_MODES.includes(saved.sort as SortMode) ? (saved.sort as SortMode) : "activity";
  hideDrafts.value = saved.hideDrafts === true;
}

watch(() => props.workspaceId, loadFilters, { immediate: true });

watch([repoFilter, authorFilter, sortMode, hideDrafts], () => {
  const authorNames = new Map(authorFilter.value.map((key) => [key, authorNameOf(key)]));
  savedAuthorNames.value = authorNames;
  try {
    localStorage.setItem(
      FILTERS_STORAGE_PREFIX + props.workspaceId,
      JSON.stringify({
        repos: repoFilter.value,
        authors: authorFilter.value,
        authorNames: Object.fromEntries(authorNames),
        sort: sortMode.value,
        hideDrafts: hideDrafts.value,
      }),
    );
  } catch {
    // Without storage the filters still apply for this session.
  }
});

const inboxRoot = ref<HTMLElement | null>(null);
const focusedPr = ref<{ prKey: string; connectionId: string } | null>(null);
let focusedPrTimer: ReturnType<typeof setTimeout> | null = null;
let focusExpiryTimer: ReturnType<typeof setTimeout> | null = null;

watch(
  () => ({
    request: appStore.inboxPullRequestFocus,
    provider: provider.value,
    profileId: appStore.myActiveProfileId,
    connectionIds: myConnectionIds.value,
    items: inbox.value.recentlyUpdated,
  }),
  async ({ request, profileId: currentProfileId, connectionIds, items }) => {
    if (!request) return;
    if (request.workspaceId !== props.workspaceId) return;
    if (Date.now() - request.ts > 15_000) {
      appStore.inboxPullRequestFocus = null;
      return;
    }
    if (!focusExpiryTimer) {
      focusExpiryTimer = setTimeout(
        () => {
          if (appStore.inboxPullRequestFocus?.ts === request.ts) appStore.inboxPullRequestFocus = null;
          focusExpiryTimer = null;
        },
        Math.max(0, 15_000 - (Date.now() - request.ts)),
      );
    }
    const expectedProvider = providerId.value;
    const profileId = currentProfileId || "default";
    if (
      request.provider !== expectedProvider ||
      request.profileId !== profileId ||
      !connectionIds.has(request.connectionId)
    )
      return;

    activeTab.value = "all";
    const target = (items || []).find(
      (item: { prKey?: string; connectionId?: string }) =>
        item.prKey === request.prKey && item.connectionId === request.connectionId,
    );
    if (!target) return;
    // The saved filters stay unless they would hide the very PR the user asked to see.
    if (!matchesActiveFilters(target)) {
      repoFilter.value = [];
      authorFilter.value = [];
      hideDrafts.value = false;
      inboxQuery.value = "";
    }

    if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
    focusExpiryTimer = null;
    appStore.inboxPullRequestFocus = null;
    if (focusedPrTimer) clearTimeout(focusedPrTimer);
    focusedPr.value = null;
    await nextTick();
    focusedPr.value = { prKey: request.prKey, connectionId: request.connectionId };
    await nextTick();
    const row = [...(inboxRoot.value?.querySelectorAll<HTMLElement>("[data-pr-key][data-connection-id]") || [])].find(
      (element) => element.dataset.prKey === request.prKey && element.dataset.connectionId === request.connectionId,
    );
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    focusedPrTimer = setTimeout(() => {
      if (focusedPr.value?.prKey === request.prKey && focusedPr.value.connectionId === request.connectionId) {
        focusedPr.value = null;
      }
    }, 4_000);
  },
  { immediate: true },
);

onUnmounted(() => {
  stackMergeRead?.abort();
  mergeRequestRead?.abort();
  stackMergeCheckGeneration++;
  mergeRequestGeneration++;
  lookupRead?.abort();
  lookupDiffRead?.abort();
  if (focusedPrTimer) clearTimeout(focusedPrTimer);
  if (focusExpiryTimer) clearTimeout(focusExpiryTimer);
});

const activeTabInfo = computed(() => inboxTabs.value.find((t) => t.id === activeTab.value) || inboxTabs.value[0]);

function tabItems(tabId: string) {
  if (tabId === "all") return inbox.value.recentlyUpdated || [];
  if (tabId === "attention") return inbox.value.needsAttention || [];
  if (tabId === "needs-review") return inbox.value.needsMyReview || [];
  if (tabId === "my-prs") return inbox.value.myPullRequests || [];
  return [];
}

// Azure groups by project/repository; GitHub identifies a repo by its full "owner/repo" name and GitLab by its full
// project path (`group/sub/project`) — the providers' summaries don't share a repository shape, so the key has to
// branch on provider.
function repoKey(item: { project?: { name?: string }; repository?: { name?: string; fullName?: string } }) {
  if (ui.value?.repoOwnerSplit !== "none") return item.repository?.fullName || "";
  return `${item.project?.name || ""}/${item.repository?.name || ""}`;
}

const icons = PR_ICONS;

const collapsedGroups = reactive(new Set<string>());
const olderOpenGroups = reactive(new Set<string>());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type InboxItem = Record<string, any>;

function isDraftItem(item: InboxItem) {
  return Boolean(item.pullRequest?.isDraft || item.pullRequest?.draft);
}

function timeOf(value: unknown) {
  const ms = Date.parse(value as string);
  return Number.isNaN(ms) ? 0 : ms;
}

function activityOf(item: InboxItem) {
  return item.lastActivityAt || item.lastRemoteActivityAt;
}

function createdOf(item: InboxItem) {
  return item.pullRequest?.creationDate || item.pullRequest?.createdAt;
}

// Items the repo / author facets are computed from: the whole inbox minus
// whatever Hide drafts removes, so a chip's count matches what it filters to.
function facetItems(): InboxItem[] {
  const all: InboxItem[] = inbox.value.recentlyUpdated || [];
  return hideDrafts.value ? all.filter((item) => !isDraftItem(item)) : all;
}

// Repo names offered as filter chips. Azure facets them against the author
// filter (only repos with PRs by the selected authors show up, and vice versa
// for authorOptions below) — GitHub has no author filter, so it's unfaceted.
// A picked repo is always offered, even with no PR right now: an active filter
// must stay visible, never hide the list silently.
const repoNames = computed(() => {
  const all = facetItems();
  const items =
    ui.value?.hasAuthorFilter && authorFilter.value.length
      ? all.filter((item) => authorFilter.value.includes(authorKey(item)))
      : all;
  return [...new Set([...items.map(repoKey), ...repoFilter.value])].sort();
});

// When every Azure repo lives in one project the project becomes the row
// prefix and the chips only carry the repo name.
const repoPrefix = computed(() => {
  if (!ui.value?.hasProjectLevel) return "";
  const projects = new Set(repoNames.value.map((key) => key.split("/")[0]));
  return projects.size === 1 && repoNames.value.length ? `${[...projects][0]} /` : "";
});

const repoChips = computed(() =>
  repoNames.value.map((key) => ({
    key,
    label: repoPrefix.value ? key.slice(key.indexOf("/") + 1) : key,
  })),
);

function authorKey(item: { author?: { id?: string; uniqueName?: string; login?: string; displayName?: string } }) {
  const author = item.author || {};
  return author.id || author.uniqueName || author.login || author.displayName || "unknown-author";
}

// Author filter (Azure DevOps and GitLab — GitHub's inbox has no author-filter axis).
// The current user comes first as "You", then by PR count, then by name.
const authorOptions = computed(() => {
  if (!ui.value?.hasAuthorFilter) return [];
  const authors = new Map<
    string,
    { key: string; name: string; label: string; uniqueName: string; login: string; count: number; isMe: boolean }
  >();
  for (const item of facetItems()) {
    if (repoFilter.value.length && !repoFilter.value.includes(repoKey(item))) continue;
    const key = authorKey(item);
    let entry = authors.get(key);
    if (!entry) {
      const name = item.author?.displayName || item.author?.uniqueName || "Unknown author";
      entry = {
        key,
        name,
        label: name,
        uniqueName: item.author?.uniqueName || "",
        login: item.author?.login || "",
        count: 0,
        isMe: false,
      };
      authors.set(key, entry);
    }
    entry.count++;
    if (item.role === "author") {
      entry.isMe = true;
      entry.label = "You";
    }
  }
  // Like a picked repo, a picked author stays on offer with no matching PR.
  for (const key of authorFilter.value) {
    if (authors.has(key)) continue;
    const name = authorNameOf(key);
    authors.set(key, { key, name, label: name, uniqueName: "", login: "", count: 0, isMe: false });
  }
  return [...authors.values()].sort(
    (a, b) => Number(b.isMe) - Number(a.isMe) || b.count - a.count || a.name.localeCompare(b.name),
  );
});

function authorNameOf(key: string): string {
  const item = (inbox.value.recentlyUpdated || []).find((entry: InboxItem) => authorKey(entry) === key);
  return (
    item?.author?.displayName ||
    item?.author?.uniqueName ||
    item?.author?.login ||
    savedAuthorNames.value.get(key) ||
    "Unknown author"
  );
}

// Author chips are fitted to the row: the ones that do not fit move into the
// "+N more" picker. `null` means "show them all" (not measured / no layout).
const authorFit = ref<number | null>(null);
const visibleAuthors = computed(() =>
  authorFit.value == null ? authorOptions.value : authorOptions.value.slice(0, authorFit.value),
);
const overflowAuthors = computed(() => (authorFit.value == null ? [] : authorOptions.value.slice(authorFit.value)));
const overflowSelected = computed(() =>
  overflowAuthors.value.filter((author) => authorFilter.value.includes(author.key)),
);
const overflowChipLabel = computed(() => {
  const picked = overflowSelected.value;
  if (picked.length === 1) return picked[0].label;
  return picked.length ? `+${picked.length} authors` : `+${overflowAuthors.value.length} more`;
});

const overflowOptions = computed(() => [
  { value: "", label: `+${overflowAuthors.value.length} more` },
  ...overflowAuthors.value.map((author) => ({
    value: author.key,
    label: `${authorFilter.value.includes(author.key) ? "✓ " : ""}${author.label} (${author.count})`,
  })),
]);

// The picker's own value never moves off "+N more", so the same author can be picked again to remove them.
function onOverflowPick(value: string | number) {
  if (value) authorFilter.value = toggled(authorFilter.value, String(value));
}

let authorGroupEl: HTMLElement | null = null;
let measureEl: HTMLElement | null = null;
let resizeObserver: ResizeObserver | null = null;
let measurePending = false;

function scheduleMeasure() {
  if (measurePending) return;
  measurePending = true;
  void nextTick(() => {
    measurePending = false;
    measureAuthors();
  });
}

function setAuthorGroup(el: unknown) {
  const next = el as HTMLElement | null;
  if (next === authorGroupEl) return;
  resizeObserver?.disconnect();
  resizeObserver = null;
  authorGroupEl = next;
  if (next && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(scheduleMeasure);
    resizeObserver.observe(next);
  }
  scheduleMeasure();
}

function setMeasure(el: unknown) {
  measureEl = el as HTMLElement | null;
  scheduleMeasure();
}

// The label column (52px) plus a 4px gap precede the chips.
const AUTHOR_LABEL_WIDTH = 56;
const AUTHOR_GAP = 4;
const AUTHOR_SELECT_WIDTH = 170;

function measureAuthors() {
  if (!authorGroupEl || !measureEl || typeof ResizeObserver === "undefined") {
    authorFit.value = null;
    return;
  }
  const widths = Array.from(measureEl.children).map((el) => (el as HTMLElement).offsetWidth);
  const available = authorGroupEl.clientWidth - AUTHOR_LABEL_WIDTH;
  if (available <= 0 || !widths.length || widths.some((width) => width <= 0)) {
    authorFit.value = null;
    return;
  }
  const [allWidth, ...chipWidths] = widths;
  const full = chipWidths.reduce((sum, width) => sum + AUTHOR_GAP + width, allWidth);
  if (full <= available) {
    authorFit.value = chipWidths.length;
    return;
  }
  let used = allWidth + AUTHOR_GAP + AUTHOR_SELECT_WIDTH;
  let fit = 0;
  for (const width of chipWidths) {
    if (used + AUTHOR_GAP + width > available) break;
    used += AUTHOR_GAP + width;
    fit++;
  }
  authorFit.value = fit;
}

watch(authorOptions, scheduleMeasure);

onMounted(() => {
  void document.fonts?.ready?.then(scheduleMeasure);
});

const hasActiveFilters = computed(() =>
  Boolean(
    repoFilter.value.length ||
    // The text query is available in GitHub and Gitea; providers with an author filter have that separate filter.
    (ui.value?.hasSavedInboxViews && inboxQueryTerms.value.length) ||
    (ui.value?.hasAuthorFilter && authorFilter.value.length) ||
    hideDrafts.value,
  ),
);

function matchesActiveFilters(item: InboxItem) {
  if (repoFilter.value.length && !repoFilter.value.includes(repoKey(item))) return false;
  if (hideDrafts.value && isDraftItem(item)) return false;
  if (ui.value?.hasSavedInboxViews && inboxQueryTerms.value.length) {
    const repository = repoKey(item);
    const number = item.pullRequest?.number;
    const text = [
      item.pullRequest?.title,
      repository,
      item.author?.login,
      item.author?.displayName,
      number ? `${repository}#${number}` : "",
    ]
      .join(" ")
      .toLowerCase();
    return inboxQueryTerms.value.every((term) => text.includes(term));
  }
  return !ui.value?.hasAuthorFilter || !authorFilter.value.length || authorFilter.value.includes(authorKey(item));
}

function sortItems(items: InboxItem[]): InboxItem[] {
  const byActivity = (a: InboxItem, b: InboxItem) => timeOf(activityOf(b)) - timeOf(activityOf(a));
  if (sortMode.value === "attention") {
    return [...items].sort(
      (a, b) => Number(Boolean(b.hasAttention)) - Number(Boolean(a.hasAttention)) || byActivity(a, b),
    );
  }
  if (sortMode.value === "created") {
    return [...items].sort((a, b) => timeOf(createdOf(b)) - timeOf(createdOf(a)) || byActivity(a, b));
  }
  return [...items].sort(byActivity);
}

function isCollapsed(groupKey: string) {
  return collapsedGroups.has(groupKey);
}

function toggleGroup(groupKey: string) {
  if (!collapsedGroups.delete(groupKey)) collapsedGroups.add(groupKey);
}

function toggleOlder(groupKey: string) {
  if (!olderOpenGroups.delete(groupKey)) olderOpenGroups.add(groupKey);
}

function connectionLogin(connectionId: string): string {
  return (connections.value.find((c) => c.id === connectionId)?.currentUserLogin as string) || "";
}

// Sub-buckets for the "Needs attention" tab (Azure DevOps and GitLab): route reviews-of-mine /
// commented-on / mine-as-author into the same screen but split by source.
// First-match wins (no double-counting); the catch-all "other" bucket
// always returns true so anything that didn't match earlier falls through.
const attentionBuckets = [
  {
    bucket: "reviewer",
    label: "You were asked to review",
    hint: "PRs where you are an explicit reviewer with new activity since you last looked.",
    test: (item: { role?: string }) => item.role === "reviewer",
  },
  {
    bucket: "author",
    label: "Your PRs need a look",
    hint: "Pull requests you opened that received a vote, comment, or build update since you last visited.",
    test: (item: { role?: string }) => item.role === "author",
  },
  {
    bucket: "comments",
    label: "New comments on PRs you watch",
    hint: "Comments / replies on pull requests you neither own nor review but follow.",
    test: (item: { role?: string; attentionReason?: string }) =>
      item.role !== "reviewer" && item.role !== "author" && /comment|reply|mention/i.test(item.attentionReason || ""),
  },
  {
    bucket: "other",
    label: "Other activity",
    hint: "Everything else flagged for your attention (build status changes, conflict, etc.).",
    test: () => true,
  },
];

const reasonBuckets = [
  {
    bucket: "waiting-review",
    label: "Waiting for your review",
    hint: "You (or a group you belong to) were asked to review, or the PR changed after your vote.",
    codes: ["review-requested", "group-review-requested", "push-after-approval", "push-after-feedback"],
    // The heading says it; a "Your review" chip on every row only repeats it.
    implied: ["review-requested"],
  },
  {
    bucket: "yours",
    label: "Your pull requests",
    hint: "Pull requests you opened that need changes, have conflicts or failed to merge.",
    codes: ["changes-requested", "conflicts", "merge-failed"],
  },
  { bucket: "replies", label: "Replies to you", hint: "Someone replied to your comments.", codes: ["replies"] },
  {
    bucket: "other",
    label: "Other activity",
    hint: "Everything else flagged for your attention.",
    codes: [] as string[],
  },
];

const attentionGroupedItems = computed(() => {
  if (!ui.value?.hasAttentionBuckets) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: any[] = [...(inbox.value.needsAttention || [])].filter(matchesActiveFilters);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buckets: { bucket: string; label: string; hint: string; implied?: string[]; items: any[] }[] =
    attentionBuckets.map((b) => ({
      bucket: b.bucket,
      label: b.label,
      hint: b.hint,
      items: [],
    }));
  if (items.some((item) => Array.isArray(item.attentionReasons) && item.attentionReasons.length)) {
    const byCode = reasonBuckets.map((b) => ({
      bucket: b.bucket,
      label: b.label,
      hint: b.hint,
      implied: b.implied,
      items: [] as typeof items,
    }));
    for (const item of items) {
      const code = item.attentionReasons?.[0]?.code;
      const index = reasonBuckets.findIndex((b) => b.codes.includes(code));
      byCode[index === -1 ? byCode.length - 1 : index].items.push(item);
    }
    return byCode.filter((b) => b.items.length);
  }
  outer: for (const item of items) {
    for (let i = 0; i < attentionBuckets.length; i++) {
      if (attentionBuckets[i].test(item)) {
        buckets[i].items.push(item);
        continue outer;
      }
    }
  }
  return buckets.filter((b) => b.items.length);
});

const OLDER_THAN_DAYS = 30;

type GroupRow =
  | { id: string; type: "row"; item: InboxItem }
  | { id: string; type: "toggle"; open: boolean; label: string; sub: string };

function buildGroup(
  base: {
    key: string;
    kind: "repo" | "bucket";
    project: string;
    label: string;
    hint: string;
    impliedReasonCodes?: string[];
  },
  items: InboxItem[],
) {
  const key = `${activeTab.value}:${base.key}`;
  const recent: InboxItem[] = [];
  const older: InboxItem[] = [];
  for (const item of sortItems(items)) {
    ((daysSince(activityOf(item)) ?? 0) >= OLDER_THAN_DAYS ? older : recent).push(item);
  }
  const asRow = (item: InboxItem): GroupRow => ({ id: item.prKey, type: "row", item });
  const rows: GroupRow[] = recent.map(asRow);
  if (older.length) {
    const open = olderOpenGroups.has(key);
    const days = older.map((item) => Math.floor(daysSince(activityOf(item)) ?? 0));
    const newest = Math.min(...days);
    const oldest = Math.max(...days);
    rows.push({
      id: `older:${key}`,
      type: "toggle",
      open,
      label: open ? `Hide ${older.length} older pull requests` : `${older.length} older than ${OLDER_THAN_DAYS} days`,
      sub: open ? "" : `· last activity ${newest === oldest ? `${newest} d` : `${newest} d – ${oldest} d`} ago`,
    });
    if (open) rows.push(...older.map(asRow));
  }
  return {
    ...base,
    key,
    items,
    rows,
    unread: items.filter(isUnread).length,
    attention: items.filter((item) => item.hasAttention).length,
  };
}

// The "Needs attention" tab of Azure DevOps and GitLab groups by why a PR needs attention; every other tab (and
// GitHub) groups by repository.
const displayGroups = computed(() => {
  if (ui.value?.hasAttentionBuckets && activeTab.value === "attention") {
    return attentionGroupedItems.value.map((bucket) =>
      buildGroup(
        {
          key: bucket.bucket,
          kind: "bucket",
          project: "",
          label: bucket.label,
          hint: bucket.hint,
          impliedReasonCodes: bucket.implied,
        },
        bucket.items,
      ),
    );
  }
  const groups = new Map<string, InboxItem[]>();
  for (const item of tabItems(activeTab.value).filter(matchesActiveFilters) as InboxItem[]) {
    const repo = repoKey(item);
    if (!groups.has(repo)) groups.set(repo, []);
    groups.get(repo)!.push(item);
  }
  return [...groups.entries()].map(([repo, items]) => {
    const first = items[0];
    // GitHub: owner / repo. GitLab: the group path (any number of subgroups) / project, split at the last slash.
    const split = ui.value?.repoOwnerSplit ?? "none";
    const slash = split === "last-slash" ? repo.lastIndexOf("/") : repo.indexOf("/");
    const [project, name] =
      split === "none"
        ? [first.project?.name || "", first.repository?.name || ""]
        : slash < 0
          ? ["", repo]
          : [repo.slice(0, slash), repo.slice(slash + 1)];
    return buildGroup({ key: repo, kind: "repo", project, label: name, hint: "" }, items);
  });
});

onUnmounted(() => resizeObserver?.disconnect());

const headerStatus = computed(
  () => `${inbox.value.recentlyUpdated?.length || 0} ${ui.value?.prNoun === "merge request" ? "MRs" : "PRs"}`,
);
const headerActions = computed(() => [
  {
    className: "workspace-pane__icon-btn",
    action: `refresh-${props.provider}`,
    title: `Refresh ${ui.value?.label ?? ""}`.trim(),
    label: "↻",
  },
]);

// The provider's own store actions, one entry per workspace kind. An unknown provider has no entry and fails loudly
// (the pane shows its error state long before any of these can be reached).
function providerActions(kind = props.provider) {
  const actions = {
    azure: {
      openConnectionDialog: (id: string) => appStore.openAzureConnectionDialog(id),
      openQuickFixWizard: () => appStore.openQuickFixWizard(),
      refresh: () => appStore.refreshAzure(),
      deleteConnection: (id: string) => appStore.deleteAzureConnection(id),
      openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
        appStore.openAzurePullRequest(key, ws, o),
      markSeen: (key: string) => appStore.markAzurePrSeen(key),
    },
    github: {
      openConnectionDialog: (id: string) => appStore.openGitHubConnectionDialog(id),
      openQuickFixWizard: () => appStore.openGitHubQuickFixWizard(),
      refresh: () => appStore.refreshGitHub(),
      deleteConnection: (id: string) => appStore.deleteGitHubConnection(id),
      openPullRequest: (
        key: string,
        ws: string,
        o: { forceReview: boolean; expectedNodeId?: string; expectedRestId?: number },
      ) => appStore.openGitHubPullRequest(key, ws, o),
      markSeen: (key: string) => appStore.markGitHubPrSeen(key),
    },
    gitea: {
      openConnectionDialog: (id: string) => appStore.openGiteaConnectionDialog(id),
      openQuickFixWizard: () => appStore.openGiteaQuickFixWizard(),
      refresh: () => appStore.refreshGitea(),
      deleteConnection: (id: string) => appStore.deleteGiteaConnection(id),
      openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
        appStore.openGiteaPullRequest(key, ws, o),
      markSeen: (key: string) => appStore.markGiteaPrSeen(key),
    },
    gitlab: {
      openConnectionDialog: (id: string) => appStore.openGitLabConnectionDialog(id),
      openQuickFixWizard: () => appStore.openGitLabQuickFixWizard(),
      refresh: () => appStore.refreshGitLab(),
      deleteConnection: (id: string) => appStore.deleteGitLabConnection(id),
      openPullRequest: (key: string, ws: string, o: { forceReview: boolean }) =>
        appStore.openGitLabPullRequest(key, ws, o),
      markSeen: (key: string) => appStore.markGitLabPrSeen(key),
    },
  } satisfies Record<ReviewWorkspaceKind, unknown>;

  const entry = actions[kind];
  if (!entry) throw new Error(`Unsupported review provider: ${String(kind)}`);
  return entry;
}

function openConnectionDialog(connectionId: string) {
  providerActions().openConnectionDialog(connectionId);
}

function openQuickFixWizard() {
  providerActions().openQuickFixWizard();
}

// The Issues tab searches GitHub itself; the header Refresh searches it again along with the inbox.
type IssuesSearchHandle = { refresh: () => Promise<void>; openIssue: (issue: GitHubIssue) => Promise<void> };
let issuesSearch: IssuesSearchHandle | null = null;
function setIssuesSearch(handle: unknown) {
  issuesSearch = (handle as IssuesSearchHandle | null) ?? null;
  deliverRequestedIssue();
}

// An issue opened from the header quick search: switch to the Issues tab, and show it once the tab's search exists.
const issuesNavigation = useGitHubIssuesNavigation();
let requestedIssue: GitHubIssue | null = null;
function deliverRequestedIssue() {
  if (!requestedIssue || !issuesSearch) return;
  const issue = requestedIssue;
  requestedIssue = null;
  // The detail view reports its own load failures inline; anything else still reaches the user.
  issuesSearch.openIssue(issue).catch((error: unknown) => notifications.showError("Could not open the issue", error));
}
watch(
  [() => issuesNavigation.request, () => props.workspaceId, isGitHub],
  ([request, workspaceId, github]) => {
    if (!github || request?.workspaceId !== workspaceId) return;
    issuesNavigation.request = null;
    requestedIssue = request.issue;
    activeTab.value = "issues";
    nextTick(deliverRequestedIssue).catch(() => undefined);
  },
  { immediate: true },
);

async function handleRefresh() {
  busyAction.value = "refresh";
  try {
    await Promise.all([
      notifications.runWithToast("Refresh failed", () => providerActions().refresh()),
      isGitHub.value && activeTab.value === "issues" ? issuesSearch?.refresh() : undefined,
    ]);
  } finally {
    busyAction.value = "";
  }
}

async function handleDeleteConnection(connId: string) {
  busyAction.value = `delete-${connId}`;
  try {
    await notifications.runWithToast("Delete connection failed", () => providerActions().deleteConnection(connId));
  } finally {
    busyAction.value = "";
  }
}

async function onHeaderAction(action: { action: string }) {
  if (action.action.startsWith("refresh-")) await handleRefresh();
}

// --- GitLab connection health (shown in the Connections tab) ---
const TOKEN_EXPIRY_WARN_DAYS = 14;

function tokenExpiryText(expiresAt: string | null | undefined): string {
  if (!expiresAt) return "no expiry set";
  const ms = Date.parse(expiresAt);
  if (Number.isNaN(ms)) return expiresAt;
  const days = Math.floor((ms - Date.now()) / 86_400_000);
  const date = new Date(ms).toLocaleDateString();
  if (days < 0) return `${date} (expired)`;
  return days <= TOKEN_EXPIRY_WARN_DAYS ? `${date} (in ${days} day${days === 1 ? "" : "s"})` : date;
}

function versionBelow(version: string, minimum: string): boolean {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(version), parse(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

// Warnings come only from what the connection probe reported; nothing is guessed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function connectionWarnings(conn: Record<string, any>): string[] {
  const warnings: string[] = [];
  const version = String(conn.server?.version || "");
  if (version && versionBelow(version, GITLAB_MIN_SUPPORTED_VERSION)) {
    warnings.push(
      `GitLab ${version} is older than the supported ${GITLAB_MIN_SUPPORTED_VERSION}; some features may fail.`,
    );
  }
  const expiresAt = conn.token?.expiresAt ? Date.parse(conn.token.expiresAt) : NaN;
  if (!Number.isNaN(expiresAt)) {
    const days = Math.floor((expiresAt - Date.now()) / 86_400_000);
    if (days < 0) warnings.push("The access token has expired. Create a new one and edit this connection.");
    else if (days <= TOKEN_EXPIRY_WARN_DAYS)
      warnings.push(`The access token expires in ${days} day${days === 1 ? "" : "s"}.`);
  }
  const scopes: string[] = Array.isArray(conn.token?.scopes) ? conn.token.scopes : [];
  if (conn.token && !conn.token.granular && scopes.length && !scopes.includes("api")) {
    warnings.push(
      "The token has no api scope: you can read merge requests, but comments, approvals and re-runs will fail.",
    );
  }
  if (conn.partial === true) {
    warnings.push(conn.partialReason || "The merge request list is incomplete: GitLab returned more than were read.");
  }
  if (conn.capabilities?.requestChanges === "no") {
    warnings.push("This GitLab does not support “Request changes”; the button is hidden.");
  }
  return warnings;
}

// --- Open a merge request by link or group/project!iid (GitLab) ---
const openReference = ref("");
const followedReference = ref<{
  reference: string;
  connectionId: string;
  prKey: string;
  projectId: number;
  iid: number;
  webUrl: string;
} | null>(null);
const openingReference = ref(false);
const followReferenceBusy = ref(false);
// With one connection the open request names it; with several the user picks, because the backend refuses to guess
// ("Several GitLab connections match").
const openConnectionId = ref("");
const openConnectionOptions = computed(() =>
  connections.value.map((c) => ({ value: String(c.id), label: String(c.label || c.hostUrl || c.id) })),
);
// A full link names its host: the connections (already this profile's) whose host, and path prefix for an install under
// a sub-path, match it. The longest prefix wins; the user is asked only when more than one is left.
function connectionsMatchingReference(reference: string): string[] {
  let url: URL;
  try {
    url = new URL(reference);
  } catch {
    return [];
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return [];
  const matches: Array<{ id: string; prefixLength: number }> = [];
  for (const c of connections.value) {
    try {
      const host = new URL(String(c.hostUrl || ""));
      const prefix = host.pathname.replace(/\/+$/, "");
      if (
        host.origin.toLowerCase() === url.origin.toLowerCase() &&
        (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
      )
        matches.push({ id: String(c.id), prefixLength: prefix.length });
    } catch {
      // A connection without a usable host URL cannot match a link.
    }
  }
  const longest = Math.max(0, ...matches.map((m) => m.prefixLength));
  return matches.filter((m) => m.prefixLength === longest).map((m) => m.id);
}
const openTargetConnectionId = computed(() => {
  if (connections.value.length === 1) return String(connections.value[0].id);
  const byLink = connectionsMatchingReference(openReference.value.trim());
  if (byLink.length === 1) return byLink[0];
  const candidates = byLink.length ? byLink : connections.value.map((c) => String(c.id));
  return candidates.includes(openConnectionId.value) ? openConnectionId.value : "";
});
const openReferenceFollowed = computed(
  () =>
    followedReference.value?.reference === openReference.value.trim() &&
    followedReference.value?.connectionId === openTargetConnectionId.value,
);
watch([openReference, openTargetConnectionId], () => {
  followedReference.value = null;
});

async function toggleOpenReferenceFollow(): Promise<void> {
  const api = appStore.getApi();
  const reference = openReference.value.trim();
  const connectionId = openTargetConnectionId.value;
  const linked = openReferenceFollowed.value ? followedReference.value : null;
  if (!api?.setGitLabMergeRequestFollow || !reference || !connectionId || followReferenceBusy.value) return;
  followReferenceBusy.value = true;
  try {
    const result = await api.setGitLabMergeRequestFollow({
      connectionId,
      reference,
      ...(linked && { prKey: linked.prKey, expectedProjectId: linked.projectId, expectedIid: linked.iid }),
      follow: !linked,
    });
    if (
      result.followed &&
      result.prKey &&
      Number.isSafeInteger(result.projectId) &&
      Number.isSafeInteger(result.iid) &&
      result.webUrl
    ) {
      followedReference.value = {
        reference,
        connectionId,
        prKey: result.prKey,
        projectId: result.projectId!,
        iid: result.iid!,
        webUrl: result.webUrl,
      };
    } else {
      followedReference.value = null;
    }
  } catch (error) {
    notifications.showError("Could not update merge request following", error);
  } finally {
    followReferenceBusy.value = false;
  }
}

async function handleOpenByReference() {
  const reference = openReference.value.trim();
  const connectionId = openTargetConnectionId.value;
  if (!reference || !connectionId || openingReference.value || openingPrKey.value) return;
  openError.value = "";
  openingReference.value = true;
  try {
    // A merge request that cannot be found is an error toast (and a log line), never a quiet "closed".
    const opened = await notifications.runWithToast(
      `Could not open the ${ui.value?.prNoun || "pull request"}`,
      async () => {
        if (isGitea.value) {
          const { prKey } = await appStore.giteaRequest<{ prKey: string }>({
            operation: "reference",
            reference,
            connectionId,
          });
          await appStore.openGiteaPullRequest(prKey, "");
          return true;
        }
        return appStore.gitlabOpenByReference({ reference, connectionId });
      },
    );
    if (opened) openReference.value = "";
  } finally {
    openingReference.value = false;
  }
}

async function onOpenPr({
  prKey,
  workspaceId,
  forceReview = false,
  targetProvider = props.provider,
  expectedNodeId,
  expectedRestId,
}: {
  prKey: string;
  workspaceId: string;
  forceReview?: boolean;
  targetProvider?: ReviewWorkspaceKind;
  expectedNodeId?: string;
  expectedRestId?: number;
}) {
  if (openingPrKey.value) return; // already opening one — ignore extra clicks
  openError.value = "";
  openingPrKey.value = prKey;
  try {
    await providerActions(targetProvider).openPullRequest(prKey, workspaceId, {
      forceReview,
      ...(expectedNodeId && { expectedNodeId }),
      ...(expectedRestId !== undefined && { expectedRestId }),
    });
  } catch (err) {
    openError.value = readableGitHubFailure(userFacingMessage(err, "Failed to open review workspace."));
  } finally {
    openingPrKey.value = "";
  }
}

function onOpenBrowser(url: string) {
  if (url) window.open(url, "_blank", "noopener,noreferrer");
}

function onMarkSeen(prKey: string) {
  providerActions().markSeen(prKey);
}

async function onToggleGitLabFollow(item: Record<string, unknown>): Promise<void> {
  const api = appStore.getApi();
  const prKey = typeof item.prKey === "string" ? item.prKey : "";
  const connectionId = typeof item.connectionId === "string" ? item.connectionId : "";
  const reference = typeof item.webUrl === "string" ? item.webUrl : typeof item.url === "string" ? item.url : "";
  const projectId = typeof item.projectId === "number" ? item.projectId : undefined;
  const iid = typeof item.iid === "number" ? item.iid : undefined;
  if (
    provider.value !== "gitlab" ||
    !api?.setGitLabMergeRequestFollow ||
    !prKey ||
    !connectionId ||
    !reference ||
    followUpdatingKey.value
  ) {
    return;
  }
  followUpdatingKey.value = prKey;
  try {
    const updated = await api.setGitLabMergeRequestFollow({
      connectionId,
      reference,
      prKey,
      follow: item.followed !== true,
      ...(Number.isSafeInteger(projectId) && { expectedProjectId: projectId }),
      ...(Number.isSafeInteger(iid) && { expectedIid: iid }),
    });
    item.followed = updated.followed;
  } catch (error) {
    notifications.showError("Could not update merge request following", error);
  } finally {
    followUpdatingKey.value = "";
  }
}
</script>

<style scoped>
/* GitHub-only parts of the inbox. Controls are sized like the filter bar's Sort select (28px, 12px text),
   and every block keeps the 20px side inset of .azure-inbox__filters. */
.github-pr-lookup {
  display: grid;
  gap: 8px;
  max-height: 60vh;
  overflow: auto;
  padding: 12px 20px;
  border-bottom: 1px solid var(--border);
  font-size: 12px;
}
/* The panel opens under the folder tabs, so it carries the same frame as the .subtabs-panel below it. */
@media (min-width: 769px) and (min-height: 501px) {
  .github-pr-lookup {
    margin: 0 var(--subtabs-inset, 10px);
    border: 1px solid var(--tab-line);
    border-top: 0;
    border-bottom-color: var(--border);
    background: var(--panel);
  }
}
.github-pr-lookup__form {
  --cs-width: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.github-pr-lookup__form input,
.github-inbox__query input {
  flex: 1 1 180px;
  min-width: min(180px, 100%);
  max-width: 420px;
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.github-pr-lookup__form :deep(.custom-select__button) {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.github-pr-lookup .button,
.github-inbox__more,
.github-inbox__views-panel .button {
  padding: 5px 12px;
  font-size: 12px;
  white-space: nowrap;
}
.github-pr-lookup .disclosure,
.github-pr-lookup__result {
  min-width: 0;
}
/* Disclosure bodies line up with the summary text, past the chevron. */
.github-pr-lookup .disclosure > :not(summary) {
  margin-left: 18px;
}
.github-pr-lookup__search-form {
  margin-bottom: 8px;
}
.github-pr-lookup__caption {
  margin: 0 0 2px;
  color: var(--inbox-mute, var(--muted));
  font-size: 11px;
}
.github-pr-lookup__branch-filters {
  flex-basis: 100%;
}
.github-pr-lookup__branch-filters[open] > summary {
  margin-bottom: 8px;
}
.github-pr-lookup__submit {
  display: flex;
  flex-basis: 100%;
  justify-content: flex-end;
  gap: 8px;
}
/* Saved searches, saved PRs, search results, stack layers and saved views: compact rows, no button chrome. */
.github-pr-lookup__list {
  gap: 0;
  margin-bottom: 8px;
  color: var(--text);
}
.github-pr-lookup__list li {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  border-radius: 4px;
}
.github-pr-lookup__list li:hover {
  background: rgba(var(--tint), 0.05);
}
.github-pr-lookup__item {
  flex: 0 1 auto;
  min-width: 0;
  padding: 4px 6px;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.github-pr-lookup__item:hover,
.github-pr-lookup__item[aria-current="true"] {
  color: var(--accent);
}
.github-pr-lookup__item[aria-current="true"] {
  font-weight: 600;
}
.github-pr-lookup__remove {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 2px 6px;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
  cursor: pointer;
  opacity: 0;
}
.github-pr-lookup__list li:hover .github-pr-lookup__remove,
.github-pr-lookup__list li:focus-within .github-pr-lookup__remove {
  opacity: 1;
}
.github-pr-lookup__remove:hover {
  color: var(--danger-fg, var(--danger));
}
@media (hover: none) {
  .github-pr-lookup__remove {
    opacity: 1;
  }
}
.github-pr-lookup__result {
  gap: 8px;
  font-size: 12px;
}
.github-pr-lookup__result h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.github-pr-lookup__result p {
  margin: 0;
}
.github-pr-lookup__branches {
  color: var(--muted);
  font-family: var(--mono, monospace);
  font-size: 11px;
}
.github-pr-lookup__body {
  max-height: 14rem;
  margin: 0;
  padding: 8px 10px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  font-size: 13px;
  font-weight: 400;
  overflow-wrap: anywhere;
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
.github-pr-lookup__merge-scope .plain-list li {
  display: block;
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
.github-pr-lookup__branches,
.github-pr-lookup__merge-request code {
  overflow-wrap: anywhere;
}
/* Minus the disclosure body's 18px indent, or the select runs past the panel edge on a phone. */
.github-pr-lookup__files > .custom-select {
  --cs-width: min(420px, calc(100% - 18px));
}
.github-pr-lookup__files :deep(.custom-select__button) {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
/* Secondary actions first, the primary one last, right-aligned like a dialog footer. */
.github-pr-lookup__actions {
  justify-content: flex-end;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.github-pr-lookup__actions .git-card__hint {
  margin: 0 auto 0 0;
}
.github-pr-lookup__actions .git-card__hint + .git-card__hint {
  margin-left: 0;
}
.github-pr-lookup__link {
  text-decoration: none;
}

/* Text filter in the left slot of the filter bar, where the Azure inbox shows its author chips. */
.github-inbox__query {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 140px;
  min-width: 0;
  max-width: 360px;
}
.github-inbox__query .pr-icon {
  position: absolute;
  left: 8px;
  width: 13px;
  height: 13px;
  color: var(--inbox-mute);
  pointer-events: none;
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
.github-inbox__views-panel .github-pr-lookup__list {
  max-height: 240px;
  margin: 0;
  overflow-y: auto;
}
.github-inbox__views-panel .git-card__hint {
  margin: 0 6px;
}
.github-inbox__views-panel .github-pr-lookup__form {
  flex-wrap: nowrap;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.github-inbox__views-panel .github-pr-lookup__form input {
  min-width: 0;
}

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
.github-inbox__closed-row .button {
  padding: 5px 12px;
  font-size: 12px;
}
/* Connection cards: the host line is meta text, not body text. */
.azure-section--connections .docker-card__meta {
  margin: 2px 0 0;
  font-size: 12px;
}
/* The pane's styles live in styles/review.css; these reach into its CustomSelects. */

/* Invisible over the "+N more" chip, so its trigger takes the clicks and the keyboard;
   the list is teleported to <body>, so it stays visible. */
.azure-inbox__more .azure-inbox__more-select {
  position: absolute;
  inset: 0;
  opacity: 0;
}
.azure-inbox__more-select :deep(.custom-select__button) {
  height: 100%;
  padding: 0;
  border: 0;
}

/* Sized like the native select it replaced, and a fixed width so the row does not
   shift with the picked option. */
.azure-inbox__sort {
  flex: 0 0 auto;
  --cs-width: 160px;
}
.azure-inbox__sort :deep(.custom-select__button) {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
@media (max-width: 768px), (max-height: 500px) {
  /* The bar sits inside the 4px-padded section, the lookup panel does not: both line up with the filter bar. */
  .github-inbox__bar {
    padding: 8px 12px;
  }
  .github-pr-lookup {
    padding: 8px 16px;
  }
  /* Every tap target here is at least 36px tall, links styled as buttons included. */
  .github-pr-lookup .button,
  .github-inbox__closed .button,
  .github-inbox__views-panel .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-height: 36px;
  }
  /* Look up: the reference takes the whole first row, the account and the button share the second. */
  .github-pr-lookup > .github-pr-lookup__form > input {
    order: -1;
    flex: 1 1 100%;
    max-width: none;
  }
  .github-pr-lookup > .github-pr-lookup__form > .custom-select {
    flex: 1 1 0;
    --cs-width: 100%;
  }
  /* Search fields: keywords on their own row, the rest in two even columns, actions full width. */
  .github-pr-lookup__search-form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    --cs-width: 100%;
  }
  .github-pr-lookup__search-form > input:first-child,
  .github-pr-lookup__search-form > .github-pr-lookup__branch-filters,
  .github-pr-lookup__search-form > .github-pr-lookup__submit {
    grid-column: 1 / -1;
  }
  .github-pr-lookup__search-form input,
  .github-pr-lookup__merge-request input {
    min-width: 0;
    max-width: none;
  }
  .github-pr-lookup__branch-filters .github-pr-lookup__form {
    flex-wrap: nowrap;
  }
  .github-pr-lookup__branch-filters input {
    flex: 1 1 0;
  }
  .github-pr-lookup__submit .button {
    flex: 1 1 0;
  }
  /* Result actions fill their rows instead of leaving the primary one alone at the right edge. */
  .github-pr-lookup__actions .git-card__hint {
    flex-basis: 100%;
  }
  .github-pr-lookup__actions .button {
    flex: 1 1 auto;
  }
  /* Closed rows: the preview button keeps to the right edge when it wraps under the title. */
  .github-inbox__bar > .custom-select {
    flex: 1 1 0;
    --cs-width: 100%;
  }
  .github-inbox__closed-row {
    padding: 8px 12px;
  }
  .github-inbox__closed-row .button {
    margin-left: auto;
  }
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
  .github-pr-lookup__item,
  .github-pr-lookup__remove {
    min-height: 36px;
  }
  /* The section is only 4px padded on a phone; the heading and cards keep the filter bar's inset. */
  .azure-section--connections {
    padding: 12px 16px;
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
  /* The panel takes over the 36px strip the content reserves under the pinned tab and action triggers. */
  .github-pr-lookup {
    margin-top: 36px;
  }
  .github-pr-lookup ~ .azure-inbox__content {
    margin-top: 0;
  }
  .github-inbox__closed-body {
    padding: 12px;
  }
  .github-pr-lookup__form input,
  .github-inbox__query input,
  .github-pr-lookup__form :deep(.custom-select__button) {
    height: auto;
    min-height: 36px;
  }
  .azure-inbox__sort :deep(.custom-select__button) {
    min-height: 36px;
  }
}
</style>
