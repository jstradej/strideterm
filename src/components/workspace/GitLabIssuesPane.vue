<template>
  <section ref="paneRoot" class="gitlab-issues" aria-label="GitLab issues">
    <!-- In the central search the button stays above the collapsed filters, so a phone reaches it at once. -->
    <div v-if="headerSearch && showCreate && !createDraft && !detail" class="gitlab-issues__new">
      <button class="button button--ghost" type="button" :disabled="writingIssue" @click="beginCreate">
        New issue
      </button>
    </div>
    <component
      :is="headerSearch ? 'details' : 'div'"
      v-if="!detail"
      class="gitlab-issues__filters"
      :class="{ disclosure: headerSearch }"
      :open="headerSearch ? headerFiltersOpen : undefined"
      @toggle="toggleHeaderFilters"
    >
      <summary v-if="headerSearch">Filters</summary>
      <form class="pipeline-catalogue__toolbar" @submit.prevent="loadProjects()">
        <CustomSelect
          v-model="connectionId"
          aria-label="GitLab connection for issues"
          placeholder="Choose a connection"
          :options="connectionOptions"
          :disabled="locked"
        />
        <input
          v-model.trim="projectSearch"
          class="pipeline-catalogue__filter"
          aria-label="Search GitLab projects for issues"
          placeholder="Search projects"
          :disabled="locked"
        />
        <button class="button button--ghost" type="submit" :disabled="locked || !connectionId">
          {{ loadingProjects ? "Loading…" : "Find projects" }}
        </button>
        <CustomSelect
          v-if="projects.length || headerSearch"
          v-model="projectId"
          aria-label="GitLab project for issues"
          placeholder="Choose a project"
          :options="projectOptions"
          :disabled="locked"
        />
        <CustomSelect
          v-if="recentFilters.length"
          model-value=""
          aria-label="Recent filters"
          :options="recentFilterOptions"
          :disabled="locked"
          @update:model-value="restoreRecentFilters"
        />
        <button
          v-if="selectedProject && !headerSearch"
          class="button button--ghost"
          type="button"
          :disabled="locked"
          title="Refresh issues for this GitLab project"
          @click="searchIssues()"
        >
          {{ loadingIssues ? "Loading…" : "Refresh" }}
        </button>
      </form>

      <form v-if="selectedProject || headerSearch" class="pipeline-catalogue__toolbar" @submit.prevent="searchIssues()">
        <input
          v-if="!headerSearch"
          v-model.trim="searchText"
          class="pipeline-catalogue__filter"
          type="search"
          aria-label="Search GitLab issues"
          placeholder="Search issue titles and descriptions"
          :disabled="locked"
        />
        <input
          v-if="!headerSearch"
          v-model.trim="refFilter"
          class="pipeline-catalogue__filter"
          aria-label="Find a GitLab issue by reference"
          placeholder="Issue #, project#issue, or URL"
          :disabled="locked"
        />
        <CustomSelect
          v-model="stateFilter"
          aria-label="GitLab issue state"
          :options="stateOptions"
          :disabled="locked"
        />
        <input
          v-model.trim="labelsFilter"
          class="pipeline-catalogue__filter"
          aria-label="Filter GitLab issues by labels"
          placeholder="Labels"
          title="Separate labels with commas"
          :disabled="locked"
        />
        <input
          v-if="selectedProject"
          v-model.trim="assigneeFilterSearch"
          class="pipeline-catalogue__filter"
          aria-label="Search GitLab issue assignees"
          placeholder="Find assignee"
          :disabled="locked"
        />
        <button
          v-if="selectedProject"
          type="button"
          class="button button--ghost"
          :disabled="locked || !assigneeFilterSearch.trim()"
          @click="loadAssigneesForFilter"
        >
          Find assignee
        </button>
        <CustomSelect
          v-if="selectedProject && assigneeFilterOptions.length > 1"
          v-model="assigneeFilterId"
          aria-label="Filter GitLab issues by assignee"
          :options="assigneeFilterOptions"
          :disabled="locked"
        />
        <CustomSelect
          v-model="confidentialFilter"
          aria-label="GitLab issue confidentiality"
          :options="confidentialOptions"
          :disabled="locked"
        />
        <button class="button" type="submit" :disabled="locked || !searchAvailable">Search issues</button>
        <button
          v-if="!headerSearch && showCreate"
          class="button button--ghost"
          type="button"
          :disabled="locked"
          @click="beginCreate"
        >
          New issue
        </button>
      </form>
    </component>

    <p v-if="loadingProjects || loadingIssues || loadingDetail" class="git-card__hint" role="status">
      {{
        loadingDetail ? "Loading issue details…" : loadingIssues ? "Loading GitLab issues…" : "Loading GitLab projects…"
      }}
    </p>
    <p v-if="error && !createDraft && !editDraft" class="gitlab-issues__error" role="alert">{{ error }}</p>
    <p v-if="notice" class="git-card__hint" role="status">{{ notice }}</p>
    <p v-if="!headerSearch && !selectedProject && !error" class="git-card__hint">
      Choose a GitLab connection and find a project to browse its issues.
    </p>
    <p v-if="headerSearch && !searchAvailable && !error" class="git-card__hint">
      Enter issue keywords, a project reference or a GitLab URL.
    </p>
    <p v-if="projectsPartial" class="git-card__hint">
      GitLab returned a partial project list. Narrow the search to find other projects.
    </p>
    <p v-if="issuesPartial" class="git-card__hint">
      GitLab returned a partial issue list. Showing the available issues.
    </p>
    <p v-if="selectedProject && selectedProject.canWrite === false" class="git-card__hint">
      This GitLab connection has read-only access to the project. You can browse issue details and notes.
    </p>

    <section
      v-if="issues && !detail && !(headerSearch && createDraft)"
      class="gitlab-issues__results"
      aria-label="GitLab issue results"
    >
      <div class="gitlab-issues__summary">
        <strong v-if="selectedProject">{{ selectedProject.fullName }}</strong>
        <span>{{ issues.length }} {{ issues.length === 1 ? "issue" : "issues" }}</span>
        <a
          v-if="selectedProject && safeGitLabUrl(selectedProject.webUrl)"
          class="button button--ghost button--small"
          :href="safeGitLabUrl(selectedProject.webUrl)"
          target="_blank"
          rel="noopener noreferrer"
          title="Open this GitLab project in the browser"
          >Open project</a
        >
      </div>
      <p v-if="!issues.length" class="git-card__hint">
        No issues match these filters.
        <button
          v-if="headerSearch && showCreate && !createDraft"
          class="button button--ghost button--small"
          type="button"
          :disabled="writingIssue"
          @click="beginCreate"
        >
          Create a new issue
        </button>
      </p>
      <article
        v-for="issue in issues"
        :key="issue.id"
        class="git-card gitlab-issues__row"
        :class="{ 'gitlab-issues__row--selected': selectedIssue?.id === issue.id }"
      >
        <button
          type="button"
          class="gitlab-issues__title"
          :disabled="locked"
          :title="`Show details for ${issue.project} issue #${issue.iid}`"
          @click="loadDetail(issue)"
        >
          <strong>{{ issue.title }}</strong>
          <span class="gitlab-issues__state" :data-state="issue.state">{{
            issue.state === "opened" ? "Open" : "Closed"
          }}</span>
        </button>
        <p class="gitlab-issues__row-meta">
          {{ selectedProject ? "" : issue.project }}#{{ issue.iid }} · {{ issue.author || "Unknown author" }} ·
          {{ formatDate(issue.updatedAt) }}
        </p>
        <p v-if="issue.labels.length" class="gitlab-issues__row-meta">Labels · {{ issue.labels.join(", ") }}</p>
        <p v-if="issue.assignees.length" class="gitlab-issues__row-meta">
          Assigned to {{ issue.assignees.map((item) => item.name || item.username).join(", ") }}
        </p>
        <span v-if="issue.confidential" class="gitlab-issues__confidential">Confidential</span>
        <a
          v-if="safeGitLabUrl(issue.webUrl)"
          class="button button--ghost button--xs gitlab-issues__open"
          :href="safeGitLabUrl(issue.webUrl)"
          target="_blank"
          rel="noopener noreferrer"
          :title="`Open issue #${issue.iid} on GitLab`"
          @click.stop
          >Open</a
        >
      </article>
      <button
        v-if="nextPage"
        class="button button--ghost button--small"
        type="button"
        :disabled="locked"
        @click="searchIssues(nextPage)"
      >
        Load more issues
      </button>
    </section>

    <section
      v-if="createDraft"
      ref="createCard"
      class="git-card gitlab-issues__editor"
      aria-label="Create GitLab issue"
    >
      <h3>{{ headerSearch ? "New GitLab issue" : `New issue in ${selectedProject?.fullName}` }}</h3>
      <p class="gitlab-issues__meta">GitLab connection · {{ selectedConnection?.label || selectedConnection?.id }}</p>
      <form class="gitlab-issues__form" @submit.prevent="createIssue">
        <div v-if="headerSearch" class="gitlab-issues__field">
          <span>Project</span>
          <CustomSelect
            :model-value="String(createDraft.project?.id ?? '')"
            aria-label="Project for the new issue"
            :placeholder="loadingProjects ? 'Loading projects…' : 'Choose a project'"
            :options="createProjectOptions"
            :disabled="busy"
            @update:model-value="setCreateProject"
          />
        </div>
        <label
          ><span>Title</span
          ><input v-model.trim="createDraft.title" class="input" maxlength="256" required :disabled="busy"
        /></label>
        <label
          ><span>Description</span
          ><textarea
            v-model="createDraft.description"
            class="input textarea"
            rows="6"
            maxlength="40000"
            :disabled="busy"
          />
        </label>
        <label
          ><span>Labels, comma separated</span><input v-model="createDraft.labels" class="input" :disabled="busy"
        /></label>
        <div class="gitlab-issues__assignees">
          <label
            ><span>Find project members</span
            ><input v-model.trim="assigneeQuery" class="input" placeholder="Name or username" :disabled="locked"
          /></label>
          <button
            type="button"
            class="button button--ghost button--small"
            :disabled="locked || !assigneeQuery.trim()"
            @click="loadAssignees"
          >
            Find members
          </button>
          <p v-if="assigneesPartial" class="git-card__hint">GitLab returned a partial member list.</p>
          <label v-for="member in assignees" :key="member.id" class="check-label">
            <input
              :checked="createDraft.assigneeIds.includes(member.id)"
              type="checkbox"
              :disabled="busy"
              @change="toggleAssignee(createDraft, member.id, $event)"
            />
            {{ member.name }} · @{{ member.username }}
          </label>
        </div>
        <label class="check-label"
          ><input v-model="createDraft.confidential" type="checkbox" :disabled="busy" /> Confidential</label
        >
        <p v-if="createError || error" class="gitlab-issues__error" role="alert">{{ createError || error }}</p>
        <footer class="dialog__footer dialog__footer--end">
          <button type="button" class="button button--ghost" :disabled="busy" @click="cancelCreate">
            {{ createUncertain ? "Close" : "Cancel" }}
          </button>
          <button
            type="submit"
            class="button"
            :disabled="busy || createUncertain || !createDraft.project || !createDraft.title.trim()"
          >
            {{ busy ? "Creating…" : "Create issue" }}
          </button>
        </footer>
      </form>
    </section>

    <article v-if="detail" ref="detailCard" class="git-card gitlab-issues__detail" aria-label="GitLab issue detail">
      <header class="gitlab-issues__detail-header">
        <button type="button" class="button button--ghost button--small" :disabled="writingIssue" @click="closeDetail">
          Back to issues
        </button>
        <a
          v-if="safeGitLabUrl(detail.issue.webUrl)"
          class="button button--ghost button--small"
          :href="safeGitLabUrl(detail.issue.webUrl)"
          target="_blank"
          rel="noopener noreferrer"
          :title="`Open issue #${detail.issue.iid} on GitLab`"
          >Open on GitLab</a
        >
      </header>
      <h2 ref="detailTitle" tabindex="-1">{{ detail.issue.title }}</h2>
      <p class="gitlab-issues__meta">
        <span class="gitlab-issues__state" :data-state="detail.issue.state">{{
          detail.issue.state === "opened" ? "Open" : "Closed"
        }}</span>
        {{ detail.issue.project }}#{{ detail.issue.iid }} · Opened by {{ detail.issue.author || "Unknown author" }} ·
        Updated {{ formatDate(detail.issue.updatedAt) }}
      </p>
      <p class="gitlab-issues__meta">
        <span v-if="detail.issue.labels.length">Labels · {{ detail.issue.labels.join(", ") }}</span>
        <span v-if="detail.issue.assignees.length">
          {{ detail.issue.labels.length ? " · " : "" }}Assigned to
          {{ detail.issue.assignees.map((item) => item.name || item.username).join(", ") }}
        </span>
        <span v-if="detail.issue.confidential">
          {{ detail.issue.labels.length || detail.issue.assignees.length ? " · " : "" }}Confidential
        </span>
      </p>
      <section v-if="canManageWorkspaceLinks" class="gitlab-issues__workspace-links" aria-label="Linked workspaces">
        <h3>Development workspaces</h3>
        <p
          v-if="!linkedWorkspaces.length && !staleLinkedWorkspaces.length && !linkableWorkspaces.length"
          class="git-card__hint"
        >
          Create a Git workspace in this profile to link it to the issue.
        </p>
        <div v-for="workspace in linkedWorkspaces" :key="workspace.id" class="gitlab-issues__workspace-link">
          <button
            type="button"
            class="button button--ghost button--small"
            :disabled="writingIssue"
            :title="`Open workspace ${workspace.name}`"
            @click="store.activateWorkspace(workspace.id)"
          >
            {{ workspace.name }}
          </button>
          <button
            type="button"
            class="button button--ghost button--small"
            :disabled="writingIssue"
            :aria-label="`Unlink ${workspace.name}`"
            @click="unlinkWorkspace(workspace.id)"
          >
            Unlink
          </button>
        </div>
        <div
          v-for="workspace in staleLinkedWorkspaces"
          :key="`stale:${workspace.id}`"
          class="gitlab-issues__workspace-link"
        >
          <span class="git-card__hint">{{ workspace.name }} · saved for another GitLab host or account</span>
          <button
            type="button"
            class="button button--ghost button--small"
            :disabled="writingIssue"
            :aria-label="`Unlink saved issue from ${workspace.name}`"
            @click="unlinkWorkspace(workspace.id)"
          >
            Unlink saved link
          </button>
        </div>
        <form
          v-if="linkableWorkspaces.length"
          class="gitlab-issues__workspace-link-form"
          @submit.prevent="linkWorkspace"
        >
          <CustomSelect
            v-model="linkWorkspaceId"
            aria-label="Choose a development workspace to link"
            placeholder="Choose a workspace"
            :options="linkableWorkspaceOptions"
            :disabled="writingIssue"
          />
          <button type="submit" class="button button--ghost button--small" :disabled="writingIssue || !linkWorkspaceId">
            Link workspace
          </button>
        </form>
      </section>
      <MarkdownContent :text="detail.issue.description" />

      <div v-if="canStartDevelopment" class="gitlab-issues__actions">
        <button
          type="button"
          class="button"
          :disabled="writingIssue"
          title="Create a branch and workspace based on this GitLab issue"
          @click="store.openGitLabIssueDevelopment(detail.issue)"
        >
          Start development
        </button>
      </div>
      <div v-if="canEditIssue && detail.issue.permissions.edit && !editDraft" class="gitlab-issues__actions">
        <button type="button" class="button button--ghost button--small" :disabled="writingIssue" @click="beginEdit">
          Edit issue
        </button>
      </div>
      <form v-if="editDraft" class="gitlab-issues__form" @submit.prevent="saveEdit">
        <label v-if="detail.issue.permissions.edit"
          ><span>Title</span
          ><input v-model.trim="editDraft.title" class="input" maxlength="256" required :disabled="writingIssue"
        /></label>
        <label v-if="detail.issue.permissions.edit"
          ><span>Description</span
          ><textarea
            v-model="editDraft.description"
            class="input textarea"
            rows="6"
            maxlength="40000"
            :disabled="writingIssue"
          />
        </label>
        <label v-if="detail.issue.permissions.label"
          ><span>Labels, comma separated</span><input v-model="editDraft.labels" class="input" :disabled="writingIssue"
        /></label>
        <div v-if="detail.issue.permissions.assign" class="gitlab-issues__assignees">
          <label
            ><span>Find project members</span
            ><input v-model.trim="assigneeQuery" class="input" placeholder="Name or username" :disabled="locked"
          /></label>
          <button
            type="button"
            class="button button--ghost button--small"
            :disabled="locked || !assigneeQuery.trim()"
            @click="loadAssignees"
          >
            Find members
          </button>
          <p v-if="assigneesPartial" class="git-card__hint">GitLab returned a partial member list.</p>
          <label v-for="member in assignees" :key="member.id" class="check-label">
            <input
              :checked="editDraft.assigneeIds.includes(member.id)"
              type="checkbox"
              :disabled="writingIssue"
              @change="toggleAssignee(editDraft, member.id, $event)"
            />
            {{ member.name }} · @{{ member.username }}
          </label>
        </div>
        <label v-if="detail.issue.permissions.edit" class="check-label"
          ><input v-model="editDraft.confidential" type="checkbox" :disabled="writingIssue" /> Confidential</label
        >
        <p v-if="error" class="gitlab-issues__error" role="alert">{{ error }}</p>
        <footer class="dialog__footer dialog__footer--end">
          <button type="button" class="button button--ghost" :disabled="writingIssue" @click="editDraft = undefined">
            Cancel
          </button>
          <button type="submit" class="button" :disabled="writingIssue">{{ busy ? "Saving…" : "Save issue" }}</button>
        </footer>
      </form>

      <div
        v-if="canChangeIssueState && (detail.issue.permissions.close || detail.issue.permissions.reopen)"
        class="gitlab-issues__actions"
      >
        <button
          v-if="detail.issue.state === 'opened' && detail.issue.permissions.close"
          type="button"
          class="button button--ghost button--small"
          :disabled="writingIssue"
          @click="pendingState = 'close'"
        >
          Close issue…
        </button>
        <button
          v-if="detail.issue.state === 'closed' && detail.issue.permissions.reopen"
          type="button"
          class="button button--ghost button--small"
          :disabled="writingIssue"
          @click="pendingState = 'reopen'"
        >
          Reopen issue…
        </button>
      </div>
      <div v-if="pendingState" class="pipeline-catalogue__confirm">
        <p>
          {{ pendingState === "close" ? "Close" : "Reopen" }} {{ detail.issue.project }}#{{ detail.issue.iid }} on
          {{ selectedConnection?.label || selectedConnection?.id }}?
        </p>
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="writingIssue"
          @click="pendingState = undefined"
        >
          Cancel
        </button>
        <button type="button" class="button button--small" :disabled="writingIssue" @click="changeState">
          {{ busy ? "Saving…" : `Confirm ${pendingState}` }}
        </button>
      </div>

      <section class="gitlab-issues__notes" aria-label="Issue notes">
        <h3>Notes</h3>
        <p v-if="detail.notesPartial" class="git-card__hint">GitLab returned a partial notes list.</p>
        <article v-for="note in detail.notes" :key="note.id" class="gitlab-issues__note">
          <strong>{{ note.author || "Unknown author" }}</strong>
          <time :datetime="note.createdAt">{{ formatDate(note.createdAt) }}</time>
          <span v-if="note.internal" class="gitlab-issues__confidential">Internal note</span>
          <MarkdownContent :text="note.body" />
        </article>
        <form
          v-if="canComment && detail.issue.permissions.comment"
          class="gitlab-issues__form"
          @submit.prevent="postNote"
        >
          <label
            ><span>{{ noteInternal ? "Internal note" : "Comment" }}</span
            ><textarea
              v-model="noteBody"
              class="input textarea"
              rows="4"
              :maxlength="gitLabIssueCommentLimit"
              required
              :disabled="writingIssue"
            />
          </label>
          <GitLabIssueAttachmentUpload
            v-model="noteBody"
            :connection-id="detail.issue.connectionId"
            :scope-key="accountScope"
            :host-url="selectedConnection?.hostUrl || ''"
            :project-id="detail.issue.projectId"
            :project-path="detail.issue.project"
            :iid="detail.issue.iid"
            :expected-updated-at="detail.issue.updatedAt"
            :disabled="busy"
            @uploading="attachmentUploading = $event"
          />
          <label v-if="detail.issue.permissions.internalNote" class="check-label"
            ><input v-model="noteInternal" type="checkbox" :disabled="writingIssue" /> Internal note</label
          >
          <p v-if="noteBody.trim().length > gitLabIssueCommentLimit" class="gitlab-issues__error" role="alert">
            Shorten the note to {{ gitLabIssueCommentLimit }} characters before posting.
          </p>
          <button
            type="submit"
            class="button"
            :disabled="writingIssue || !noteBody.trim() || noteBody.trim().length > gitLabIssueCommentLimit"
          >
            {{ busy ? "Posting…" : "Add note" }}
          </button>
        </form>
      </section>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { z } from "zod";
