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
import { onMounted, onUnmounted, watch, nextTick, provide } from "vue";
import { useResourceInterest } from "../../composables/useResourceInterest.js";
import { useInboxConnectionFocus } from "../../composables/useInboxConnectionFocus.js";
import { useDismissable } from "../../composables/useDismissable.js";
import PaneShell from "../layout/PaneShell.vue";
import CustomSelect from "../common/CustomSelect.vue";
import PrRow from "./PrRow.vue";
import AuditLog from "./azure/AzureAuditLog.vue";
import GitHubReviewPatch from "./azure/GitHubReviewPatch.vue";
import ReviewAttentionPane from "./ReviewAttentionPane.vue";
import GitHubActionsPane from "./GitHubActionsPane.vue";
import GitLabProjectPipelinesPane from "./GitLabProjectPipelinesPane.vue";
import GitLabIssuesPane from "./GitLabIssuesPane.vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import GitHubProjectsPane from "./GitHubProjectsPane.vue";
import JiraHeaderSearch from "../layout/JiraHeaderSearch.vue";
import MarkdownContent from "./azure/MarkdownContent.vue";
import AzurePipelinesTab from "./azure/AzurePipelinesTab.vue";
import GiteaWorkspaceTab from "./gitea/GiteaWorkspaceTab.vue";
import { REVIEW_PROVIDERS, type ReviewWorkspaceKind } from "../../../electron/shared/review-providers.js";
import { createInboxContext, inboxContextKey } from "./inbox/inbox-context.js";

const props = withDefaults(
  defineProps<{ workspaceId: string; showHeader?: boolean; provider?: ReviewWorkspaceKind }>(),
  { showHeader: false, provider: "azure" },
);

