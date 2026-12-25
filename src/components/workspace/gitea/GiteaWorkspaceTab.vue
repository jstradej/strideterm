<template>
  <div class="gitea-workspace">
    <div class="gitea-workspace__filters" role="search">
      <label>
        <span>Connection</span>
        <CustomSelect
          :model-value="connectionId"
          aria-label="Connection"
          :disabled="Boolean(editMode) || busy"
          placeholder="Choose connection"
          :options="enabledConnections.map((entry) => ({ value: entry.id, label: entry.label }))"
          @update:model-value="connectionId = String($event ?? '')"
        />
      </label>
      <label>
        <span>Repository</span>
        <CustomSelect
          :model-value="repository"
          aria-label="Repository"
          :disabled="!connectionId || repositoryLoading || Boolean(editMode) || busy"
          :placeholder="requiresRepository ? 'Choose repository' : 'All repositories'"
          :options="[
            { value: '', label: requiresRepository ? 'Choose repository' : 'All repositories' },
            ...repositories.map((entry) => ({ value: entry.fullName, label: entry.fullName })),
          ]"
          @update:model-value="repository = String($event ?? '')"
        />
      </label>
      <button
        v-if="mode === 'actions' && repository"
        type="button"
        class="button button--ghost gitea-workspace__refresh-actions"
        :disabled="!actionsPanel || actionsPanel.busy"
        @click="actionsPanel?.load()"
      >
        Refresh Actions
      </button>
      <template v-if="searchMode">
        <label v-if="mode !== 'closed'">
          <span>State</span>
          <CustomSelect
            :model-value="state"
            aria-label="State"
            :options="issueStates"
            @update:model-value="chooseState"
          />
        </label>
        <label v-if="mode === 'issues'">
          <span>Filter</span>
          <CustomSelect
            :model-value="issueFilter"
            aria-label="Issue filter"
            :options="issueFilters"
            @update:model-value="issueFilter = String($event ?? '')"
          />
        </label>
        <form class="gitea-workspace__search" @submit.prevent="loadItems">
          <label><span>Search</span><input v-model.trim="query" class="input" type="search" maxlength="255" /></label>
          <template v-if="mode === 'issues'">
            <label
              ><span>Labels</span
              ><input
                v-model.trim="issueLabels"
                class="input"
                type="search"
                maxlength="255"
                placeholder="Comma-separated names"
              />
            </label>
            <label v-if="repository && !milestoneOptionsFailed">
              <span>Milestone</span>
              <CustomSelect
                :model-value="issueMilestones || null"
                aria-label="Milestone filter"
                placeholder="All milestones"
                :disabled="milestonesLoading"
                :options="[
                  { value: '', label: 'All milestones' },
                  ...milestones.map((entry) => ({ value: String(entry.id), label: entry.title })),
                ]"
                @update:model-value="issueMilestones = String($event ?? '')"
              />
            </label>
            <label v-else
              ><span>Milestone</span
              ><input
                v-model.trim="issueMilestones"
                class="input"
                type="search"
                maxlength="255"
                placeholder="Name or ID"
              />
            </label>
            <label
              ><span>Author</span><input v-model.trim="issueAuthor" class="input" type="search" maxlength="255" />
            </label>
            <label :title="repository ? '' : 'Choose a repository to filter by a specific assignee.'">
              <span>Assignee{{ repository ? "" : " (choose repository first)" }}</span>
              <input v-model.trim="issueAssignee" class="input" type="search" maxlength="255" :disabled="!repository" />
            </label>
            <button type="button" class="button button--ghost" :disabled="busy" @click="clearIssueFilters">
              Clear filters
            </button>
          </template>
          <button type="submit" class="button button--ghost" :disabled="busy || !connectionId">Search</button>
        </form>
      </template>
    </div>
    <p v-if="requiresRepository && !repository" class="git-card__hint">Choose a repository to continue.</p>
    <GiteaActionsPanel
      v-else-if="mode === 'actions'"
      ref="actionsPanel"
      :connection-id="connectionId"
      :repository="repository"
      embedded
    />
    <template v-else-if="mode === 'projects'">
      <p v-if="busy && !projects" role="status">Loading Gitea projects…</p>
      <template v-else-if="projects">
        <div class="gitea-workspace__project-toolbar">
          <button type="button" class="button button--ghost" @click="openExternal(projects.webUrl)">
            Open projects on Gitea
          </button>
          <label v-if="projects.available && projects.items?.length" class="gitea-workspace__project-select">
            <span>Project</span>
            <CustomSelect
              :model-value="projectId || null"
              aria-label="Project"
              placeholder="Choose project"
              :disabled="busy"
              :options="projects.items?.map((entry) => ({ value: entry.id, label: entry.title })) || []"
              @update:model-value="projectId = Number($event ?? 0)"
            />
          </label>
        </div>
        <p v-if="projects.disabled">Projects are disabled in this repository.</p>
        <p v-else-if="!projects.available">This server does not expose a Projects API for the repository.</p>
        <p v-else-if="!projects.items?.length">No open projects.</p>
        <template v-else>
          <p v-if="board?.partial" role="status">Showing a partial project board.</p>
          <div v-if="board" class="gitea-workspace__board">
            <section v-for="column in board.columns" :key="column.id" class="git-card gitea-workspace__column">
              <header class="gitea-workspace__column-header">
                <span class="gitea-workspace__column-dot" aria-hidden="true" />
                <h3>{{ column.title }}</h3>
                <span class="gitea-workspace__column-count">{{ column.items.length }}</span>
              </header>
              <div class="gitea-workspace__column-items">
                <div v-for="item in column.items" :key="item.id" class="gitea-workspace__row">
                  <button type="button" class="button button--ghost" @click="openBoardItem(item)">
                    #{{ item.number }} {{ item.title }}
                  </button>
                  <CustomSelect
                    :model-value="column.id"
                    :disabled="busy"
                    :aria-label="`Move #${item.number} to column`"
                    :options="board.columns.map((entry) => ({ value: entry.id, label: entry.title }))"
                    @update:model-value="moveIssue(item.number, Number($event))"
                  />
                </div>
              </div>
            </section>
          </div>
        </template>
      </template>
    </template>
    <template v-else>
      <div v-if="mode === 'issues' && repository" class="docker-card__actions">
        <button type="button" class="button" :disabled="busy" @click="startIssue">New issue</button>
      </div>
      <form v-if="editMode" class="git-card gitea-workspace__editor" @submit.prevent="saveIssue">
        <h3>{{ editMode === "new" ? "New Gitea issue" : "Edit issue" }}</h3>
        <label
          ><span>Title</span
          ><input v-model.trim="title" class="input" required maxlength="255" :disabled="Boolean(createdIssue)"
        /></label>
        <label
          ><span>Description</span
          ><textarea v-model="body" class="input" rows="4" maxlength="65536" :disabled="Boolean(createdIssue)" />
        </label>
        <label
          ><span>Assignees</span
          ><input
            v-model.trim="assignees"
            class="input"
            placeholder="Comma-separated usernames"
            :disabled="Boolean(createdIssue)"
        /></label>
        <template v-if="editMode === 'new'">
          <label
            ><span>Attachments</span
            ><input type="file" multiple :disabled="busy || Boolean(createdIssue)" @change="queueCreateAttachments"
          /></label>
          <ul v-if="visibleAttachmentUploads.length" class="gitea-workspace__uploads" aria-label="Issue attachments">
            <li v-for="upload in visibleAttachmentUploads" :key="upload.id">
              <span
                >{{ upload.file.name }} · {{ upload.status
                }}<template v-if="upload.error">: {{ upload.error }}</template></span
              >
              <button
                v-if="upload.status === 'failed' && createdIssue && !upload.invalid && !upload.needsReconcile"
                type="button"
                class="button button--ghost"
                :disabled="busy"
                :aria-label="`Retry ${upload.file.name}`"
                @click="retryAttachment(upload.id)"
              >
                Retry
              </button>
              <button
                v-if="upload.needsReconcile"
                type="button"
                class="button button--ghost"
                :disabled="busy"
                :aria-label="`Check ${upload.file.name} upload`"
                @click="checkAttachmentUpload(upload.id)"
              >
                Check upload
              </button>
              <button
                v-else-if="upload.invalid"
                type="button"
                class="button button--ghost"
                :aria-label="`Remove ${upload.file.name}`"
                @click="removeAttachment(upload.id)"
              >
                Remove
              </button>
            </li>
          </ul>
          <p v-if="createdIssue" role="status">
            Issue #{{ createdIssue.issue.number }} was created. Retry any failed attachments or open the issue.
          </p>
        </template>
        <div class="docker-card__actions">
          <button
            type="submit"
            class="button"
            :disabled="busy || (createdIssue ? !hasRetryableAttachments : !title || hasInvalidAttachments)"
          >
            {{ editMode === "new" ? (createdIssue ? "Retry attachments" : "Create issue") : "Save issue" }}
          </button>
          <button type="button" class="button button--ghost" :disabled="busy" @click="cancelIssueForm">
            {{ createdIssue ? "Open issue" : "Cancel" }}
          </button>
        </div>
      </form>
      <article v-if="selected" class="git-card gitea-workspace__editor">
        <div class="gitea-workspace__row">
          <h3>#{{ selected.issue.number }} {{ selected.issue.title }}</h3>
          <button
            type="button"
            class="button button--ghost"
            aria-label="Close issue details"
            :disabled="busy"
            @click="closeIssue"
          >
            Close
          </button>
        </div>
        <div class="docker-card__actions">
          <button type="button" class="button button--ghost" :disabled="busy" @click="editIssue">Edit</button>
          <button type="button" class="button button--ghost" :disabled="busy" @click="toggleIssue">
            {{ selected.issue.state === "open" ? "Close issue" : "Reopen issue" }}
          </button>
          <button
            v-if="canStartIssueDevelopment"
            type="button"
            class="button button--ghost"
            :disabled="busy"
            @click="startDevelopment"
          >
            Start development
          </button>
          <button type="button" class="button button--ghost" @click="openExternal(selected.webUrl)">
            Open on Gitea
          </button>
          <button
            v-if="issueWorkspaceChoices.length"
            type="button"
            class="button button--ghost"
            :aria-expanded="showIssueWorkspaceLink"
            :disabled="busy"
            @click="showIssueWorkspaceLink = !showIssueWorkspaceLink"
          >
            Link to workspace…
          </button>
        </div>
        <form
          v-if="showIssueWorkspaceLink"
          class="git-card gitea-workspace__editor"
          @submit.prevent="linkIssueWorkspace"
        >
          <label>
            <span>Git workspace for this issue</span>
            <CustomSelect
              :model-value="workspaceLinkId"
              :options="issueWorkspaceChoices"
              placeholder="Choose workspace"
              aria-label="Git workspace for this issue"
              :disabled="busy"
              @update:model-value="workspaceLinkId = String($event ?? '')"
            />
          </label>
          <button type="submit" class="button" :disabled="busy || !workspaceLinkId">
            {{ selectedWorkspaceLinked ? "Unlink issue" : "Link issue" }}
          </button>
        </form>
        <p>
          {{ selected.issue.state }} · {{ selected.issue.user?.login
          }}<template v-if="selected.issue.assignees?.length">
            · {{ selected.issue.assignees.map((item) => item.login).join(", ") }}</template
          >
        </p>
        <MarkdownContent v-if="selected.issue.body" :text="selected.issue.body" />
        <fieldset v-if="labels.length">
          <legend>Labels</legend>
          <label v-for="label in labels" :key="label.id" class="gitea-workspace__label">
            <input v-model="checkedLabels" type="checkbox" :value="label.id" :disabled="busy" /> {{ label.name }}
          </label>
          <button type="button" class="button button--ghost" :disabled="busy" @click="saveLabels">Apply labels</button>
        </fieldset>
        <IssueAttachmentStrip
          provider="gitea"
          :assets="selected.issue.assets"
          :connection-id="connectionId"
          :repository="selected.repository"
          :issue-number="selected.issue.number"
          :host="hostUrl"
          label="Issue attachments"
        />
        <label
          ><span>Attach files</span><input type="file" multiple :disabled="busy" @change="uploadAttachment"
        /></label>
        <ul
          v-if="visibleAttachmentUploads.length"
          class="gitea-workspace__uploads"
          aria-label="Issue attachment uploads"
        >
          <li v-for="upload in visibleAttachmentUploads" :key="upload.id">
            <span
              >{{ upload.file.name }} · {{ upload.status
              }}<template v-if="upload.error">: {{ upload.error }}</template></span
            >
            <button
              v-if="upload.status === 'failed' && !upload.invalid && !upload.needsReconcile"
              type="button"
              class="button button--ghost"
              :disabled="busy"
              :aria-label="`Retry ${upload.file.name}`"
              @click="retryAttachment(upload.id)"
            >
              Retry
            </button>
            <button
              v-if="upload.needsReconcile"
              type="button"
              class="button button--ghost"
              :disabled="busy"
              :aria-label="`Check ${upload.file.name} upload`"
              @click="checkAttachmentUpload(upload.id)"
            >
              Check upload
            </button>
            <button
              v-else-if="upload.invalid"
              type="button"
              class="button button--ghost"
              :aria-label="`Remove ${upload.file.name}`"
              @click="removeAttachment(upload.id)"
            >
              Remove
            </button>
          </li>
        </ul>
        <div v-for="comment in selected.comments" :key="comment.id" class="git-card gitea-workspace__comment">
          <strong>{{ comment.user?.full_name || comment.user?.login }}</strong>
          <MarkdownContent :text="comment.body" />
          <IssueAttachmentStrip
            provider="gitea"
            :assets="comment.assets"
            :connection-id="connectionId"
            :repository="selected.repository"
            :issue-number="selected.issue.number"
            :comment-id="comment.id"
            :host="hostUrl"
            label="Comment attachments"
          />
        </div>
        <form class="gitea-workspace__editor" @submit.prevent="postComment">
          <label
            ><span>Comment</span><textarea v-model.trim="commentText" class="input" rows="3" maxlength="65536" />
          </label>
          <button type="submit" class="button" :disabled="busy || !commentText">Post comment</button>
        </form>
      </article>
      <p v-if="busy && !items.length" role="status">Loading…</p>
      <p v-else-if="!items.length">No {{ mode === "issues" ? "issues" : "pull requests" }} match this search.</p>
      <p v-if="partial" role="status">Showing partial search results.</p>
      <article v-for="item in items" :key="item.id" class="git-card gitea-workspace__row">
        <div class="gitea-workspace__item-copy">
          <span
            :class="[
              'gitea-workspace__item-dot',
              `gitea-workspace__item-dot--${item.pull_request?.merged ? 'merged' : item.state}`,
            ]"
            aria-hidden="true"
          />
          <div class="gitea-workspace__item-text">
            <h3>{{ item.title }}</h3>
            <small
              >{{ item.repositoryName }}#{{ item.number }} ·
              {{ item.pull_request?.merged ? "merged" : item.state }}</small
            >
          </div>
        </div>
        <button type="button" class="button button--ghost" :disabled="busy" @click="openItem(item)">
          {{ item.prKey ? "Review" : "Open issue" }}
        </button>
      </article>
    </template>
    <p v-if="repositoryPartial" role="status">Showing a partial repository list.</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type {
  GiteaComment,
  GiteaIssue,
  GiteaLabel,
  GiteaMilestone,
  GiteaProject,
  GiteaProjectColumn,
} from "../../../../electron/backend/gitea-api.js";
import { giteaPullRequestKey, giteaWebPath, parseGiteaHost } from "../../../../electron/shared/gitea-host.js";
import { useAppStore } from "../../../stores/app.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { canStartProviderIssueDevelopment } from "../../../lib/issue-development.js";
import GiteaActionsPanel from "./GiteaActionsPanel.vue";
import MarkdownContent from "../azure/MarkdownContent.vue";
import IssueAttachmentStrip from "../../common/IssueAttachmentStrip.vue";
import { GITEA_ATTACHMENT_MAX_BYTES } from "../../../../electron/shared/gitea-requests.js";
import CustomSelect from "../../common/CustomSelect.vue";