import type {
  GitLabIssue,
  GitLabIssueDetail,
  GitLabIssueProject,
  GitLabIssueSearch,
  GitLabIssueWorkspaceLink,
  GitLabIssueWorkspaceUnlink,
} from "../../../electron/shared/gitlab-issues.js";
import {
  canLinkGitLabIssueToWorkspace,
  gitLabIssueCommentLimit,
  parseGitLabIssueTarget,
} from "../../../electron/shared/gitlab-issues.js";
import CustomSelect from "../common/CustomSelect.vue";
import MarkdownContent from "./azure/MarkdownContent.vue";
import GitLabIssueAttachmentUpload from "./GitLabIssueAttachmentUpload.vue";
import { useAppStore } from "../../stores/app.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { canStartProviderIssueDevelopment } from "../../lib/issue-development.js";
import { rlog } from "../../lib/renderer-log.js";
import { issueTitleFromQuery, mayHaveBeenCreated } from "../../lib/new-issue.js";
import { canRunRepositoryActions } from "../../lib/repository-actions.js";
import { isPeerWindow } from "../../window-backend.js";
import "./pipeline-catalogue.css";

type IssueApi = {
  listGitLabIssueProjects?: (input: {
    connectionId: string;
    search?: string;
  }) => Promise<{ projects: GitLabIssueProject[]; partial: boolean }>;
  listGitLabIssueAssignees?: (input: {
    connectionId: string;
    projectId: number;
    search?: string;
  }) => Promise<{ assignees: IssueAssignee[]; partial: boolean }>;
  searchGitLabIssues?: (
    input: GitLabIssueSearch,
  ) => Promise<{ issues: GitLabIssue[]; partial: boolean; nextPage?: number }>;
  getGitLabIssueDetail?: (input: {
    connectionId: string;
    projectId: number;
    iid: number;
  }) => Promise<GitLabIssueDetail>;
  createGitLabIssue?: (input: {
    connectionId: string;
    projectId: number;
    title: string;
    description?: string;
    labels?: string[];
    assigneeIds?: number[];
    confidential?: boolean;
  }) => Promise<{ issue: GitLabIssue; warning?: string }>;
  updateGitLabIssue?: (input: {
    connectionId: string;
    projectId: number;
    iid: number;
    expectedUpdatedAt: string;
    title?: string;
    description?: string;
    labels?: string[];
    assigneeIds?: number[];
    confidential?: boolean;
  }) => Promise<{ issue: GitLabIssue; warning?: string }>;
  commentGitLabIssue?: (input: {
    connectionId: string;
    projectId: number;
    iid: number;
    body: string;
    internal?: boolean;
  }) => Promise<{ issue: GitLabIssue }>;
  setGitLabIssueStatus?: (input: {
    connectionId: string;
    projectId: number;
    iid: number;
    expectedUpdatedAt: string;
    action: "close" | "reopen";
  }) => Promise<{ issue: GitLabIssue }>;
  linkGitLabIssueToWorkspace?: (input: GitLabIssueWorkspaceLink) => Promise<{ ok: true }>;
  unlinkGitLabIssueFromWorkspace?: (input: GitLabIssueWorkspaceUnlink) => Promise<{ ok: true }>;
  gitlabQuickFixListRepos?: (input: { connectionId: string; search?: string }) => Promise<unknown>;
  gitlabQuickFixCreate?: (input: unknown) => Promise<unknown>;
  isRemote?: boolean;
};
interface Connection {
  id: string;
  label?: string;
  enabled?: boolean;
  accessDenied?: boolean;
  connectionScopeRevision?: number;
  hostUrl?: string;
  currentUserId?: string;
  currentUserLogin?: string;
  projectFilters?: string[];
  tokenRef?: string;
}
interface IssueDraft {
  title: string;
  description: string;
  labels: string;
  assigneeIds: number[];
  confidential: boolean;
}
interface IssueAssignee {
  id: number;
  username: string;
  name: string;
}