const inboxContext = createInboxContext(props);
provide(inboxContextKey, inboxContext);
// The setup computed `provider` shadows the prop in the template, as before; both hold the same value.
// eslint-disable-next-line vue/no-dupe-keys
const {
  shared,
  providerId,
  projectsNavigation,
  isGitHub,
  projectsRequest,
  activeTab,
  lookupResult,
  stackMergeCheckBusy,
  stackMergeHandoffUrl,
  stackMergeCheckMessage,
  mergeRequestId,
  mergeRequestInspection,
  mergeRequestError,
  mergeRequestBusy,
  stackRetryMessage,
  lookupLinkCopied,
  lookupFiles,
  lookupFilesOpen,
  lookupFilesTruncated,
  lookupFilesNextPage,
  lookupFile,
  lookupPatch,
  lookupDiffError,
  lookupDiffLoading,
  gitlabSavedSearchKey,
  gitlabSearchQuery,
  gitlabSearchState,
  gitlabSearchDraft,
  gitlabSearchAuthor,
  gitlabSearchLabel,
  gitlabSearchHead,
  gitlabSearchBase,
  gitlabSavedSearches,
  readGitLabSavedSearches,
  gitlabSavedKey,
  gitlabSavedReferences,
  readGitLabSavedReferences,
  gitlabSearchConnectionScope,
  appStore,
  gitlabSearchResult,
  gitlabSearchError,
  gitlabSearchBusy,
  gitlabPreview,
  gitlabPreviewFile,
  savedLookupKey,
  savedLookupReferences,
  readSavedLookupReferences,
  syncSavedGitHubViews,
  lookupConnection,
  lookupText,
  lookupAccountScope,
  invalidatePrLookup,
  closedPullRequests,
  closedBusy,
  closedLoadingMore,
  closedError,
  ensureLookupAccount,
  lookupOpen,
  togglePrLookup,
  myConnectionIds,
  connections,
  ui,
  pipelinesStore,
  lookupRepository,
  savedProviderSearchKey,
  providerSearchQuery,
  providerSearchState,
  providerSearchDraft,
  providerSearchAuthor,
  providerSearchLabel,
  providerSearchHead,
  providerSearchBase,
  savedProviderSearches,
  readSavedProviderSearches,
  providerSearchResult,
  providerSearchError,
  providerSearchBusy,
  providerSearchLoadingMore,
  savedInboxViewsKey,
  inboxViewName,
  inboxQuery,
  savedInboxViews,
  readInboxViews,
  inboxViewsOpen,
  inboxViewsMenu,
  loadFilters,
  repoFilter,
  authorFilter,
  sortMode,
  hideDrafts,
  authorNameOf,
  savedAuthorNames,
  FILTERS_STORAGE_PREFIX,
  provider,
  inbox,
  matchesActiveFilters,
  focusedPr,
  inboxRoot,
  authorOptions,
  scheduleMeasure,
  issuesNavigation,
  deliverRequestedIssue,
  openReference,
  openTargetConnectionId,
  followedReference,
  isGitea,
  giteaTabs,
  notifications,
  canEditConnections,
  isMobile,
  menuOpen,
  tabsMenuOpen,
  toggleActionsMenu,
  toggleTabsMenu,
  closeAllMenus,
  onTabClick,
  busyAction,
  openingPrKey,
  followUpdatingKey,
  onProjectsViewConsumed,
  openError,
  connectionErrorText,
  githubInboxSyncFailures,
  githubInboxNeverLoaded,
  githubInboxStaleNote,
  githubInboxPartialAccounts,
  githubInboxDeferredCount,
  partialConnections,
  lookupInput,
  mergeRequestHintId,
  validMergeRequestId,
  mergeRequestStatusLabels,
  mergeActionLabels,
  mergeQueueStatusLabels,
  stackRetryBusy,
  lookupError,
  lookupUnfollowed,
  lookupBusy,
  followLookupBusy,
  canFollowLookup,
  lookupSplit,
  lookupHideWhitespace,
  lookupWrap,
  onLookupFilesToggle,
  openLookupPatch,
  loadLookupDiff,
  gitlabPreviewReference,
  gitlabSearchStateOptions,
  gitlabSearchDraftOptions,
  currentGitLabSearch,
  gitlabSearchKeyOf,
  savedGitLabSearchLabel,
  validGitLabSearch,
  canSaveGitLabSearch,
  updateSavedGitLabSearch,
  runSavedGitLabSearch,
  gitlabPreviewBusy,
  gitlabPreviewError,
  gitlabPreviewSelectedFile,
  gitlabFollowBusy,
  searchGitLabByTitle,
  previewGitLabMergeRequest,
  saveGitLabPreview,
  removeGitLabSavedReference,
  toggleGitLabPreviewFollow,
  savedLookupLabel,
  canSaveLookup,
  lookupAlreadySaved,
  updateSavedLookupReference,
  lookupFromLink,
  findClosedPullRequests,
  previewClosedPullRequest,
  copyLookupLink,
  checkStackMergeScope,
  inspectLookupMergeRequest,
  retryStackRegistration,
  toggleLookupFollow,
  unfollowFailedLookup,
  findPullRequest,
  connectionMeta,
  connectionSync,
  reviewRoot,
  inboxTabs,
  providerSearchDraftOptions,
  providerSearchStateOptions,
  currentProviderSearch,
  providerSearchKeyOf,
  savedProviderSearchLabel,
  validProviderSearch,
  canSaveProviderSearch,
  updateSavedProviderSearch,
  runSavedProviderSearch,
  searchGitHubByTitle,
  SORT_OPTIONS,
  existingInboxView,
  canSaveInboxView,
  saveInboxView,
  removeInboxView,
  setInboxViewsMenu,
  applyInboxView,
  toggled,
  activeTabInfo,
  tabItems,
  icons,
  repoPrefix,
  repoChips,
  visibleAuthors,
  overflowAuthors,
  overflowSelected,
  overflowChipLabel,
  overflowOptions,
  onOverflowPick,
  setAuthorGroup,
  setMeasure,
  hasActiveFilters,
  isCollapsed,
  toggleGroup,
  toggleOlder,
  connectionLogin,
  displayGroups,
  headerStatus,
  headerActions,
  openConnectionDialog,
  openQuickFixWizard,
  setIssuesSearch,
  handleRefresh,
  handleDeleteConnection,
  onHeaderAction,
  tokenExpiryText,
  connectionWarnings,
  openingReference,
  followReferenceBusy,
  openConnectionId,
  openConnectionOptions,
  openReferenceFollowed,
  toggleOpenReferenceFollow,
  handleOpenByReference,
  onOpenPr,
  onOpenBrowser,
  onMarkSeen,
  onToggleGitLabFollow,
} = inboxContext;
// Fetch + keep this provider's inbox (lists + connections) current while mounted.
useResourceInterest(() => (providerId.value ? REVIEW_PROVIDERS[providerId.value].inboxResourceKey : []));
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
watch(
  lookupResult,
  () => {
    shared.stackMergeRead?.abort();
    shared.stackMergeCheckGeneration++;
    stackMergeCheckBusy.value = false;
    stackMergeHandoffUrl.value = "";
    stackMergeCheckMessage.value = "";
  },
  { flush: "sync" },
);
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
    shared.mergeRequestRead?.abort();
    shared.mergeRequestGeneration++;
    mergeRequestInspection.value = undefined;
    mergeRequestError.value = "";
    mergeRequestBusy.value = false;
  },
  { flush: "sync" },
);
watch(
  lookupResult,
  () => {
    stackRetryMessage.value = "";
  },
  { flush: "sync" },
);
watch(lookupResult, () => {
  shared.lookupDiffRead?.abort();
  lookupLinkCopied.value = false;
  shared.lookupDiffGeneration++;
  lookupFiles.value = undefined;
  lookupFilesOpen.value = false;
  lookupFilesTruncated.value = false;
  lookupFilesNextPage.value = undefined;
  lookupFile.value = "";
  lookupPatch.value = undefined;
  lookupDiffError.value = "";
  lookupDiffLoading.value = false;
});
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
    shared.gitlabSearchGeneration++;
    gitlabSearchResult.value = null;
    gitlabSearchError.value = "";
    gitlabSearchBusy.value = false;
  },
);
watch(gitlabPreview, () => (gitlabPreviewFile.value = ""));
watch(
  savedLookupKey,
  (key) => {
    savedLookupReferences.value = readSavedLookupReferences(key);
  },
  { immediate: true },
);
onMounted(() => window.addEventListener("storage", syncSavedGitHubViews));
onUnmounted(() => window.removeEventListener("storage", syncSavedGitHubViews));