type Connection = { id: string; label: string; hostUrl: string; enabled?: boolean; profileId?: string };
type Item = GiteaIssue & { repositoryName: string; prKey?: string };
type Detail = { issue: GiteaIssue; comments: GiteaComment[]; repository: string; webUrl: string };
type AttachmentUpload = {
  id: number;
  file: File;
  status: "queued" | "uploading" | "uploaded" | "failed";
  error?: string;
  invalid?: boolean;
  needsReconcile?: boolean;
  assetIdsBeforeUpload?: number[];
};
type Projects = { available: boolean; disabled?: boolean; items?: GiteaProject[]; webUrl: string };
type Board = { project: GiteaProject; columns: Array<GiteaProjectColumn & { items: GiteaIssue[] }>; partial: boolean };
const props = defineProps<{ mode: string; connections: Connection[] }>();
const app = useAppStore();
const canStartIssueDevelopment = computed(() => canStartProviderIssueDevelopment("gitea", app.getApi(), app.payload));
const notifications = useNotificationStore();
const actionsPanel = ref<InstanceType<typeof GiteaActionsPanel>>();
const enabledConnections = computed(() => props.connections.filter((connection) => connection.enabled !== false));
const connectionId = ref("");
const repository = ref("");
const repositories = ref<{ fullName: string }[]>([]);
const repositoryLoading = ref(false);
const repositoryPartial = ref(false);
const requiresRepository = computed(() => props.mode === "actions" || props.mode === "projects");
const searchMode = computed(() => !requiresRepository.value);
const state = ref<"open" | "closed" | "all">(props.mode === "find" ? "all" : "open");
const issueFilter = ref("");
const issueStates = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
  { value: "all", label: "All" },
];
const issueFilters = [
  { value: "", label: "All issues" },
  { value: "assigned", label: "Assigned to me" },
  { value: "created", label: "Created by me" },
];
function chooseState(value: unknown) {
  if (value === "open" || value === "closed" || value === "all") state.value = value;
}
const query = ref("");
const issueLabels = ref("");
const issueMilestones = ref("");
const issueAuthor = ref("");
const issueAssignee = ref("");
const milestones = ref<GiteaMilestone[]>([]);
const milestonesLoading = ref(false);
const milestoneOptionsFailed = ref(false);
const busy = ref(false);
const items = ref<Item[]>([]);
const partial = ref(false);
const selected = ref<Detail>();
const showIssueWorkspaceLink = ref(false);
const workspaceLinkId = ref("");
const editMode = ref<"new" | "edit" | null>(null);
const createdIssue = ref<{ connectionId: string; repository: string; issue: GiteaIssue } | null>(null);
const newIssueScope = ref<{ connectionId: string; repository: string } | null>(null);
const attachmentUploads = ref<AttachmentUpload[]>([]);
const visibleAttachmentUploads = computed(() => attachmentUploads.value);
const hasInvalidAttachments = computed(() => attachmentUploads.value.some((upload) => upload.invalid));
const hasRetryableAttachments = computed(() =>
  attachmentUploads.value.some(
    (upload) => !upload.invalid && !upload.needsReconcile && (upload.status === "queued" || upload.status === "failed"),
  ),
);
let attachmentUploadId = 0;
const title = ref("");
const body = ref("");
const assignees = ref("");
const labels = ref<GiteaLabel[]>([]);
const checkedLabels = ref<number[]>([]);
const commentText = ref("");
const projects = ref<Projects>();
const projectId = ref(0);
const board = ref<Board>();
let repositoryGeneration = 0;
let viewGeneration = 0;
let issueGeneration = 0;
let milestoneGeneration = 0;