const props = defineProps<{ connections: Connection[]; headerQuery?: string }>();
const headerSearch = computed(() => props.headerQuery !== undefined);
const headerFiltersOpen = ref(false);
const store = useAppStore();
const api = () => store.getApi() as unknown as IssueApi;
const localCommandApi = computed(() => !isPeerWindow() && !api().isRemote);
const availableConnections = computed(() =>
  props.connections.filter((connection) => connection.enabled !== false && connection.accessDenied !== true),
);
const connectionOptions = computed(() =>
  availableConnections.value.map((connection) => ({ value: connection.id, label: connection.label || connection.id })),
);
const connectionId = ref(connectionOptions.value[0]?.value || "");
const selectedConnection = computed(() =>
  availableConnections.value.find((connection) => connection.id === connectionId.value),
);
const accountScope = computed(() =>
  JSON.stringify([
    store.myActiveProfileId || "default",
    selectedConnection.value?.id,
    selectedConnection.value?.connectionScopeRevision,
    selectedConnection.value?.hostUrl,
    selectedConnection.value?.currentUserId,
    selectedConnection.value?.currentUserLogin,
    selectedConnection.value?.projectFilters,
    selectedConnection.value?.tokenRef,
  ]),
);
const projectSearch = ref("");
const projectSearchPrevious = ref("");
const projects = ref<GitLabIssueProject[]>([]);
const projectId = ref("");
const selectedProject = computed(() => projects.value.find((project) => String(project.id) === projectId.value));
const projectOptions = computed(() => [
  ...(headerSearch.value ? [{ value: "", label: "Any project" }] : []),
  ...projects.value.map((project) => ({
    value: String(project.id),
    label: `${project.fullName}${project.canWrite ? "" : " · read only"}`,
  })),
]);
const searchText = ref("");
const refFilter = ref("");
const stateFilter = ref<"opened" | "closed" | "all">(headerSearch.value ? "all" : "opened");
const labelsFilter = ref("");
const assigneeFilterSearch = ref("");
const assigneeFilterId = ref("");
const confidentialFilter = ref("");
const headerQuery = computed(() => props.headerQuery?.trim() || "");
const headerReference = computed(
  () =>
    /^(?:#?\d+$|https?:\/\/)/iu.test(headerQuery.value) ||
    Boolean(parseGitLabIssueTarget(headerQuery.value, selectedConnection.value?.hostUrl || "")),
);
const searchAvailable = computed(() =>
  Boolean(
    connectionId.value &&
    (selectedProject.value || (headerSearch.value && (headerReference.value || headerQuery.value.length >= 2))),
  ),
);
const stateOptions = [
  { value: "opened", label: "Open issues" },
  { value: "closed", label: "Closed issues" },
  { value: "all", label: "All issues" },
];
const confidentialOptions = [
  { value: "", label: "All confidentiality" },
  { value: "true", label: "Confidential" },
  { value: "false", label: "Not confidential" },
];
const projectsPartial = ref(false);
const issues = ref<GitLabIssue[]>();
const issuesPartial = ref(false);
const nextPage = ref<number>();
const detail = ref<GitLabIssueDetail>();
const detailCard = ref<HTMLElement>();
const detailTitle = ref<HTMLHeadingElement>();
const selectedIssue = ref<GitLabIssue>();
const loadingProjects = ref(false);
const loadingIssues = ref(false);
const loadingDetail = ref(false);
const loadingAssignees = ref(false);
const busy = ref(false);
const attachmentUploading = ref(false);
const writingIssue = computed(() => busy.value || attachmentUploading.value);
const locked = computed(
  () =>
    loadingProjects.value || loadingIssues.value || loadingDetail.value || loadingAssignees.value || writingIssue.value,
);
// The desktop and a paired phone may write; a browser and a paired desktop get no button that would be refused.
const canCreate = computed(
  () => Boolean(api().createGitLabIssue) && canRunRepositoryActions("mobileGitLabIssueCreate"),
);
const showCreate = computed(
  () =>
    canCreate.value &&
    Boolean(connectionId.value) &&
    (selectedProject.value ? selectedProject.value.canWrite : headerSearch.value),
);
const canEditIssue = computed(() => canRunRepositoryActions() && Boolean(api().updateGitLabIssue));
const canComment = computed(
  () =>
    Boolean(api().commentGitLabIssue) &&
    (localCommandApi.value || (store.isMobileSession() && store.payload?.meta?.capabilities?.mobileGitLabIssueNotes)),
);
const canChangeIssueState = computed(() => canRunRepositoryActions() && Boolean(api().setGitLabIssueStatus));
const profileWorkspaces = computed(() => {
  const profileId = store.myActiveProfileId || "default";
  return (store.payload?.appState?.workspaces || []).filter(
    (workspace) => (workspace.profileId || "default") === profileId,
  );
});
const issueWorkspaceRef = computed(
  () =>
    detail.value && {
      connectionId: detail.value.issue.connectionId,
      projectId: detail.value.issue.projectId,
      iid: detail.value.issue.iid,
    },
);
function normalizedOrigin(value?: string) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return "";
  }
}
const verifiedAccountIdentity = computed(() => {
  const connection = selectedConnection.value;
  if (connection?.currentUserId?.trim()) return `id:${connection.currentUserId.trim()}`;
  if (connection?.currentUserLogin?.trim()) return `login:${connection.currentUserLogin.trim().toLowerCase()}`;
  return "";
});
function workspaceIssueSource(workspace: (typeof profileWorkspaces.value)[number]) {
  return workspace.gitlabIssueSource || workspace.quickfix?.gitlabIssueSource;
}
const sameIssueReferenceWorkspaces = computed(() =>
  profileWorkspaces.value.filter((workspace) => {
    const source = workspaceIssueSource(workspace);
    const issueRef = issueWorkspaceRef.value;
    return Boolean(
      source &&
      issueRef &&
      source.connectionId === issueRef.connectionId &&
      source.projectId === issueRef.projectId &&
      source.iid === issueRef.iid,
    );
  }),
);
const linkedWorkspaces = computed(() =>
  sameIssueReferenceWorkspaces.value.filter((workspace) => {
    const source = workspaceIssueSource(workspace);
    const issue = detail.value?.issue;
    return Boolean(
      source &&
      issue &&
      selectedConnection.value &&
      verifiedAccountIdentity.value &&
      normalizedOrigin(source.origin) === normalizedOrigin(selectedConnection.value.hostUrl) &&
      source.projectPath === issue.project &&
      source.accountIdentity === verifiedAccountIdentity.value &&
      /^[a-f0-9]{64}$/u.test(source.accountFingerprint),
    );
  }),
);
const staleLinkedWorkspaces = computed(() =>
  sameIssueReferenceWorkspaces.value.filter(
    ({ id }) => !linkedWorkspaces.value.some((workspace) => workspace.id === id),
  ),
);
const linkableWorkspaces = computed(() =>
  profileWorkspaces.value.filter((workspace) => {
    if (!canLinkGitLabIssueToWorkspace(workspace)) return false;
    const source = workspaceIssueSource(workspace);
    return !source || linkedWorkspaces.value.some(({ id }) => id === workspace.id);
  }),
);
const linkableWorkspaceOptions = computed(() =>
  linkableWorkspaces.value.map((workspace) => ({ value: workspace.id, label: workspace.name })),
);
const linkWorkspaceId = ref("");
const canManageWorkspaceLinks = computed(
  () => localCommandApi.value && Boolean(api().linkGitLabIssueToWorkspace && api().unlinkGitLabIssueFromWorkspace),
);
const canStartDevelopment = computed(
  () =>
    Boolean(store.openGitLabIssueDevelopment) &&
    (localCommandApi.value || api().isRemote) &&
    canStartProviderIssueDevelopment("gitlab", store.getApi(), store.payload),
);
const error = ref("");
const notice = ref("");
const createDraft = ref<IssueDraft & { project?: GitLabIssueProject }>();
const createError = ref("");
const createCard = ref<HTMLElement>();
const createUncertain = ref(false);
const createProjectOptions = computed(() => {
  const chosen = createDraft.value?.project;
  const listed = projects.value.filter((project) => project.canWrite);
  return (chosen && !listed.some(({ id }) => id === chosen.id) ? [chosen, ...listed] : listed).map((project) => ({
    value: String(project.id),
    label: project.fullName,
  }));
});
const editDraft = ref<IssueDraft>();
const noteBody = ref("");
const noteInternal = ref(false);
const assigneeQuery = ref("");
const assignees = ref<IssueAssignee[]>([]);
const assigneesPartial = ref(false);
const recentFilterSchema = z.object({
  project: z.object({ id: z.number().int().positive(), path: z.string().min(1).max(500) }).optional(),
  state: z.enum(["opened", "closed", "all"]),
  labels: z.array(z.string().min(1).max(256)).max(20),
  assignee: z
    .object({ id: z.number().int().positive(), username: z.string().max(256), name: z.string().max(256) })
    .optional(),
  confidential: z.enum(["", "true", "false"]),
});
type RecentFilter = z.infer<typeof recentFilterSchema>;
const recentFilters = ref<RecentFilter[]>([]);
const restoredAssignee = ref<IssueAssignee>();
const assigneeFilterOptions = computed(() => [
  { value: "", label: "Any assignee" },
  ...(restoredAssignee.value && !assignees.value.some(({ id }) => id === restoredAssignee.value?.id)
    ? [restoredAssignee.value, ...assignees.value]
    : assignees.value
  ).map((member) => ({ value: String(member.id), label: `${member.name} · @${member.username}` })),
]);
const filterKey = computed(() => {
  const account = selectedConnection.value;
  const identity = account?.currentUserId || account?.currentUserLogin;
  if (!account?.hostUrl || !identity) return "";
  const scope = [
    store.myActiveProfileId || "default",
    account.id,
    account.hostUrl,
    identity,
    account.projectFilters ?? [],
  ];
  return `strideterm.gitlab-issue-filters.${encodeURIComponent(JSON.stringify(scope))}`;
});
const recentFilterOptions = computed(() => [
  { value: "", label: "Recent filters" },
  ...recentFilters.value.map((filter, index) => ({
    value: String(index),
    disabled: !headerSearch.value && !filter.project,
    label: [
      filter.project?.path,
      stateOptions.find((option) => option.value === filter.state)?.label,
      filter.labels.join(", "),
      filter.assignee && `@${filter.assignee.username}`,
      filter.confidential && confidentialOptions.find((option) => option.value === filter.confidential)?.label,
    ]
      .filter(Boolean)
      .join(" / "),
  })),
]);
const pendingState = ref<"close" | "reopen">();
let generation = 0;
let issueSearchRequest = 0;
let projectSearchRequest = 0;
let restoringFilters = false;
let changingAccount = false;
let headerTimer: ReturnType<typeof setTimeout> | undefined;