watch([lookupConnection, lookupText, lookupAccountScope, () => appStore.myActiveProfileId], invalidatePrLookup, {
  flush: "sync",
});
watch(
  [lookupAccountScope, () => appStore.myActiveProfileId],
  () => {
    shared.closedGeneration++;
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

// Deep-link: when the user clicks a "connection error" notification, the
// store carries a focus request targeting one of this pane's connections.
// See useInboxConnectionFocus for the shared switch-tab/highlight/scroll logic.
const { connectionListRef, highlightedConnectionId } = useInboxConnectionFocus(myConnectionIds, activeTab);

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
watch(lookupRepository, invalidatePrLookup, { flush: "sync" });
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
    shared.providerSearchGeneration++;
    providerSearchResult.value = null;
    providerSearchError.value = "";
    providerSearchBusy.value = false;
    providerSearchLoadingMore.value = false;
  },
  { flush: "sync" },
);
watch(
  savedInboxViewsKey,
  (key) => {
    inboxViewName.value = "";
    inboxQuery.value = "";
    savedInboxViews.value = readInboxViews(key);
  },
  { immediate: true },
);
useDismissable(inboxViewsOpen, inboxViewsMenu, { onDismiss: () => (inboxViewsOpen.value = false) });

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
    if (!shared.focusExpiryTimer) {
      shared.focusExpiryTimer = setTimeout(
        () => {
          if (appStore.inboxPullRequestFocus?.ts === request.ts) appStore.inboxPullRequestFocus = null;
          shared.focusExpiryTimer = null;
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

    if (shared.focusExpiryTimer) clearTimeout(shared.focusExpiryTimer);
    shared.focusExpiryTimer = null;
    appStore.inboxPullRequestFocus = null;
    if (shared.focusedPrTimer) clearTimeout(shared.focusedPrTimer);
    focusedPr.value = null;
    await nextTick();
    focusedPr.value = { prKey: request.prKey, connectionId: request.connectionId };
    await nextTick();
    const row = [...(inboxRoot.value?.querySelectorAll<HTMLElement>("[data-pr-key][data-connection-id]") || [])].find(
      (element) => element.dataset.prKey === request.prKey && element.dataset.connectionId === request.connectionId,
    );
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    shared.focusedPrTimer = setTimeout(() => {
      if (focusedPr.value?.prKey === request.prKey && focusedPr.value.connectionId === request.connectionId) {
        focusedPr.value = null;
      }
    }, 4_000);
  },
  { immediate: true },
);

onUnmounted(() => {
  shared.stackMergeRead?.abort();
  shared.mergeRequestRead?.abort();
  shared.stackMergeCheckGeneration++;
  shared.mergeRequestGeneration++;
  shared.lookupRead?.abort();
  shared.lookupDiffRead?.abort();
  if (shared.focusedPrTimer) clearTimeout(shared.focusedPrTimer);
  if (shared.focusExpiryTimer) clearTimeout(shared.focusExpiryTimer);
});

watch(authorOptions, scheduleMeasure);

onMounted(() => {
  void document.fonts?.ready?.then(scheduleMeasure);
});

onUnmounted(() => shared.resizeObserver?.disconnect());
watch(
  [() => issuesNavigation.request, () => props.workspaceId, isGitHub],
  ([request, workspaceId, github]) => {
    if (!github || request?.workspaceId !== workspaceId) return;
    issuesNavigation.request = null;
    shared.requestedIssue = request.issue;
    activeTab.value = "issues";
    nextTick(deliverRequestedIssue).catch(() => undefined);
  },
  { immediate: true },
);
watch([openReference, openTargetConnectionId], () => {
  followedReference.value = null;
});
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