const target = (name = repository.value) => ({ connectionId: connectionId.value, repository: name });
const itemTarget = (detail: Detail) => ({ ...target(detail.repository), number: detail.issue.number });
const hostUrl = computed(
  () => enabledConnections.value.find((connection) => connection.id === connectionId.value)?.hostUrl || "",
);
const issueWorkspaceChoices = computed(() => {
  const detail = selected.value;
  const profileId =
    enabledConnections.value.find((connection) => connection.id === connectionId.value)?.profileId ||
    app.activeProfile?.id ||
    "default";
  if (!detail) return [];
  return (app.payload?.appState.workspaces || []).flatMap((workspace) => {
    if (workspace.kind !== "terminal" || workspace.profileId !== profileId) return [];
    const linked = workspace.giteaIssue;
    const same =
      linked?.connectionId === connectionId.value &&
      linked.repository.toLowerCase() === detail.repository.toLowerCase() &&
      linked.number === detail.issue.number;
    const git = app.payload?.git?.workspaces?.[workspace.id];
    if (!same && (linked || !git?.available)) return [];
    return [{ value: workspace.id, label: workspace.name || workspace.cwd, linked: same }];
  });
});
const selectedWorkspaceLinked = computed(
  () => issueWorkspaceChoices.value.find((choice) => choice.value === workspaceLinkId.value)?.linked === true,
);
const activeHost = () => parseGiteaHost(hostUrl.value);
function action(label: string, work: () => Promise<void>) {
  return notifications.runWithToast(label, work);
}