function readRecentFilters(key: string): RecentFilter[] {
  if (!key) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored.slice(0, 10).flatMap((value) => {
      const filter = recentFilterSchema.safeParse(value);
      return filter.success ? [filter.data] : [];
    });
  } catch {
    return [];
  }
}

function rememberFilters() {
  const key = filterKey.value;
  if (!key) return;
  const project = selectedProject.value;
  const assignee = [restoredAssignee.value, ...assignees.value].find(
    (item) => String(item?.id) === assigneeFilterId.value,
  );
  const filter = recentFilterSchema.safeParse({
    ...(project && { project: { id: project.id, path: project.fullName } }),
    state: stateFilter.value,
    labels: splitNames(labelsFilter.value),
    ...(assignee && { assignee }),
    confidential: confidentialFilter.value,
  });
  if (!filter.success) return;
  const identity = JSON.stringify(filter.data);
  const stored = readRecentFilters(key);
  recentFilters.value = [filter.data, ...stored.filter((entry) => JSON.stringify(entry) !== identity)].slice(0, 10);
  if (stored.length && JSON.stringify(stored[0]) === identity) return;
  try {
    localStorage.setItem(key, JSON.stringify(recentFilters.value));
  } catch (value) {
    error.value = report("saving recent filters failed", value);
  }
}

async function restoreRecentFilters(value: string | number) {
  if (typeof value !== "string") return;
  if (!/^\d+$/u.test(value) || locked.value) return;
  const filter = recentFilters.value[Number(value)];
  if (!filter) return;
  const scope = accountScope.value;
  restoringFilters = true;
  try {
    const project = filter.project;
    if (project) {
      if (!projects.value.some((item) => item.id === project.id && item.fullName === project.path)) {
        projectSearch.value = project.path;
        await loadProjects();
      }
      if (scope !== accountScope.value) return;
      if (!projects.value.some((item) => item.id === project.id && item.fullName === project.path)) {
        error.value ||= report(
          "restoring a recent filter failed",
          new Error("The project in this filter is no longer available."),
        );
        return;
      }
      projectId.value = String(project.id);
    } else projectId.value = "";
    stateFilter.value = filter.state;
    labelsFilter.value = filter.labels.join(", ");
    confidentialFilter.value = filter.confidential;
    restoredAssignee.value = filter.assignee;
    assigneeFilterId.value = filter.assignee ? String(filter.assignee.id) : "";
    await searchIssues();
  } finally {
    restoringFilters = false;
  }
}

watch(
  filterKey,
  (key) => {
    recentFilters.value = readRecentFilters(key);
  },
  { immediate: true },
);