async function openExternal(url: string) {
  const host = activeHost();
  await action("Could not open the Gitea page", async () => {
    if (!host || giteaWebPath(host, url) === null)
      throw new Error("The link points outside the selected Gitea instance.");
    const open = app.getApi()?.openExternal;
    if (open) await open(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  });
}

async function loadItems() {
  const current = ++viewGeneration;
  const id = connectionId.value;
  if (!id) {
    busy.value = false;
    return;
  }
  busy.value = true;
  try {
    const search = {
      connectionId: id,
      repository: repository.value || undefined,
      query: query.value,
      state: props.mode === "closed" ? ("closed" as const) : state.value,
    };
    const result = await app.giteaRequest<{ items: Item[]; partial: boolean }>(
      props.mode === "issues"
        ? {
            operation: "issues",
            ...search,
            assigned: issueFilter.value === "assigned" || undefined,
            created: issueFilter.value === "created" || undefined,
            labels: issueLabels.value || undefined,
            milestones: issueMilestones.value || undefined,
            author: issueAuthor.value || undefined,
            assignee: repository.value ? issueAssignee.value || undefined : undefined,
          }
        : { operation: "find-pulls", ...search },
    );
    if (current !== viewGeneration) return;
    items.value = result.items;
    partial.value = result.partial;
  } catch (error) {
    if (current === viewGeneration) notifications.showError("Could not search Gitea", userFacingMessage(error));
  } finally {
    if (current === viewGeneration) busy.value = false;
  }
}

async function openItem(item: Item) {
  if (item.prKey) {
    await action("Could not open the Gitea pull request", () => app.openGiteaPullRequest(item.prKey!, ""));
  } else {
    closeIssue();
    await action("Could not open the Gitea issue", () => readIssue(item.repositoryName, item.number));
  }
}

function clearIssueFilters() {
  const searchWatchWillReload = state.value !== "open" || issueFilter.value !== "";
  query.value = "";
  state.value = "open";
  issueFilter.value = "";
  issueLabels.value = "";
  issueMilestones.value = "";
  issueAuthor.value = "";
  issueAssignee.value = "";
  if (!searchWatchWillReload) void loadItems();
}

async function readIssue(name: string, number: number) {
  const current = ++issueGeneration;
  const scope = target(name);
  const [detail, repoLabels] = await Promise.all([
    app.giteaRequest<{ issue: GiteaIssue; comments: GiteaComment[] }>({ operation: "issue", ...scope, number }),
    app.giteaRequest<{ items: GiteaLabel[] }>({ operation: "labels", ...scope }),
  ]);
  if (current !== issueGeneration) return;
  const host = activeHost();
  selected.value = { ...detail, repository: name, webUrl: `${host?.hostUrl}/${name}/issues/${number}` };
  labels.value = repoLabels.items;
  checkedLabels.value = detail.issue.labels.map((label) => label.id);
}

function closeIssue() {
  issueGeneration++;
  selected.value = undefined;
  showIssueWorkspaceLink.value = false;
  workspaceLinkId.value = "";
  editMode.value = null;
  createdIssue.value = null;
  newIssueScope.value = null;
  attachmentUploads.value = [];
  commentText.value = "";
}

function linkIssueWorkspace() {
  const detail = selected.value;
  if (!detail || !workspaceLinkId.value) return;
  return saving("Could not change the Gitea issue link", async (current) => {
    const unlink = selectedWorkspaceLinked.value;
    await app.giteaRequest({
      operation: "link-issue",
      ...itemTarget(detail),
      workspaceId: workspaceLinkId.value,
      unlink,
    });
    if (!current()) return;
    showIssueWorkspaceLink.value = false;
    workspaceLinkId.value = "";
  });
}

function startIssue() {
  closeIssue();
  newIssueScope.value = { connectionId: connectionId.value, repository: repository.value };
  editMode.value = "new";
  title.value = "";
  body.value = "";
  assignees.value = "";
}

function editIssue() {
  const issue = selected.value?.issue;
  if (!issue) return;
  editMode.value = "edit";
  title.value = issue.title;
  body.value = issue.body;
  assignees.value = issue.assignees?.map((user) => user.login).join(", ") || "";
}

async function saving(label: string, work: (_current: () => boolean) => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  const generation = viewGeneration;
  try {
    await action(label, () => work(() => generation === viewGeneration));
  } finally {
    if (generation === viewGeneration) busy.value = false;
  }
}

function saveIssue() {
  return saving("Could not save the Gitea issue", async (current) => {
    const fields = {
      title: title.value,
      body: body.value,
      assignees: assignees.value
        .split(",")
        .map((login) => login.trim())
        .filter(Boolean),
    };
    if (editMode.value === "edit" && selected.value) {
      const scope = itemTarget(selected.value);
      await app.giteaRequest({ operation: "edit-issue", ...scope, ...fields });
      if (current()) await readIssue(scope.repository, scope.number);
    } else {
      let created = createdIssue.value;
      const retryFailed = Boolean(created);
      if (!created) {
        const scope = newIssueScope.value || { connectionId: connectionId.value, repository: repository.value };
        const issue = await app.giteaRequest<GiteaIssue>({
          operation: "create-issue",
          ...scope,
          ...fields,
        });
        created = { ...scope, issue };
        createdIssue.value = created;
      }
      await uploadQueuedAttachments(
        { connectionId: created.connectionId, repository: created.repository, number: created.issue.number },
        current,
        { retryFailed },
      );
      if (!current()) return;
      if (attachmentUploads.value.some((upload) => upload.status === "failed" || upload.status === "queued")) return;
      await finishCreatedIssue(created, current);
    }
    if (current()) {
      editMode.value = null;
      await loadItems();
    }
  });
}

async function finishCreatedIssue(
  created: { connectionId: string; repository: string; issue: GiteaIssue },
  current: () => boolean,
) {
  await readIssue(created.repository, created.issue.number);
  if (!current()) return;
  createdIssue.value = null;
  newIssueScope.value = null;
  attachmentUploads.value = [];
  editMode.value = null;
}

function cancelIssueForm() {
  const created = createdIssue.value;
  if (!created) {
    editMode.value = null;
    attachmentUploads.value = [];
    newIssueScope.value = null;
    return;
  }
  return saving("Could not open the created Gitea issue", async (current) => {
    await readIssue(created.repository, created.issue.number);
    if (!current()) return;
    editMode.value = null;
    createdIssue.value = null;
    newIssueScope.value = null;
    attachmentUploads.value = [];
  });
}

function toggleIssue() {
  const detail = selected.value;
  if (!detail) return;
  return saving("Could not change the Gitea issue state", async (current) => {
    const scope = itemTarget(detail);
    await app.giteaRequest({
      operation: "edit-issue",
      ...scope,
      state: detail.issue.state === "open" ? "closed" : "open",
    });
    if (!current()) return;
    await readIssue(scope.repository, scope.number);
    if (current()) await loadItems();
  });
}

function postComment() {
  const detail = selected.value;
  if (!detail || !commentText.value) return;
  return saving("Could not post the Gitea issue comment", async (current) => {
    const scope = itemTarget(detail);
    await app.giteaRequest({ operation: "issue-comment", ...scope, body: commentText.value });
    if (!current()) return;
    commentText.value = "";
    await readIssue(scope.repository, scope.number);
  });
}

function saveLabels() {
  const detail = selected.value;
  if (!detail) return;
  return saving("Could not save the Gitea issue labels", async (current) => {
    const scope = itemTarget(detail);
    await app.giteaRequest({ operation: "set-labels", ...scope, labels: [...checkedLabels.value] });
    if (current()) await readIssue(scope.repository, scope.number);
  });
}

function addAttachmentUploads(files: File[]) {
  const capacity = Math.max(0, 10 - attachmentUploads.value.length);
  const accepted = files.slice(0, capacity);
  if (accepted.length < files.length)
    notifications.showError("Too many Gitea attachments", new Error("Choose up to 10 files at a time."));
  const invalidFiles: string[] = [];
  attachmentUploads.value.push(
    ...accepted.map((file) => {
      const error = !file.size || file.size > GITEA_ATTACHMENT_MAX_BYTES ? "Choose a file up to 5 MB." : undefined;
      if (error) invalidFiles.push(`${file.name}: ${error}`);
      return {
        id: ++attachmentUploadId,
        file,
        status: error ? ("failed" as const) : ("queued" as const),
        ...(error ? { error, invalid: true } : {}),
      };
    }),
  );
  if (invalidFiles.length)
    notifications.showError("Could not attach files to Gitea", new Error(invalidFiles.join("; ")));
}

function removeAttachment(id: number) {
  attachmentUploads.value = attachmentUploads.value.filter((upload) => upload.id !== id);
}

function queueCreateAttachments(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = "";
  if (!files.length || !newIssueScope.value) return;
  addAttachmentUploads(files);
}

async function fileBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.readAsDataURL(file);
  });
}