function searchFromHeader() {
  if (headerTimer) clearTimeout(headerTimer);
  if (headerSearch.value && !writingIssue.value) return searchIssues(undefined, true);
}
defineExpose({ searchFromHeader, busy: writingIssue });

watch(
  connectionOptions,
  (options) => {
    if (!options.some((option) => option.value === connectionId.value)) connectionId.value = options[0]?.value || "";
  },
  { immediate: true },
);
watch(
  accountScope,
  () => {
    changingAccount = true;
    attachmentUploading.value = false;
    projects.value = [];
    projectId.value = "";
    projectsPartial.value = false;
    projectSearch.value = "";
    searchText.value = "";
    refFilter.value = "";
    labelsFilter.value = "";
    stateFilter.value = headerSearch.value ? "all" : "opened";
    confidentialFilter.value = "";
    clearProject();
    changingAccount = false;
    if (connectionId.value && (!headerSearch.value || headerFiltersOpen.value)) void loadProjects(true);
    if (headerSearch.value && searchAvailable.value) void searchFromHeader();
  },
  { flush: "sync" },
);
watch(
  projectSearch,
  () => {
    if (projectSearch.value === projectSearchPrevious.value) return;
    projects.value = [];
    projectId.value = "";
    clearProject();
  },
  { flush: "sync" },
);
watch(
  projectId,
  () => {
    clearProject();
    if (!restoringFilters && !changingAccount && searchAvailable.value) void searchIssues();
  },
  { flush: "sync" },
);
watch(
  [searchText, refFilter, stateFilter, labelsFilter, assigneeFilterId, confidentialFilter, headerQuery],
  () => {
    generation++;
    issues.value = undefined;
    nextPage.value = undefined;
    selectedIssue.value = undefined;
    detail.value = undefined;
    if (!headerSearch.value) createDraft.value = undefined;
    editDraft.value = undefined;
    pendingState.value = undefined;
  },
  { flush: "sync" },
);
watch(assigneeFilterId, (id) => {
  if (!id) restoredAssignee.value = undefined;
  else
    restoredAssignee.value = assignees.value.find((assignee) => String(assignee.id) === id) || restoredAssignee.value;
});
watch(
  headerQuery,
  () => {
    if (headerTimer) clearTimeout(headerTimer);
    if (headerSearch.value && searchAvailable.value) headerTimer = setTimeout(searchFromHeader, 650);
  },
  { immediate: true },
);
onMounted(() => {
  if (!headerSearch.value && connectionId.value) void loadProjects();
});
onBeforeUnmount(() => {
  generation++;
  projectSearchRequest++;
  if (headerTimer) clearTimeout(headerTimer);
});

function clearProject() {
  generation++;
  issues.value = undefined;
  issuesPartial.value = false;
  nextPage.value = undefined;
  selectedIssue.value = undefined;
  detail.value = undefined;
  // A draft belongs to its account; in the central search it outlives a change of filters.
  if (!headerSearch.value || changingAccount) createDraft.value = undefined;
  editDraft.value = undefined;
  pendingState.value = undefined;
  noteBody.value = "";
  assignees.value = [];
  restoredAssignee.value = undefined;
  assigneeFilterId.value = "";
  assigneeFilterSearch.value = "";
  assigneesPartial.value = false;
  assigneeQuery.value = "";
  notice.value = "";
  error.value = "";
}
function report(context: string, value: unknown): string {
  const message = userFacingMessage(value);
  rlog("error", `GitLab issues: ${context}`, { error: message });
  return message;
}
async function toggleHeaderFilters(event: Event) {
  if (!headerSearch.value || !(event.target instanceof HTMLDetailsElement)) return;
  headerFiltersOpen.value = event.target.open;
  if (headerFiltersOpen.value && !projects.value.length && !loadingProjects.value) await loadProjects(true);
}
async function loadProjects(force = false) {
  if (!connectionId.value || (!force && locked.value) || !api().listGitLabIssueProjects) return;
  loadingProjects.value = true;
  error.value = "";
  const search = projectSearch.value;
  projectSearchPrevious.value = search;
  const request = ++projectSearchRequest;
  const scope = accountScope.value;
  try {
    const result = await api().listGitLabIssueProjects!({
      connectionId: connectionId.value,
      ...(search ? { search } : {}),
    });
    if (request !== projectSearchRequest || search !== projectSearch.value || scope !== accountScope.value) return;
    projects.value = result.projects;
    projectsPartial.value = result.partial;
    if (!projects.value.some((project) => String(project.id) === projectId.value)) projectId.value = "";
  } catch (value) {
    if (request === projectSearchRequest && scope === accountScope.value)
      error.value = report("project list failed", value);
  } finally {
    if (request === projectSearchRequest) loadingProjects.value = false;
  }
}
async function searchIssues(page?: number, force = false) {
  const project = selectedProject.value;
  const connection = selectedConnection.value;
  if (!searchAvailable.value || !connection || (locked.value && !force) || !api().searchGitLabIssues) return;
  const search = headerSearch.value ? (headerReference.value ? "" : headerQuery.value) : searchText.value;
  const issueRef = headerSearch.value ? (headerReference.value ? headerQuery.value : "") : refFilter.value;
  if (!page) {
    selectedIssue.value = undefined;
    detail.value = undefined;
    if (!headerSearch.value) createDraft.value = undefined;
    notice.value = "";
  }
  loadingIssues.value = true;
  error.value = "";
  const requestGeneration = generation;
  const request = ++issueSearchRequest;
  const scope = accountScope.value;
  try {
    const payload: GitLabIssueSearch = {
      connectionId: connection.id,
      ...(project && { projectId: project.id }),
      ...(search ? { search } : {}),
      ...(issueRef ? { ref: issueRef } : {}),
      ...(stateFilter.value ? { state: stateFilter.value } : {}),
      ...(labelsFilter.value ? { labels: splitNames(labelsFilter.value) } : {}),
      ...(assigneeFilterId.value ? { assigneeId: Number(assigneeFilterId.value) } : {}),
      ...(confidentialFilter.value ? { confidential: confidentialFilter.value === "true" } : {}),
      ...(page ? { page } : {}),
    };
    const result = await api().searchGitLabIssues!(payload);
    if (request !== issueSearchRequest || requestGeneration !== generation || scope !== accountScope.value) return;
    issues.value = page
      ? [...new Map([...(issues.value || []), ...result.issues].map((issue) => [issue.id, issue])).values()]
      : result.issues;
    issuesPartial.value = result.partial;
    nextPage.value = result.nextPage;
    if (!page) rememberFilters();
  } catch (value) {
    if (request === issueSearchRequest && requestGeneration === generation)
      error.value = report("issue search failed", value);
  } finally {
    if (request === issueSearchRequest) loadingIssues.value = false;
  }
}
async function loadDetail(issue: GitLabIssue, force = false) {
  const connection = selectedConnection.value;
  if (!connection || issue.connectionId !== connection.id || (locked.value && !force) || !api().getGitLabIssueDetail)
    return;
  generation++;
  const requestGeneration = generation;
  if (selectedIssue.value?.id !== issue.id) {
    noteBody.value = "";
    noteInternal.value = false;
  }
  selectedIssue.value = issue;
  detail.value = undefined;
  editDraft.value = undefined;
  pendingState.value = undefined;
  loadingDetail.value = true;
  error.value = "";
  try {
    const result = await api().getGitLabIssueDetail!({
      connectionId: connection.id,
      projectId: issue.projectId,
      iid: issue.iid,
    });
    if (requestGeneration !== generation) return;
    if (
      result.issue.id !== issue.id ||
      result.issue.iid !== issue.iid ||
      result.issue.projectId !== issue.projectId ||
      result.issue.connectionId !== connection.id
    ) {
      throw new Error("GitLab returned a different issue than the one selected.");
    }
    detail.value = result;
    selectedIssue.value = result.issue;
    if (!force) {
      await nextTick();
      detailTitle.value?.focus({ preventScroll: true });
      detailCard.value?.scrollIntoView?.({ block: "start" });
    }
  } catch (value) {
    if (requestGeneration === generation) error.value = report("issue detail failed", value);
  } finally {
    loadingDetail.value = false;
  }
}
function closeDetail() {
  if (writingIssue.value) return;
  selectedIssue.value = undefined;
  detail.value = undefined;
  editDraft.value = undefined;
  pendingState.value = undefined;
}
async function linkWorkspace() {
  const issue = detail.value?.issue;
  const workspaceId = linkWorkspaceId.value;
  if (!issue || !workspaceId || writingIssue.value || !api().linkGitLabIssueToWorkspace) return;
  busy.value = true;
  error.value = "";
  try {
    await api().linkGitLabIssueToWorkspace!({
      workspaceId,
      connectionId: issue.connectionId,
      projectId: issue.projectId,
      iid: issue.iid,
      expectedUpdatedAt: issue.updatedAt,
    });
    linkWorkspaceId.value = "";
    notice.value = "Issue linked to the workspace.";
  } catch (value) {
    error.value = report("linking the issue to a workspace failed", value);
  } finally {
    busy.value = false;
  }
}
async function unlinkWorkspace(workspaceId: string) {
  const issue = detail.value?.issue;
  const workspace = profileWorkspaces.value.find((item) => item.id === workspaceId);
  const source = workspace && workspaceIssueSource(workspace);
  if (!issue || !source || writingIssue.value || !api().unlinkGitLabIssueFromWorkspace) return;
  busy.value = true;
  error.value = "";
  try {
    await api().unlinkGitLabIssueFromWorkspace!({
      workspaceId,
      connectionId: issue.connectionId,
      projectId: issue.projectId,
      iid: issue.iid,
      expectedSource: {
        origin: source.origin,
        projectPath: source.projectPath,
        accountIdentity: source.accountIdentity,
        accountFingerprint: source.accountFingerprint,
      },
    });
    notice.value = "Issue unlinked from the workspace.";
  } catch (value) {
    error.value = report("unlinking the issue from a workspace failed", value);
  } finally {
    busy.value = false;
  }
}
/** The project the user most likely means: the active workspace's, or the only one there is. */
function knownProject(): GitLabIssueProject | undefined {
  const writable = projects.value.filter((project) => project.canWrite);
  const workspace = profileWorkspaces.value.find((item) => item.id === store.activeWorkspace?.id);
  const source = workspace && workspaceIssueSource(workspace);
  const review = workspace?.review;
  const active = writable.find((project) =>
    source?.connectionId === connectionId.value
      ? project.id === source.projectId
      : review?.provider === "gitlab" &&
        review.connectionId === connectionId.value &&
        project.fullName === review.repository?.fullName,
  );
  const only = writable.length === 1 && !projectsPartial.value ? writable[0] : undefined;
  return active || only;
}
async function beginCreate() {
  if (!showCreate.value) return;
  // A pending header search would discard the form.
  if (headerTimer) clearTimeout(headerTimer);
  editDraft.value = undefined;
  error.value = "";
  createError.value = "";
  createUncertain.value = false;
  assignees.value = [];
  assigneeQuery.value = "";
  createDraft.value = {
    project: selectedProject.value,
    title: headerSearch.value ? issueTitleFromQuery(headerQuery.value) : "",
    description: "",
    labels: "",
    assigneeIds: [],
    confidential: false,
  };
  const draft = createDraft.value;
  if (headerSearch.value && !projects.value.length) await loadProjects(true);
  if (createDraft.value !== draft) return;
  // `createDraft.value` is the reactive proxy of `draft`.
  createDraft.value.project ??= knownProject();
  await nextTick();
  createCard.value?.scrollIntoView?.({ block: "nearest" });
}
function setCreateProject(value: string | number) {
  if (!createDraft.value) return;
  createDraft.value.project = projects.value.find((project) => String(project.id) === String(value));
  createDraft.value.assigneeIds = [];
  assignees.value = [];
}
function cancelCreate() {
  createDraft.value = undefined;
  createError.value = "";
  error.value = "";
  if (headerSearch.value && !issues.value) void searchFromHeader();
}
function beginEdit() {
  if (
    !detail.value?.issue.permissions.edit &&
    !detail.value?.issue.permissions.label &&
    !detail.value?.issue.permissions.assign
  )
    return;
  const issue = detail.value.issue;
  editDraft.value = {
    title: issue.title,
    description: issue.description,
    labels: issue.labels.join(", "),
    assigneeIds: issue.assignees.map((item) => item.id),
    confidential: issue.confidential,
  };
}
function splitNames(value: string): string[] {
  return [
    ...new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ].slice(0, 20);
}
function toggleAssignee(draft: IssueDraft, id: number, event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  draft.assigneeIds = checked
    ? [...new Set([...draft.assigneeIds, id])].slice(0, 20)
    : draft.assigneeIds.filter((current) => current !== id);
}
function loadAssigneesForFilter() {
  assigneeQuery.value = assigneeFilterSearch.value;
  void loadAssignees();
}
async function loadAssignees() {
  const projectId = detail.value?.issue.projectId ?? createDraft.value?.project?.id ?? selectedProject.value?.id;
  const connection = selectedConnection.value;
  if (
    !projectId ||
    !connection ||
    !assigneeQuery.value.trim() ||
    loadingAssignees.value ||
    !api().listGitLabIssueAssignees
  )
    return;
  loadingAssignees.value = true;
  error.value = "";
  const requestGeneration = generation;
  const scope = accountScope.value;
  try {
    const result = await api().listGitLabIssueAssignees!({
      connectionId: connection.id,
      projectId,
      search: assigneeQuery.value.trim(),
    });
    if (requestGeneration !== generation || scope !== accountScope.value) return;
    assignees.value = result.assignees;
    assigneesPartial.value = result.partial;
  } catch (value) {
    if (requestGeneration === generation) error.value = report("member search failed", value);
  } finally {
    loadingAssignees.value = false;
  }
}
async function createIssue() {
  const connection = selectedConnection.value;
  const draft = createDraft.value;
  const project = draft?.project;
  if (!project?.canWrite || !connection || !draft || !canCreate.value || busy.value || createUncertain.value) return;
  busy.value = true;
  error.value = "";
  createError.value = "";
  notice.value = "";
  try {
    const result = await api().createGitLabIssue!({
      connectionId: connection.id,
      projectId: project.id,
      title: draft.title,
      description: draft.description,
      labels: splitNames(draft.labels),
      assigneeIds: draft.assigneeIds,
      confidential: draft.confidential,
    });
    createDraft.value = undefined;
    await searchIssues(undefined, true);
    await loadDetail(result.issue, true);
    // Set last: a new search clears the notice.
    notice.value = result.warning || `Created ${project.fullName}#${result.issue.iid}.`;
  } catch (value) {
    const message = report("issue creation failed", value);
    createUncertain.value = mayHaveBeenCreated(value);
    createError.value =
      createUncertain.value && !message.includes("may have accepted")
        ? `${message} The issue may have been created. Check ${project.fullName} on GitLab before creating another.`
        : message;
    void revealFailure();
  } finally {
    busy.value = false;
  }
}
async function saveEdit() {
  const connection = selectedConnection.value;
  const issue = detail.value?.issue;
  const draft = editDraft.value;
  if (!connection || !issue || !draft || writingIssue.value || !api().updateGitLabIssue) return;
  busy.value = true;
  error.value = "";
  try {
    const result = await api().updateGitLabIssue!({
      connectionId: connection.id,
      projectId: issue.projectId,
      iid: issue.iid,
      expectedUpdatedAt: issue.updatedAt,
      ...(issue.permissions.edit
        ? { title: draft.title, description: draft.description, confidential: draft.confidential }
        : {}),
      ...(issue.permissions.label ? { labels: splitNames(draft.labels) } : {}),
      ...(issue.permissions.assign ? { assigneeIds: draft.assigneeIds } : {}),
    });
    editDraft.value = undefined;
    await searchIssues(undefined, true);
    await loadDetail(result.issue, true);
    notice.value = result.warning || "Issue updated.";
  } catch (value) {
    error.value = reportChange("issue update failed", value);
  } finally {
    busy.value = false;
  }
}
async function postNote() {
  const connection = selectedConnection.value;
  const issue = detail.value?.issue;
  const body = noteBody.value.trim();
  if (
    !connection ||
    !issue ||
    !body ||
    body.length > gitLabIssueCommentLimit ||
    writingIssue.value ||
    !canComment.value
  )
    return;
  busy.value = true;
  error.value = "";
  try {
    await api().commentGitLabIssue!({
      connectionId: connection.id,
      projectId: issue.projectId,
      iid: issue.iid,
      body,
      internal: noteInternal.value,
    });
    noteBody.value = "";
    noteInternal.value = false;
    await loadDetail(issue, true);
    notice.value = "Note added.";
  } catch (value) {
    error.value = report("note post failed", value);
  } finally {
    busy.value = false;
  }
}
async function changeState() {
  const connection = selectedConnection.value;
  const issue = detail.value?.issue;
  const action = pendingState.value;
  if (!connection || !issue || !action || writingIssue.value || !api().setGitLabIssueStatus) return;
  busy.value = true;
  error.value = "";
  try {
    const result = await api().setGitLabIssueStatus!({
      connectionId: connection.id,
      projectId: issue.projectId,
      iid: issue.iid,
      expectedUpdatedAt: issue.updatedAt,
      action,
    });
    pendingState.value = undefined;
    await searchIssues(undefined, true);
    await loadDetail(result.issue, true);
    notice.value = `Issue ${action === "close" ? "closed" : "reopened"}.`;
  } catch (value) {
    error.value = reportChange(`issue ${action} failed`, value);
    // The outcome is unknown: do not leave the confirmation open for a blind retry.
    if (mayHaveBeenCreated(value)) pendingState.value = undefined;
  } finally {
    busy.value = false;
  }
}
const paneRoot = ref<HTMLElement>();
/** The failure, and the buttons under it in a form, must be on screen also on a short phone view. */
async function revealFailure() {
  await nextTick();
  const line = paneRoot.value?.querySelector(".gitlab-issues__error");
  (line?.nextElementSibling?.matches("footer") ? line.nextElementSibling : line)?.scrollIntoView?.({
    block: "nearest",
  });
}
/** Logs a failed edit or state change; a lost answer must not read as "nothing happened". */
function reportChange(context: string, cause: unknown): string {
  const message = report(context, cause);
  // An earlier "Issue updated." must not stand next to this failure.
  notice.value = "";
  void revealFailure();
  return mayHaveBeenCreated(cause)
    ? "The change may have reached GitLab. Refresh the issue and check it before trying again."
    : message;
}
function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString();
}
function safeGitLabUrl(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const base = new URL(selectedConnection.value?.hostUrl || "");
    const target = new URL(value);
    const prefix = base.pathname.replace(/\/+$/u, "");
    if (
      !["http:", "https:"].includes(target.protocol) ||
      target.origin !== base.origin ||
      target.username ||
      target.password ||
      (prefix && target.pathname !== prefix && !target.pathname.startsWith(`${prefix}/`))
    )
      return "";
    return target.href;
  } catch {
    return "";
  }
}
</script>