function setUpload(id: number, patch: Partial<AttachmentUpload>) {
  const item = attachmentUploads.value.find((upload) => upload.id === id);
  if (item) Object.assign(item, patch);
}

async function uploadQueuedAttachments(
  scope: { connectionId: string; repository: string; number: number },
  current: () => boolean,
  { retryFailed = false, id }: { retryFailed?: boolean; id?: number } = {},
): Promise<number> {
  const queue = attachmentUploads.value.filter(
    (upload) =>
      !upload.invalid &&
      !upload.needsReconcile &&
      (id !== undefined
        ? upload.id === id && upload.status === "failed"
        : upload.status === "queued" || (retryFailed && upload.status === "failed")),
  );
  if (!queue.length) return 0;
  let uploaded = 0;
  const failures: string[] = [];
  const uncertain: AttachmentUpload[] = [];
  const initial = await app.giteaRequest<{ issue: GiteaIssue }>({ operation: "issue", ...scope });
  if (!current()) return uploaded;
  const knownAssetIds = new Set((initial.issue.assets || []).map((asset) => asset.id));
  for (const upload of queue) {
    upload.assetIdsBeforeUpload = [...knownAssetIds];
    setUpload(upload.id, { status: "uploading", error: undefined });
    try {
      if (!upload.file.size || upload.file.size > GITEA_ATTACHMENT_MAX_BYTES)
        throw new Error("Choose a file up to 5 MB.");
      const base64 = await fileBase64(upload.file);
      if (!current()) return uploaded;
      const asset = await app.giteaRequest<{ id: number }>({
        operation: "issue-attachment",
        ...scope,
        name: upload.file.name,
        base64,
      });
      if (Number.isSafeInteger(asset?.id)) knownAssetIds.add(asset.id);
      setUpload(upload.id, { status: "uploaded", error: undefined, needsReconcile: false });
      uploaded++;
    } catch (error) {
      const message = userFacingMessage(error);
      const errorRecord = error as { status?: unknown; statusCode?: unknown } | null;
      const status =
        typeof errorRecord?.status === "number"
          ? errorRecord.status
          : typeof errorRecord?.statusCode === "number"
            ? errorRecord.statusCode
            : undefined;
      const ambiguous = typeof status !== "number" || status === 408 || status >= 500;
      const errorText = ambiguous
        ? `Could not confirm whether this file was uploaded. Check before retrying. ${message}`
        : message;
      setUpload(upload.id, { status: "failed", error: errorText, needsReconcile: ambiguous });
      if (ambiguous) uncertain.push(upload);
      else failures.push(`${upload.file.name}: ${errorText}`);
    }
  }
  if (uncertain.length) {
    try {
      const latest = await app.giteaRequest<{ issue: GiteaIssue }>({ operation: "issue", ...scope });
      if (!current()) return uploaded;
      for (const upload of uncertain) {
        const priorIds = new Set(upload.assetIdsBeforeUpload || []);
        const match = (latest.issue.assets || []).find(
          (asset) =>
            !knownAssetIds.has(asset.id) &&
            !priorIds.has(asset.id) &&
            asset.name === upload.file.name &&
            asset.size === upload.file.size,
        );
        if (match) {
          knownAssetIds.add(match.id);
          setUpload(upload.id, { status: "uploaded", error: undefined, needsReconcile: false });
          uploaded++;
        } else {
          upload.assetIdsBeforeUpload = [...new Set([...priorIds, ...knownAssetIds])];
          failures.push(
            `${upload.file.name}: Could not confirm whether this file was uploaded. Check before retrying.`,
          );
        }
      }
    } catch {
      // The upload and follow-up read may fail in the same outage; keep each file marked uncertain.
      for (const upload of uncertain)
        failures.push(`${upload.file.name}: Could not confirm whether this file was uploaded. Check before retrying.`);
    }
  }
  if (failures.length) notifications.showError("Could not attach files to Gitea", new Error(failures.join("; ")));
  return uploaded;
}

function retryAttachment(id: number) {
  const upload = attachmentUploads.value.find((item) => item.id === id);
  if (!upload || upload.status !== "failed" || upload.needsReconcile) return;
  if (editMode.value === "new") {
    const created = createdIssue.value;
    if (!created) return;
    return saving("Could not attach the file to Gitea", async (current) => {
      await uploadQueuedAttachments(
        { connectionId: created.connectionId, repository: created.repository, number: created.issue.number },
        current,
        { id },
      );
      if (!current()) return;
      if (attachmentUploads.value.some((item) => item.status === "failed" || item.status === "queued")) return;
      await finishCreatedIssue(created, current);
      if (current()) await loadItems();
    });
  }
  const detail = selected.value;
  const scope = uploadScope.value;
  if (!detail || !scope) return;
  return saving("Could not attach the file to Gitea", async (current) => {
    const uploaded = await uploadQueuedAttachments(scope, current, { id });
    if (current() && uploaded) await readIssue(scope.repository, scope.number);
  });
}

function checkAttachmentUpload(id: number) {
  const upload = attachmentUploads.value.find((item) => item.id === id);
  if (!upload?.needsReconcile) return;
  const created = editMode.value === "new" ? createdIssue.value : null;
  const detail = selected.value;
  const scope = created
    ? { connectionId: created.connectionId, repository: created.repository, number: created.issue.number }
    : detail
      ? { connectionId: connectionId.value, repository: detail.repository, number: detail.issue.number }
      : null;
  if (!scope) return;
  return saving("Could not check the Gitea attachment upload", async (current) => {
    const result = await app.giteaRequest<{ issue: GiteaIssue }>({ operation: "issue", ...scope });
    if (!current()) return;
    const priorIds = new Set(upload.assetIdsBeforeUpload || []);
    const match = (result.issue.assets || []).find(
      (asset) => !priorIds.has(asset.id) && asset.name === upload.file.name && asset.size === upload.file.size,
    );
    if (!match) {
      setUpload(id, {
        status: "failed",
        error: "No matching attachment was found. You can retry the upload.",
        needsReconcile: false,
      });
      return;
    }
    setUpload(id, { status: "uploaded", error: undefined, needsReconcile: false });
    if (created) {
      if (!attachmentUploads.value.some((item) => item.status === "failed" || item.status === "queued")) {
        await finishCreatedIssue(created, current);
        if (current()) await loadItems();
      }
    } else if (current()) {
      await readIssue(scope.repository, scope.number);
    }
  });
}