<style scoped>
.gitlab-issues {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 10px 12px;
}
.gitlab-issues__new {
  display: flex;
  justify-content: flex-end;
}
.gitlab-issues__filters form + form {
  margin-top: 10px;
}
.gitlab-issues__summary,
.gitlab-issues__detail-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gitlab-issues__summary {
  color: var(--text-muted);
  font-size: 12px;
}
.gitlab-issues__summary strong {
  color: var(--text);
}
.gitlab-issues__summary .button,
.gitlab-issues__detail-header a {
  margin-left: auto;
}
.gitlab-issues__row {
  position: relative;
  min-width: 0;
  padding: 9px 84px 9px 10px;
}
.gitlab-issues__row--selected {
  border-color: var(--accent);
}
.gitlab-issues__title {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  border: 0;
  padding: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.gitlab-issues__title strong {
  min-width: 0;
  overflow-wrap: anywhere;
}
.gitlab-issues__title:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.gitlab-issues__state,
.gitlab-issues__confidential {
  flex: 0 0 auto;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 1px 6px;
  color: var(--text-muted);
  font-size: 11px;
  white-space: nowrap;
}
.gitlab-issues__state[data-state="opened"] {
  color: var(--success);
}
.gitlab-issues__row-meta,
.gitlab-issues__meta {
  margin: 4px 0 0;
  color: var(--text-muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.gitlab-issues__open {
  position: absolute;
  top: 8px;
  right: 8px;
}
.gitlab-issues__detail h2,
.gitlab-issues__detail h3 {
  overflow-wrap: anywhere;
}
.gitlab-issues__actions,
.gitlab-issues__detail-header {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 10px 0;
}
.gitlab-issues__form {
  display: grid;
  gap: 10px;
  min-width: 0;
  margin-top: 10px;
}
.gitlab-issues__form > label:not(.check-label),
.gitlab-issues__field {
  display: grid;
  gap: 4px;
  min-width: 0;
  color: var(--text-muted);
  font-size: 12px;
}
/* Reads like the captions of the labels around it. */
.gitlab-issues__field > span {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.gitlab-issues__form .input {
  width: 100%;
  min-width: 0;
}
.gitlab-issues__assignees {
  display: grid;
  gap: 8px;
  justify-items: start;
  min-width: 0;
}
.gitlab-issues__assignees > label:not(.check-label) {
  display: grid;
  gap: 4px;
  justify-self: stretch;
}
.gitlab-issues__notes {
  margin-top: 12px;
  border-top: 1px solid var(--border);
}
.gitlab-issues__note {
  display: grid;
  grid-template-columns: minmax(0, auto) auto 1fr;
  align-items: baseline;
  gap: 6px 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
}
.gitlab-issues__note time {
  color: var(--text-muted);
  font-size: 11px;
}
.gitlab-issues__note .markdown-content {
  grid-column: 1 / -1;
  min-width: 0;
}
.gitlab-issues__error {
  padding: 8px 10px;
  border: 1px solid var(--danger);
  border-radius: var(--radius, 6px);
  color: var(--danger);
  overflow-wrap: anywhere;
}
/* 16px keeps iOS from zooming into the focused field. */
@media (max-width: 768px), (max-height: 500px) {
  .gitlab-issues__editor .input {
    font-size: 16px;
  }
}
@media (max-width: 560px) {
  .gitlab-issues__row {
    padding-right: 10px;
  }
  .gitlab-issues__open {
    position: static;
    display: inline-flex;
    margin-top: 6px;
  }
  .gitlab-issues__note {
    grid-template-columns: minmax(0, 1fr) auto;
  }
}
</style>