const uploadScope = computed(() => {
  const detail = selected.value;
  if (!detail) return null;
  return { connectionId: connectionId.value, repository: detail.repository, number: detail.issue.number };
});

function uploadAttachment(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = "";
  const detail = selected.value;
  const scope = uploadScope.value;
  if (!files.length || !detail || !scope) return;
  attachmentUploads.value = attachmentUploads.value.filter((upload) => upload.status !== "uploaded");
  addAttachmentUploads(files);
  return saving("Could not attach files to Gitea", async (current) => {
    const uploaded = await uploadQueuedAttachments(scope, current);
    if (current() && uploaded) await readIssue(scope.repository, scope.number);
  });
}

function startDevelopment() {
  if (!selected.value) return;
  try {
    app.openGiteaIssueDevelopment({
      ...itemTarget(selected.value),
      title: selected.value.issue.title,
      url: selected.value.webUrl,
    });
  } catch (error) {
    notifications.showError("Could not start development on the Gitea issue", error);
  }
}

function openBoardItem(item: GiteaIssue) {
  if (item.pull_request) {
    return openItem({
      ...item,
      repositoryName: repository.value,
      prKey: giteaPullRequestKey(connectionId.value, repository.value, item.number),
    });
  }
  const host = activeHost();
  if (host) return openExternal(`${host.hostUrl}/${repository.value}/issues/${item.number}`);
}

async function loadProjects() {
  if (!repository.value) return;
  const current = ++viewGeneration;
  busy.value = true;
  try {
    const list = await app.giteaRequest<Projects>({ operation: "projects", ...target() });
    if (current === viewGeneration) projects.value = list;
  } catch (error) {
    if (current === viewGeneration) notifications.showError("Could not load Gitea projects", userFacingMessage(error));
  } finally {
    if (current === viewGeneration) busy.value = false;
  }
}

async function loadBoard(id: number, current: () => boolean) {
  const result = await app.giteaRequest<Board>({ operation: "project", ...target(), projectId: id });
  if (current() && projectId.value === id) board.value = result;
}

function moveIssue(number: number, columnId: number) {
  const id = projectId.value;
  return saving("Could not move the Gitea issue", async (current) => {
    await app.giteaRequest({ operation: "move-project-issue", ...target(), projectId: id, columnId, number });
    if (current()) await loadBoard(id, current);
  });
}

watch(
  enabledConnections,
  (connections) => {
    if (!connections.some((connection) => connection.id === connectionId.value))
      connectionId.value = connections[0]?.id || "";
  },
  { immediate: true },
);

watch([connectionId, repository, () => props.mode], async ([id, name, mode]) => {
  const current = ++milestoneGeneration;
  milestones.value = [];
  issueMilestones.value = "";
  milestoneOptionsFailed.value = false;
  if (mode !== "issues" || !id || !name) {
    milestonesLoading.value = false;
    return;
  }
  milestonesLoading.value = true;
  try {
    const result = await app.giteaRequest<{ items: GiteaMilestone[] }>({
      operation: "milestones",
      connectionId: id,
      repository: name,
    });
    if (current === milestoneGeneration) milestones.value = result.items;
  } catch (error) {
    if (current === milestoneGeneration) {
      milestoneOptionsFailed.value = true;
      notifications.showError("Could not load Gitea milestones", userFacingMessage(error));
    }
  } finally {
    if (current === milestoneGeneration) milestonesLoading.value = false;
  }
});

watch(
  connectionId,
  async (id) => {
    const current = ++repositoryGeneration;
    repositories.value = [];
    repositoryPartial.value = false;
    repository.value = "";
    if (!id) {
      repositoryLoading.value = false;
      return;
    }
    repositoryLoading.value = true;
    try {
      const result = await app.giteaRequest<{ repositories: { fullName: string }[]; partial: boolean }>({
        operation: "repositories",
        connectionId: id,
      });
      if (current !== repositoryGeneration) return;
      repositories.value = result.repositories;
      repositoryPartial.value = result.partial;
      if (requiresRepository.value && result.repositories.length === 1)
        repository.value = result.repositories[0].fullName;
    } catch (error) {
      if (current === repositoryGeneration)
        notifications.showError("Could not load Gitea repositories", userFacingMessage(error));
    } finally {
      if (current === repositoryGeneration) repositoryLoading.value = false;
    }
  },
  { immediate: true },
);

watch(
  [connectionId, repository],
  () => {
    viewGeneration++;
    items.value = [];
    busy.value = false;
    closeIssue();
    board.value = undefined;
    projects.value = undefined;
    projectId.value = 0;
    if (searchMode.value) void loadItems();
    if (props.mode === "projects") void loadProjects();
  },
  { immediate: true },
);
watch([state, issueFilter], () => {
  if (searchMode.value) void loadItems();
});
watch(projectId, (id) => {
  board.value = undefined;
  if (id) void saving("Could not open the Gitea project", (current) => loadBoard(id, current));
});
</script>

<style scoped>
.gitea-workspace {
  display: grid;
  align-content: start;
  min-width: 0;
  font-size: 12px;
}
.gitea-workspace__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 8px;
  min-width: 0;
  padding: 10px 20px;
  border-bottom: 1px solid var(--border);
}
.gitea-workspace__filters > label,
.gitea-workspace__search {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  flex: 0 1 180px;
  gap: 8px;
  min-width: 0;
}
.gitea-workspace__filters > label,
.gitea-workspace__search > label,
.gitea-workspace__project-select {
  display: grid;
  gap: 4px;
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.gitea-workspace__filters > label {
  flex: 0 1 180px;
}
.gitea-workspace__filters :deep(.custom-select__button),
.gitea-workspace__search input,
.gitea-workspace__project-toolbar :deep(.custom-select__button),
.gitea-workspace__project-toolbar > .button {
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.gitea-workspace__filters :deep(.custom-select) {
  --cs-width: 100%;
  min-width: 0;
  width: 100%;
}
.gitea-workspace__refresh-actions {
  box-sizing: border-box;
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  white-space: nowrap;
}
.gitea-workspace__search {
  flex: 1 1 220px;
  align-items: end;
}
.gitea-workspace__search > label {
  flex: 1 1 180px;
  min-width: min(180px, 100%);
}
.gitea-workspace__search input {
  width: 100%;
  min-width: 0;
}
.gitea-workspace__search > .button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  white-space: nowrap;
}
.gitea-workspace__project-toolbar {
  display: flex;
  align-items: end;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding: 10px 20px 0;
}
.gitea-workspace__project-toolbar > .button {
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  white-space: nowrap;
}
.gitea-workspace__project-select {
  flex: 0 1 260px;
  min-width: min(180px, 100%);
}
.gitea-workspace__project-select :deep(.custom-select) {
  --cs-width: 100%;
  min-width: 0;
  width: 100%;
}
.gitea-workspace__project-toolbar + p,
.gitea-workspace__board + p,
.gitea-workspace > p:not(.git-card__hint) {
  margin: 0;
  padding: 0 20px;
}
.gitea-workspace__row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.gitea-workspace > .gitea-workspace__row {
  margin: 0 20px;
}
.gitea-workspace__item-copy {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  min-width: 0;
  flex: 1 1 240px;
}
.gitea-workspace__item-text {
  min-width: 0;
}
.gitea-workspace__item-text h3 {
  margin: 0;
  font-size: var(--font-size-body);
  font-weight: 500;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.gitea-workspace__item-text small {
  display: block;
  margin-top: 3px;
  color: var(--muted);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.gitea-workspace__item-dot,
.gitea-workspace__column-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  margin-top: 4px;
  border-radius: 50%;
  background: var(--status-muted);
}
.gitea-workspace__item-dot--open {
  background: var(--status-review);
}
.gitea-workspace__item-dot--closed {
  background: var(--status-muted);
}
.gitea-workspace__item-dot--merged {
  background: var(--status-merged);
}
.gitea-workspace__label {
  display: inline-flex;
  gap: 4px;
  margin-right: 12px;
}
.gitea-workspace__board {
  display: grid;
  gap: 12px;
  align-items: start;
  min-width: 0;
  padding: 10px 20px 20px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
}
.gitea-workspace__column {
  --tone: var(--status-muted);
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 0;
  gap: 0;
  border-radius: 10px;
  border-top: 3px solid var(--tone);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--tone) 10%, transparent), transparent 160px),
    rgba(var(--tint), 0.015);
}
.gitea-workspace__column-header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 11px 12px 9px;
}
.gitea-workspace__column-header h3 {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--text);
  font-size: var(--font-size-caption);
  font-weight: 700;
  letter-spacing: 0.05em;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}
.gitea-workspace__column-dot {
  margin-top: 0;
  background: var(--tone);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 24%, transparent);
}
.gitea-workspace__column-count {
  flex: 0 0 auto;
  min-width: 22px;
  margin-left: auto;
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--tone) 18%, transparent);
  color: color-mix(in srgb, var(--tone) 70%, var(--text) 30%);
  font-size: var(--font-size-caption);
  font-weight: 700;
  text-align: center;
}
.gitea-workspace__column-items {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 8px 8px;
}
.gitea-workspace__column-items:empty::after {
  content: "No items";
  padding: 18px 8px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  color: var(--muted);
  text-align: center;
}
.gitea-workspace__column-items .gitea-workspace__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(92px, 0.7fr);
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
}
.gitea-workspace__column-items .button {
  min-width: 0;
  height: auto;
  padding: 0;
  overflow-wrap: anywhere;
  text-align: left;
  white-space: normal;
}
.gitea-workspace__column-items :deep(.custom-select) {
  --cs-width: 100%;
  min-width: 0;
  width: 100%;
}
.gitea-workspace__column-items :deep(.custom-select__button) {
  box-sizing: border-box;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  font-size: 11px;
}
.gitea-workspace__comment {
  margin: 0;
}
.gitea-workspace__uploads {
  display: grid;
  gap: 6px;
  margin: 0;
  padding-left: 18px;
}
.gitea-workspace__uploads li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.gitea-workspace__uploads li > span {
  overflow-wrap: anywhere;
}
@media (max-width: 768px), (max-height: 500px) {
  .gitea-workspace__filters,
  .gitea-workspace__project-toolbar {
    padding: 8px 12px;
  }
  .gitea-workspace__filters :deep(.custom-select__button),
  .gitea-workspace__refresh-actions,
  .gitea-workspace__search input,
  .gitea-workspace__search > .button,
  .gitea-workspace__project-toolbar :deep(.custom-select__button),
  .gitea-workspace__project-toolbar > .button,
  .gitea-workspace__column-items :deep(.custom-select__button) {
    height: 36px;
  }
  .gitea-workspace__filters > *,
  .gitea-workspace__project-toolbar > * {
    flex: 1 1 auto;
  }
  .gitea-workspace__search > .button {
    flex: 1 1 auto;
  }
  .gitea-workspace__board {
    display: flex;
    align-items: flex-start;
    overflow-x: auto;
    padding: 10px 12px 16px;
    overscroll-behavior-x: contain;
    scroll-snap-type: x proximity;
    -webkit-overflow-scrolling: touch;
  }
  .gitea-workspace__column {
    flex: 0 0 min(82%, 280px);
    scroll-snap-align: start;
  }
  .gitea-workspace > .gitea-workspace__row {
    margin: 0 12px;
  }
}
@media (max-width: 560px) {
  .gitea-workspace__filters {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .gitea-workspace__filters > label,
  .gitea-workspace__search {
    min-width: 0;
  }
  .gitea-workspace__search {
    grid-column: 1 / -1;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .gitea-workspace__search > label {
    grid-column: 1 / -1;
    min-width: 0;
  }
  .gitea-workspace__search > .button {
    grid-column: 1 / -1;
  }
  .gitea-workspace__refresh-actions {
    grid-column: 1 / -1;
  }
  .gitea-workspace__project-select {
    flex-basis: 100%;
  }
  .gitea-workspace__item-copy {
    flex-basis: 100%;
  }
  .gitea-workspace > .gitea-workspace__row > .button {
    width: 100%;
  }
  .gitea-workspace__column-items .gitea-workspace__row {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
