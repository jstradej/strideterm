<template>
  <section class="github-projects">
    <div class="github-projects__toolbar">
      <CustomSelect
        v-model="connectionId"
        aria-label="GitHub connection"
        placeholder="Choose a connection"
        :options="accountOptions"
      />
      <CustomSelect
        v-if="projects.length"
        v-model="projectKey"
        aria-label="GitHub project or view"
        placeholder="Choose a project"
        :options="projectOptions"
      />
      <button
        v-if="selected"
        class="button button--ghost"
        type="button"
        :disabled="boardBusy"
        title="Read this project from GitHub again"
        @click="loadFromToolbar()"
      >
        {{ loading ? "Loading…" : "Refresh" }}
      </button>
      <button
        v-if="canManage"
        class="button button--ghost github-projects__manage-toggle"
        type="button"
        :aria-expanded="manage"
        :title="manage ? 'Hide the project settings' : 'Attach or detach GitHub projects shown here'"
        @click="manage = !manage"
      >
        {{ manage ? "Close project settings" : "Manage projects" }}
      </button>
    </div>

    <form v-if="canManage && manage" class="github-projects__manage" @submit.prevent="attach">
      <label class="github-projects__url">
        <span>Project or view URL</span>
        <input
          v-model.trim="url"
          type="url"
          placeholder="https://github.com/orgs/owner/projects/1"
          :disabled="managing"
          required
        />
      </label>
      <div class="github-projects__manage-actions">
        <button
          v-if="selected"
          :class="['button', 'button--ghost', managingAction === 'detach' && 'button--busy']"
          type="button"
          :disabled="managing"
          title="Removes this project from the list here. Nothing changes on GitHub."
          @click="detach"
        >
          {{ managingAction === "detach" ? "Detaching…" : "Detach from strIDEterm" }}
        </button>
        <button
          :class="['button', managingAction === 'attach' && 'button--busy']"
          type="submit"
          :disabled="!url || !connectionId || managing"
          title="Show this GitHub project or view here. Nothing changes on GitHub."
        >
          {{ managingAction === "attach" ? "Attaching…" : "Attach project" }}
        </button>
      </div>
    </form>

    <GitHubFailureCallout v-if="error" :message="error" />
    <p v-if="!selected && !error" class="git-card__hint">Choose an attached GitHub project.</p>

    <template v-if="board">
      <div class="github-projects__toolbar">
        <input
          v-model.trim="filter"
          class="github-projects__search"
          type="search"
          aria-label="Search cards"
          placeholder="Search cards"
        />
        <CustomSelect
          class="github-projects__half"
          :model-value="repository"
          aria-label="Project repository"
          :options="repositoryOptions"
          @update:model-value="setRepository"
        />
        <button
          v-if="repository"
          type="button"
          class="button button--ghost"
          title="Show the cards of every repository in this project"
          @click="showWholeProject"
        >
          Show whole project
        </button>
        <CustomSelect
          v-if="selectedField"
          class="github-projects__half"
          :model-value="selectedField.id"
          aria-label="Board column field"
          :options="board.fields.map((field) => ({ value: field.id, label: field.name }))"
          @update:model-value="fieldId = String($event)"
        />
        <label v-if="board.viewer" class="check-label"><input v-model="mine" type="checkbox" /> My items</label>
        <a
          class="button button--ghost github-projects__open"
          :href="board.url"
          target="_blank"
          rel="noopener noreferrer"
          title="Open this project on GitHub in the browser"
          >Open on GitHub</a
        >
      </div>
      <p v-if="board.viewerCanUpdate === false" class="git-card__hint">
        This GitHub account has read-only access to the project.
      </p>
      <p v-if="board.partial" class="git-card__hint">GitHub returned an incomplete board. Showing available cards.</p>
      <p v-else-if="board.nextCursor" class="git-card__hint">Filters apply to loaded cards.</p>
      <p v-if="selected?.viewId" class="git-card__hint">
        This board uses local filters. Open the saved view on GitHub to see its filters and grouping.
      </p>
      <p v-if="requestedDraftId" class="git-card__hint" role="status">
        {{
          board.nextCursor
            ? "Load more cards to find the source draft."
            : "The source draft is unavailable in this project."
        }}
      </p>
      <p v-if="board.layout === 'ROADMAP_LAYOUT'" class="git-card__hint">
        Open the roadmap on GitHub to see its schedule.
      </p>
      <div :class="['github-projects__columns', { 'github-projects__columns--board': selectedField }]">
        <section
          v-for="column in columns"
          :key="column.id"
          class="github-projects__column"
          :data-tone="columnTone(column)"
          :class="{ 'github-projects__drop-target': dropColumnId === column.id }"
          @dragover="onCardDragOver($event, column.id)"
          @dragleave="onColumnDragLeave($event, column.id)"
          @drop="onCardDrop($event, column.id)"
        >
          <header v-if="selectedField" class="github-projects__column-header">
            <span class="github-projects__column-dot" aria-hidden="true" />
            <h3>{{ column.name }}</h3>
            <span class="github-projects__column-count" aria-hidden="true">{{ column.items.length }}</span>
          </header>
          <div class="github-projects__column-cards">
            <p v-if="!column.items.length" class="github-projects__empty">No matching cards.</p>
            <button
              v-for="item in column.items"
              :key="item.id"
              type="button"
              class="github-projects__card"
              :data-type="item.type"
              :aria-current="selectedItem?.id === item.id ? 'true' : undefined"
              :draggable="canDragCard(item)"
              :title="canDragCard(item) ? 'Show this card; drag it to another column to move it' : 'Show this card'"
              @dragstart="startCardDrag($event, item)"
              @dragend="endCardDrag"
              @click="selectCard(item)"
            >
              <strong>{{ item.title }}</strong>
              <span class="github-projects__card-key">{{ itemLabel(item) }}</span>
              <span v-if="item.assignees.length" class="github-projects__card-footer"
                >Assigned to {{ item.assignees.join(", ") }}</span
              >
            </button>
          </div>
        </section>
      </div>
      <article v-if="selectedItem" class="git-card github-projects__preview">
        <div class="section-head">
          <h3>{{ prDetail?.title || selectedItem.title }}</h3>
          <div class="github-projects__actions">
            <a
              v-if="selectedItem.url"
              class="button button--ghost button--small"
              :href="selectedItem.url"
              target="_blank"
              rel="noopener noreferrer"
              title="Open it on GitHub in the browser"
            >
              Open {{ selectedItem.type === "PULL_REQUEST" ? "pull request" : "issue" }} on GitHub
            </a>
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="savingField"
              :title="savingField ? 'Wait until the change is saved.' : 'Close this card'"
              @click="selectedItem = null"
            >
              Close card
            </button>
          </div>
        </div>
        <p class="github-projects__meta">
          {{ itemLabel(selectedItem)
          }}<template v-if="selectedItem.assignees.length">
            · Assigned to {{ selectedItem.assignees.join(", ") }}</template
          >
        </p>
        <dl v-if="itemProjectFields.length" class="github-projects__card-fields">
          <div v-for="field in itemProjectFields" :key="field.id">
            <dt>{{ field.name }}</dt>
            <dd>{{ field.value }}</dd>
          </div>
        </dl>
        <template v-if="editableField">
          <div v-if="!choosingField" class="github-projects__actions">
            <button
              type="button"
              class="button button--ghost button--small"
              :disabled="boardBusy"
              :title="`Choose a new ${editableField.name.toLowerCase()} for this card`"
              @click="choosingField = true"
            >
              Change {{ editableField.name.toLowerCase() }}
            </button>
            <button
              v-if="selectedItem.fields[editableField.id]"
              type="button"
              class="button button--ghost button--small"
              :disabled="boardBusy"
              :title="`Remove the ${editableField.name.toLowerCase()} of this card`"
              @click="startClearingField"
            >
              Clear {{ editableField.name.toLowerCase() }}
            </button>
          </div>
          <div v-else class="github-projects__confirm">
            <CustomSelect
              v-if="!clearingField"
              :model-value="targetOptionId"
              :options="[
                { value: '', label: 'Choose a value' },
                ...editableField.options
                  .filter((option) => option.id !== selectedItem?.fields[editableField?.id || ''])
                  .map((option) => ({ value: option.id, label: option.name })),
              ]"
              :disabled="boardBusy"
              aria-label="New project field value"
              @update:model-value="targetOptionId = String($event)"
            />
            <p v-if="targetOption" class="github-projects__change">
              {{ account?.label || connectionId }} · {{ board.title }} · {{ selectedItem.title }}:
              <strong
                >{{
                  editableField.options.find((option) => option.id === selectedItem?.fields[editableField?.id || ""])
                    ?.name || "Not set"
                }}
                → {{ targetOption.name }}</strong
              >
            </p>
            <div class="dialog__footer dialog__footer--end">
              <button
                type="button"
                class="button button--ghost button--small"
                :disabled="savingField"
                title="Keep the current value"
                @click="cancelFieldChange"
              >
                Cancel
              </button>
              <button
                ref="fieldConfirmButton"
                type="button"
                class="button button--small"
                :disabled="!targetOption || boardBusy"
                title="Save the new value in the project on GitHub"
                @click="saveProjectField"
              >
                {{ savingField ? "Saving…" : "Confirm change" }}
              </button>
            </div>
          </div>
        </template>
        <GitHubFailureCallout v-if="fieldNotice && fieldNoticeFailed" :message="fieldNotice" />
        <p v-else-if="fieldNotice" class="git-card__hint" role="status">{{ fieldNotice }}</p>
        <p v-if="loadingIssue" class="git-card__hint" role="status">Loading issue details…</p>
        <GitHubFailureCallout v-if="issueError" :message="issueError" />
        <template v-if="issueDetail">
          <p class="github-projects__meta">
            {{ issueDetail.state }}<template v-if="issueDetail.author"> · Opened by {{ issueDetail.author }}</template>
          </p>
          <p v-if="issueDetail.labels?.length" class="github-projects__meta">
            Labels · {{ issueDetail.labels.join(", ") }}
          </p>
          <div v-if="canStartIssueDevelopment" class="github-projects__actions">
            <button
              type="button"
              class="button button--ghost button--small"
              title="Create a branch and a workspace for this issue"
              @click="store.openGitHubIssueDevelopment(issueDetail)"
            >
              Start development
            </button>
          </div>
        </template>
        <div
          v-if="
            selectedItem.type === 'DRAFT_ISSUE' &&
            selected &&
            store.getApi()?.githubQuickFixCreate &&
            !store.getApi()?.isRemote
          "
          class="github-projects__actions"
        >
          <button
            type="button"
            class="button button--ghost button--small"
            title="Create a branch and a workspace for this draft"
            @click="store.openGitHubProjectDraftDevelopment(connectionId, selected, selectedItem)"
          >
            Start development
          </button>
        </div>
        <p v-if="selectedItem.draftDetail?.author" class="github-projects__meta">
          Created by {{ selectedItem.draftDetail.author }}
        </p>
        <pre v-if="itemBody" class="github-projects__issue-body">{{ itemBody }}</pre>
        <p v-if="selectedItem.draftDetail?.truncated" class="git-card__hint">
          Showing the beginning of the draft description.
        </p>
        <p v-if="loadingPr" class="git-card__hint" role="status">Loading pull request details…</p>
        <GitHubFailureCallout v-if="prError" :message="prError" />
        <template v-if="prDetail">
          <p class="github-projects__meta">
            {{ prDetail.state }}<template v-if="prDetail.draft"> · Draft</template> · {{ prDetail.sourceBranch }} →
            {{ prDetail.targetBranch }}
          </p>
          <div class="github-projects__actions">
            <button
              v-if="prDetail.state === 'open'"
              type="button"
              :class="['button', 'button--small', openingPr === 'review' && 'button--busy']"
              :disabled="!!openingPr"
              title="Open this pull request for review in its own worktree"
              @click="openPullRequest(true)"
            >
              {{ openingPr === "review" ? "Opening…" : "Review in worktree" }}
            </button>
            <button
              v-if="prDetail.state === 'open' && prDetail.canWorkHere"
              type="button"
              :class="['button', 'button--ghost', 'button--small', openingPr === 'work' && 'button--busy']"
              :disabled="!!openingPr"
              title="Open this pull request on its own branch, to keep working on it"
              @click="openPullRequest(false)"
            >
              {{ openingPr === "work" ? "Opening…" : "Work here" }}
            </button>
            <button
              v-if="store.getApi()?.githubQuickFixCreate && !store.getApi()?.isRemote"
              type="button"
              class="button button--ghost button--small"
              :disabled="!!openingPr"
              title="Create a new branch and a workspace based on this pull request"
              @click="store.openGitHubPullRequestDevelopment(connectionId, prDetail)"
            >
              Start development
            </button>
          </div>
          <pre v-if="prDetail.body" class="github-projects__issue-body">{{ prDetail.body }}</pre>
        </template>
      </article>
      <div v-if="board.nextCursor" class="github-projects__more">
        <button
          class="button button--ghost button--small"
          type="button"
          :disabled="boardBusy"
          title="Load the next cards of this project"
          @click="loadFromToolbar(board.nextCursor)"
        >
          Load more cards
        </button>
      </div>
    </template>
    <p v-else-if="loading" class="git-card__hint" role="status">Loading GitHub project…</p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import type { GitHubIssue } from "../../../electron/shared/github-issue.js";
import type { GitHubPullRequestLookup } from "../../../electron/shared/github-pr-lookup.js";
import {
  gitHubProjectPageRetryMessage,
  type GitHubProjectBoard,
  type SavedGitHubProject,
} from "../../../electron/shared/github-project.js";
import CustomSelect from "../common/CustomSelect.vue";
import type { GitHubProjectsNavigation } from "../../stores/github-projects-navigation.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { canStartProviderIssueDevelopment } from "../../lib/issue-development.js";
import { rlog } from "../../lib/renderer-log.js";

type Card = GitHubProjectBoard["items"][number];
interface Account {
  id: string;
  enabled?: boolean;
  accessDenied?: boolean;
  connectionScopeRevision?: number;
  label?: string;
  hostUrl?: string;
  apiBaseUrl?: string;
  currentUserLogin?: string;
  tokenRef?: string;
  repositoryFilters?: string[];
  ownerFilters?: string[];
  projects?: SavedGitHubProject[];
}

const props = defineProps<{ connections: Account[]; initialView?: GitHubProjectsNavigation | null }>();
const emit = defineEmits<{ "view-consumed": [view: GitHubProjectsNavigation] }>();
const store = useAppStore();
const canStartIssueDevelopment = computed(() =>
  canStartProviderIssueDevelopment("github", store.getApi(), store.payload),
);
const notifications = useNotificationStore();
const accountOptions = computed(() =>
  props.connections
    .filter((account) => account.enabled !== false && account.accessDenied !== true)
    .map((account) => ({ value: account.id, label: account.label || account.id })),
);
const connectionId = ref(props.initialView?.connectionId || "");
const account = computed(() =>
  props.connections.find(
    (entry) => entry.id === connectionId.value && entry.enabled !== false && entry.accessDenied !== true,
  ),
);
const accountScope = computed(() => {
  const entry = account.value;
  return entry
    ? JSON.stringify([
        store.myActiveProfileId || "default",
        entry.id,
        entry.connectionScopeRevision,
        entry.hostUrl,
        entry.apiBaseUrl,
        entry.currentUserLogin,
        entry.tokenRef,
        entry.repositoryFilters,
        entry.ownerFilters,
      ])
    : "";
});
const projectOverride = ref<{ scope: string; projects: SavedGitHubProject[] }>();
const projects = computed(() =>
  projectOverride.value?.scope === accountScope.value ? projectOverride.value.projects : account.value?.projects || [],
);
watch(
  accountScope,
  () => {
    projectOverride.value = undefined;
  },
  { flush: "sync" },
);
watch(
  () => account.value?.projects,
  () => {
    projectOverride.value = undefined;
  },
);
const key = (view: Pick<SavedGitHubProject, "projectId" | "viewId">) => JSON.stringify([view.projectId, view.viewId]);
const projectKey = ref(props.initialView ? key(props.initialView) : "");
const projectOptions = computed(() =>
  projects.value.map((view) => ({
    value: key(view),
    label: view.viewName ? `${view.title} · ${view.viewName}` : view.title,
  })),
);
const selected = computed(() => projects.value.find((view) => key(view) === projectKey.value));
const preferenceKey = computed(() => {
  const view = selected.value;
  return view
    ? `strideterm.github-project-view.${encodeURIComponent(
        JSON.stringify([
          store.myActiveProfileId || "default",
          connectionId.value,
          view.accountId,
          view.url,
          projectKey.value,
        ]),
      )}`
    : "";
});
const board = ref<GitHubProjectBoard | null>(null);
const loading = ref(false);
const error = ref("");
const manage = ref(false);
const managing = ref(false);
// Which manage button started the running request, so only that one shows its busy label.
const managingAction = ref<"attach" | "detach" | "">("");
const url = ref("");
const filter = ref("");
const mine = ref(false);
const repository = ref("");
const savedRepository = ref("");
const repositoryFromNavigation = ref(false);
const fieldId = ref("");
const selectedItem = ref<Card | null>(null);
const requestedDraftId = ref<string>();

function selectCard(item: Card) {
  requestedDraftId.value = undefined;
  selectedItem.value = item;
}

function openRequestedDraft() {
  const draft = board.value?.items.find(({ id, type }) => id === requestedDraftId.value && type === "DRAFT_ISSUE");
  const direct = board.value?.sourceDraft;
  if (draft) selectCard(draft);
  else if (direct?.id === requestedDraftId.value && direct?.type === "DRAFT_ISSUE") selectCard(direct);
}
// Which button started the open, so only that one shows "Opening…".
const openingPr = ref<"review" | "work" | "">("");
const prDetail = ref<GitHubPullRequestLookup | null>(null);
const loadingPr = ref(false);
const prError = ref("");
const projectScope = computed(() =>
  accountScope.value && preferenceKey.value ? JSON.stringify([accountScope.value, preferenceKey.value]) : "",
);
const loadedBoardScope = ref("");
const issueDetail = ref<GitHubIssue | null>(null);
const loadingIssue = ref(false);
const issueError = ref("");
const choosingField = ref(false);
const clearingField = ref(false);
const savingField = ref(false);
const boardBusy = computed(() => loading.value || savingField.value);
let pendingFieldWrite: { promise: Promise<unknown>; accountScope: string; projectId: string } | null = null;
const targetOptionId = ref("");
const dropColumnId = ref("");
const fieldConfirmButton = ref<HTMLButtonElement | null>(null);
let draggedCard: { item: Card; board: GitHubProjectBoard; fieldId: string } | null = null;
const fieldNotice = ref("");
// The notice reports a failure (warning callout), not a success.
const fieldNoticeFailed = ref(false);

const itemBody = computed(() => issueDetail.value?.body || selectedItem.value?.draftDetail?.body || "");
const canManage = computed(() => typeof store.getApi()?.manageGitHubProject === "function");
let boardRead: AbortController | undefined;
const loadedCursors = new Set<string>();
const unavailableCardIds = new Set<string>();

const repositoryOptions = computed(() => {
  const names = new Map<string, string>();
  for (const item of board.value?.items ?? []) {
    if (item.repository) names.set(item.repository.toLowerCase(), item.repository);
  }
  if (repository.value) names.set(repository.value.toLowerCase(), repository.value);
  return [
    { value: "", label: "All repositories" },
    ...Array.from(names.values())
      .sort()
      .map((name) => ({ value: name, label: name })),
  ];
});
const selectedField = computed(() =>
  board.value?.layout !== "TABLE_LAYOUT" && board.value?.layout !== "ROADMAP_LAYOUT"
    ? (board.value?.fields.find((field) => field.id === fieldId.value) ??
      board.value?.fields.find((field) => field.name === "Status") ??
      board.value?.fields[0])
    : undefined,
);
function editableFieldFor(item: Card | null) {
  if (
    !item ||
    item.fieldsPartial ||
    board.value?.viewerCanUpdate !== true ||
    !store.getApi()?.setGitHubProjectCardField
  ) {
    return undefined;
  }
  const field = selectedField.value ?? board.value.fields.find((entry) => entry.name === "Status");
  const current = field ? item.fields[field.id] : undefined;
  return field && (!current || field.options.some((option) => option.id === current)) ? field : undefined;
}

const editableField = computed(() => editableFieldFor(selectedItem.value));

function canDragCard(item: Card): boolean {
  return Boolean(selectedField.value && editableFieldFor(item) && !boardBusy.value);
}

function startCardDrag(event: DragEvent, item: Card) {
  endCardDrag();
  const field = selectedField.value;
  if (!field || !board.value || !canDragCard(item)) {
    event.preventDefault();
    return;
  }
  draggedCard = { item, board: board.value, fieldId: field.id };
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", "GitHub project card");
  }
}

function endCardDrag() {
  draggedCard = null;
  dropColumnId.value = "";
}

function canDropCard(columnId: string) {
  const field = selectedField.value;
  return Boolean(
    draggedCard &&
    draggedCard.board === board.value &&
    field &&
    field.id === draggedCard.fieldId &&
    canDragCard(draggedCard.item) &&
    draggedCard.item.fields[field.id] !== columnId &&
    field.options.some((option) => option.id === columnId),
  );
}

function onCardDragOver(event: DragEvent, columnId: string) {
  if (!canDropCard(columnId)) return;
  event.preventDefault();
  dropColumnId.value = columnId;
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
}

function onColumnDragLeave(event: DragEvent, columnId: string) {
  if (
    event.currentTarget instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    event.currentTarget.contains(event.relatedTarget)
  )
    return;
  if (dropColumnId.value === columnId) dropColumnId.value = "";
}

function onCardDrop(event: DragEvent, columnId: string) {
  const source = draggedCard;
  const allowed = canDropCard(columnId);
  endCardDrag();
  if (!source || !allowed) return;
  event.preventDefault();
  selectedItem.value = source.item;
  clearingField.value = false;
  targetOptionId.value = columnId;
  choosingField.value = true;
  void nextTick(() => fieldConfirmButton.value?.focus());
}

const targetOption = computed(() =>
  clearingField.value
    ? { id: null, name: "Not set" }
    : editableField.value?.options.find((option) => option.id === targetOptionId.value),
);

function startClearingField() {
  clearingField.value = true;
  choosingField.value = true;
}

function cancelFieldChange() {
  choosingField.value = false;
  clearingField.value = false;
  targetOptionId.value = "";
}

watch([selectedItem, editableField], cancelFieldChange, { flush: "sync" });
watch(selectedItem, () => {
  fieldNotice.value = "";
});

async function saveProjectField() {
  const item = selectedItem.value;
  const field = editableField.value;
  const view = selected.value;
  const currentBoard = board.value;
  const target = targetOption.value;
  const api = store.getApi();
  if (!item || !field || !view || !currentBoard || !target || !api?.setGitHubProjectCardField || boardBusy.value)
    return;
  const accountId = connectionId.value;
  const scope = projectScope.value;
  if (!scope || scope !== loadedBoardScope.value) return;
  const expectedOptionId = item.fields[field.id] ?? null;
  if (target.id === expectedOptionId) return;
  savingField.value = true;
  fieldNotice.value = "";
  fieldNoticeFailed.value = false;
  try {
    const write = api.setGitHubProjectCardField({
      connectionId: accountId,
      projectId: view.projectId,
      viewId: view.viewId,
      itemId: item.id,
      expectedItemType: item.type,
      ...(item.contentId && { expectedContentId: item.contentId }),
      fieldId: field.id,
      fieldName: field.name,
      expectedOptionId,
      expectedOptionName: field.options.find((option) => option.id === expectedOptionId)?.name ?? null,
      targetOptionId: target.id,
      targetOptionName: target.id === null ? null : target.name,
    });
    pendingFieldWrite = { promise: write, accountScope: accountScope.value, projectId: view.projectId };
    const result = await write;
    if (scope !== projectScope.value || selected.value !== view || board.value !== currentBoard) return;
    if (result.viewerCanUpdate === false) currentBoard.viewerCanUpdate = false;
    if (result.fieldChanged || result.optionId === null) delete item.fields[field.id];
    else if (result.optionId !== undefined) item.fields[field.id] = result.optionId;
    if (result.state === "uncertain" || result.fieldChanged) item.fieldsPartial = true;
    const rejectedText =
      result.state === "rejected"
        ? result.viewerCanUpdate === false
          ? "GitHub reports read-only access. The current value is shown."
          : result.rejectionMessage || "GitHub rejected the change. The current value is shown."
        : "";
    const failure =
      result.state === "uncertain"
        ? "GitHub could not confirm the change. Refresh the project before trying again."
        : result.fieldChanged
          ? "The field or option changed on GitHub. Refresh the project before editing this card."
          : result.state === "rejected"
            ? rejectedText
            : result.state === "confirmed"
              ? ""
              : "The field changed on GitHub. Review its current value before trying again.";
    if (failure) {
      // Returned as a result, not thrown: log it here (no values), and never let it look like success.
      rlog("warn", "[github-project] field change did not succeed", {
        action: "set-field",
        connectionId: accountId,
        projectId: view.projectId,
        kind: result.fieldChanged ? "field-changed" : result.state,
      });
    }
    if (selectedItem.value !== item) {
      // The card was closed or replaced while the write was in flight: the outcome must still reach the user.
      if (failure) notifications.showError(`Could not change ${field.name.toLowerCase()} of ${item.title}`, failure);
      else notifications.pushEphemeralToast({ title: "Project field updated", body: item.title });
      return;
    }
    fieldNotice.value = failure || "Project field updated.";
    fieldNoticeFailed.value = Boolean(failure);
  } catch (cause) {
    const message = userFacingMessage(cause, "GitHub could not update this card.");
    if (selectedItem.value === item) {
      fieldNotice.value = message;
      fieldNoticeFailed.value = true;
    } else {
      notifications.showError(`Could not change ${field.name.toLowerCase()} of ${item.title}`, message);
    }
  } finally {
    pendingFieldWrite = null;
    savingField.value = false;
    if (selectedItem.value === item) cancelFieldChange();
  }
}

const itemProjectFields = computed(() => {
  const item = selectedItem.value;
  if (!item || !board.value) return [];
  return board.value.fields.flatMap((field) => {
    const optionId = item.fields[field.id];
    const visible = optionId || field.id === selectedField.value?.id || field.name === "Status";
    if (!visible) return [];
    const option = field.options.find((entry) => entry.id === optionId);
    return [
      {
        id: field.id,
        name: field.name,
        value: option?.name ?? (optionId || item.fieldsPartial ? "Unavailable" : "Not set"),
      },
    ];
  });
});
const columns = computed(() => {
  const match = filter.value.toLowerCase();
  const items = (board.value?.items || []).filter(
    (item) =>
      (!repository.value || item.repository?.toLowerCase() === repository.value.toLowerCase()) &&
      (!mine.value || item.assignees.includes(board.value?.viewer || "")) &&
      (!match || `${item.title} ${item.repository || ""} #${item.number || ""}`.toLowerCase().includes(match)),
  );
  const field = selectedField.value;
  if (!field) return [{ id: "cards", name: "", items }];
  const ids = new Set(field.options.map((option) => option.id));
  const fieldLabel = field.name.toLowerCase();
  const noValue = items.filter((item) => !ids.has(item.fields[field.id] || ""));
  return [
    ...field.options.map((option) => ({
      ...option,
      items: items.filter((item) => item.fields[field.id] === option.id),
    })),
    {
      id: "empty",
      name: `No ${fieldLabel}`,
      items: noValue.filter((item) => !item.fieldsPartial && !item.fields[field.id]),
    },
    {
      id: "unavailable",
      name: `${field.name} unavailable`,
      items: noValue.filter((item) => item.fieldsPartial || item.fields[field.id]),
    },
  ].filter((column) => column.id !== "unavailable" || column.items.length);
});

// Column colours follow the Jira board for GitHub's usual status names (exact matches only, so "Not done" stays
// neutral); every other column is neutral.
function columnTone(column: { id: string; name: string }) {
  if (column.id === "unavailable") return "failed";
  if (/^(done|closed|complete|completed|merged|shipped|released)$/i.test(column.name.trim())) return "success";
  if (/^(in progress|in review|review|doing)$/i.test(column.name.trim())) return "review";
  return "muted";
}

function itemLabel(item: Card): string {
  if (item.type === "DRAFT_ISSUE") return "Draft issue";
  const type = item.type === "ISSUE" ? "Issue" : item.draft ? "Draft PR" : "PR";
  return `${type} · ${item.repository || ""} #${item.number || ""}`;
}

function loadFromToolbar(cursor?: string | null) {
  if (!boardBusy.value) void load(cursor ?? undefined);
}

async function load(cursor?: string) {
  const view = selected.value;
  const scope = projectScope.value;
  const api = store.getApi();
  if (!view || !scope || !api?.getGitHubProjectBoard) return;
  boardRead?.abort();
  const controller = new AbortController();
  boardRead = controller;
  const current = () => !controller.signal.aborted && scope === projectScope.value;
  const accountId = connectionId.value;
  endCardDrag();
  loading.value = true;
  error.value = "";
  if (!cursor) {
    const direct = board.value?.sourceDraft;
    if (!requestedDraftId.value && direct && direct.id === selectedItem.value?.id) {
      requestedDraftId.value = direct.id;
    }
    loadedCursors.clear();
    unavailableCardIds.clear();
    selectedItem.value = null;
    board.value = null;
    loadedBoardScope.value = "";
  }
  try {
    if (pendingFieldWrite?.accountScope === accountScope.value && pendingFieldWrite.projectId === view.projectId) {
      await pendingFieldWrite.promise.catch(() => undefined);
      if (!current()) return;
    }
    const sourceDraftId = cursor ? undefined : requestedDraftId.value;
    const next = await api.getGitHubProjectBoard(
      {
        connectionId: accountId,
        projectId: view.projectId,
        viewId: view.viewId,
        cursor,
        ...(sourceDraftId && { sourceDraftId }),
      },
      controller.signal,
    );
    if (!current()) return;
    if (cursor && board.value && next.url !== board.value.url) {
      error.value = gitHubProjectPageRetryMessage;
      return;
    }
    const items = new Map((cursor ? board.value?.items || [] : []).map((item) => [item.id, item]));
    const previousDirect = cursor ? board.value?.sourceDraft : undefined;
    for (const itemId of next.hiddenItemIds || []) unavailableCardIds.add(itemId);
    const receivedDraft = next.sourceDraft;
    const draftMatchesRequest = receivedDraft?.id === sourceDraftId && receivedDraft?.type === "DRAFT_ISSUE";
    let conflictingCard = Boolean(receivedDraft && !draftMatchesRequest);
    for (const item of next.items) {
      if (unavailableCardIds.has(item.id)) continue;
      const previous = items.get(item.id) ?? (previousDirect?.id === item.id ? previousDirect : undefined);
      if (previous && (previous.type !== item.type || (previous.contentId && previous.contentId !== item.contentId))) {
        unavailableCardIds.add(item.id);
        conflictingCard = true;
      } else {
        items.set(item.id, item);
      }
    }
    for (const itemId of unavailableCardIds) items.delete(itemId);
    const retainedDraft = previousDirect && !items.has(previousDirect.id) ? previousDirect : undefined;
    const direct = draftMatchesRequest ? receivedDraft : retainedDraft;
    const sourceDraft = direct && !unavailableCardIds.has(direct.id) ? direct : undefined;
    loadedBoardScope.value = scope;
    if (selectedItem.value) {
      const current = selectedItem.value;
      selectedItem.value = items.get(current.id) ?? (sourceDraft?.id === current.id ? sourceDraft : null);
    }
    if (cursor) loadedCursors.add(cursor);
    const repeatedCursor = next.nextCursor !== null && loadedCursors.has(next.nextCursor);
    board.value = {
      ...next,
      sourceDraft,
      items: Array.from(items.values()),
      partial: Boolean(board.value?.partial || next.partial || repeatedCursor || conflictingCard),
      nextCursor: repeatedCursor ? null : next.nextCursor,
      viewerCanUpdate: board.value?.viewerCanUpdate === false ? false : next.viewerCanUpdate,
    };
    openRequestedDraft();
  } catch (cause) {
    if (!current()) return;
    error.value = userFacingMessage(cause, "GitHub could not load this project.");
    if (cursor && board.value && error.value === gitHubProjectPageRetryMessage) return;
    board.value = null;
    selectedItem.value = null;
  } finally {
    if (boardRead === controller) {
      boardRead = undefined;
      if (current()) loading.value = false;
    }
  }
}

watch([selectedItem, projectScope], async ([item, scope], _previous, onCleanup) => {
  issueDetail.value = null;
  issueError.value = "";
  loadingIssue.value = false;
  const api = store.getApi();
  if (!scope || loadedBoardScope.value !== scope || item?.type !== "ISSUE" || !item.url || !api?.searchGitHubIssues)
    return;
  const accountId = connectionId.value;

  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const current = () => !controller.signal.aborted && scope === projectScope.value;
  loadingIssue.value = true;
  try {
    const result = await api.searchGitHubIssues(
      { connectionId: accountId, query: item.url, includeBody: true },
      controller.signal,
    );
    if (!current()) return;
    const [issue] = result.issues;
    if (
      !result.exact ||
      result.issues.length !== 1 ||
      issue.connectionId !== accountId ||
      (item.contentId && issue.nodeId !== item.contentId) ||
      issue.url.toLowerCase() !== item.url.toLowerCase() ||
      issue.number !== item.number ||
      issue.repository.toLowerCase() !== item.repository?.toLowerCase()
    ) {
      throw new Error("GitHub did not return this issue. Refresh the project to update the card.");
    }
    issueDetail.value = issue;
  } catch (cause) {
    if (current()) issueError.value = userFacingMessage(cause, "GitHub could not load this issue.");
  } finally {
    if (current()) loadingIssue.value = false;
  }
});

watch([selectedItem, projectScope], async ([item, scope], _previous, onCleanup) => {
  prDetail.value = null;
  prError.value = "";
  loadingPr.value = false;
  const api = store.getApi();
  if (
    !scope ||
    loadedBoardScope.value !== scope ||
    item?.type !== "PULL_REQUEST" ||
    !item.url ||
    !api?.lookupGitHubPullRequest
  )
    return;
  const accountId = connectionId.value;
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const current = () => !controller.signal.aborted && scope === projectScope.value;
  loadingPr.value = true;
  try {
    const target = await api.lookupGitHubPullRequest(
      { connectionId: accountId, reference: item.url },
      controller.signal,
    );
    if (!current()) return;
    const accountPrefix = `${accountId}:`;
    if (
      target.webUrl.toLowerCase() !== item.url.toLowerCase() ||
      target.repository.toLowerCase() !== item.repository?.toLowerCase() ||
      target.number !== item.number ||
      (item.contentId && target.pullRequestNodeId !== item.contentId) ||
      !target.prKey.startsWith(accountPrefix) ||
      target.prKey.slice(accountPrefix.length).toLowerCase() !== `${target.repository.toLowerCase()}:${target.number}`
    ) {
      throw new Error("GitHub did not return this pull request. Refresh the project to update the card.");
    }
    prDetail.value = target;
  } catch (cause) {
    if (current()) prError.value = userFacingMessage(cause, "GitHub could not load this pull request.");
  } finally {
    if (current()) loadingPr.value = false;
  }
});

async function openPullRequest(forceReview: boolean) {
  const target = prDetail.value;
  if (!target || target.state !== "open" || openingPr.value || (!forceReview && !target.canWorkHere)) return;
  const scope = projectScope.value;
  const api = store.getApi();
  if (!scope || loadedBoardScope.value !== scope || !api?.lookupGitHubPullRequest) return;
  openingPr.value = forceReview ? "review" : "work";
  try {
    const verified = await api.lookupGitHubPullRequest({ connectionId: connectionId.value, reference: target.webUrl });
    if (projectScope.value !== scope || prDetail.value !== target) return;
    if (
      verified.prKey !== target.prKey ||
      verified.state !== "open" ||
      verified.webUrl.toLowerCase() !== target.webUrl.toLowerCase() ||
      (target.pullRequestNodeId && verified.pullRequestNodeId !== target.pullRequestNodeId) ||
      (target.pullRequestRestId !== undefined && verified.pullRequestRestId !== target.pullRequestRestId) ||
      (!forceReview && !verified.canWorkHere)
    ) {
      throw new Error("The GitHub pull request or checkout changed. Refresh the project before opening it.");
    }
    await store.openGitHubPullRequest(verified.prKey, "", {
      forceReview,
      ...(verified.pullRequestNodeId && { expectedNodeId: verified.pullRequestNodeId }),
      ...(verified.pullRequestRestId !== undefined && { expectedRestId: verified.pullRequestRestId }),
    });
  } catch (cause) {
    notifications.showError(
      forceReview ? "Could not open the review" : "Could not open the working checkout",
      userFacingMessage(cause, "GitHub did not return this pull request."),
    );
  } finally {
    openingPr.value = "";
  }
}

async function attach() {
  const accountId = connectionId.value;
  const scope = accountScope.value;
  const api = store.getApi();
  if (!scope || !api?.manageGitHubProject || managing.value) return;
  managing.value = true;
  managingAction.value = "attach";
  error.value = "";
  try {
    const attached = await api.manageGitHubProject({ action: "attach", connectionId: accountId, url: url.value });
    if (accountScope.value !== scope) return;
    projectOverride.value = { scope, projects: attached };
    const last = attached.at(-1);
    if (last && accountId === connectionId.value) {
      projectKey.value = key(last);
      url.value = "";
    }
  } catch (cause) {
    if (accountScope.value !== scope) return;
    error.value = userFacingMessage(cause, "GitHub could not verify the project.");
  } finally {
    managing.value = false;
    managingAction.value = "";
  }
}

async function detach() {
  const view = selected.value;
  const accountId = connectionId.value;
  const scope = accountScope.value;
  const api = store.getApi();
  if (!view || !scope || !api?.manageGitHubProject || managing.value) return;
  managing.value = true;
  managingAction.value = "detach";
  try {
    const remaining = await api.manageGitHubProject({
      action: "remove",
      connectionId: accountId,
      projectId: view.projectId,
      viewId: view.viewId,
    });
    if (accountScope.value !== scope) return;
    projectOverride.value = { scope, projects: remaining };
  } catch (cause) {
    if (accountScope.value !== scope) return;
    error.value = userFacingMessage(cause, "Could not remove the project view.");
  } finally {
    managing.value = false;
    managingAction.value = "";
  }
}

function setRepository(value: string | number) {
  if (typeof value !== "string") return;
  repositoryFromNavigation.value = false;
  savedRepository.value = value;
  repository.value = value;
}

function showWholeProject() {
  if (repositoryFromNavigation.value) {
    repositoryFromNavigation.value = false;
    repository.value = "";
    return;
  }
  setRepository("");
}

let appliedNavigation: GitHubProjectsNavigation | undefined;
let preparedProjectScope = "";

function applyRepositoryFromNavigation(): boolean {
  const view = props.initialView;
  if (
    !view ||
    view === appliedNavigation ||
    !selected.value ||
    view.connectionId !== connectionId.value ||
    key(view) !== projectKey.value
  ) {
    return false;
  }
  appliedNavigation = view;
  selectedItem.value = null;
  repository.value = view.repository;
  repositoryFromNavigation.value = true;
  requestedDraftId.value = view.draftItemId;
  openRequestedDraft();
  emit("view-consumed", view);
  return true;
}

watch(
  accountOptions,
  (options) => {
    if (!options.some((option) => option.value === connectionId.value)) connectionId.value = options[0]?.value || "";
  },
  { immediate: true },
);
watch(
  projectOptions,
  (options) => {
    if (!options.some((option) => option.value === projectKey.value)) projectKey.value = options[0]?.value || "";
  },
  { immediate: true },
);
watch(
  [connectionId, projectKey, projectScope],
  () => {
    preparedProjectScope = projectScope.value;
    boardRead?.abort();
    endCardDrag();
    filter.value = "";
    mine.value = false;
    fieldId.value = "";
    savedRepository.value = "";
    if (preferenceKey.value) {
      try {
        const saved = JSON.parse(localStorage.getItem(preferenceKey.value) || "null");
        filter.value = typeof saved?.filter === "string" ? saved.filter : "";
        mine.value = saved?.mine === true;
        fieldId.value = typeof saved?.fieldId === "string" ? saved.fieldId : "";
        savedRepository.value = typeof saved?.repository === "string" ? saved.repository : "";
      } catch {
        // Preferences are optional when browser storage is unavailable or invalid.
      }
    }
    board.value = null;
    loadedBoardScope.value = "";
    selectedItem.value = null;
    requestedDraftId.value = undefined;
    repository.value = savedRepository.value;
    repositoryFromNavigation.value = false;
    applyRepositoryFromNavigation();
    loading.value = false;
    error.value = "";
    if (!selected.value) return;
    const navigation = props.initialView;
    if (
      navigation &&
      navigation !== appliedNavigation &&
      (navigation.connectionId !== connectionId.value || key(navigation) !== projectKey.value) &&
      hasNavigationDestination(navigation)
    ) {
      return;
    }
    void load();
  },
  { immediate: true },
);
watch([filter, mine, fieldId, savedRepository], () => {
  if (!preferenceKey.value) return;
  try {
    localStorage.setItem(
      preferenceKey.value,
      JSON.stringify({
        filter: filter.value,
        mine: mine.value,
        fieldId: fieldId.value,
        repository: savedRepository.value,
      }),
    );
  } catch {
    // The current view remains usable without browser storage.
  }
});
function hasNavigationDestination(view: GitHubProjectsNavigation): boolean {
  const destination = props.connections.find(
    (entry) => entry.id === view.connectionId && entry.enabled !== false && entry.accessDenied !== true,
  );
  const views = view.connectionId === connectionId.value ? projects.value : destination?.projects;
  return Boolean(destination && views?.some((project) => key(project) === key(view)));
}

function consumeUnavailableNavigation(view: GitHubProjectsNavigation): boolean {
  if (hasNavigationDestination(view)) return false;
  notifications.showError(
    "Could not open GitHub Projects",
    "The requested project view is unavailable for this account.",
  );
  emit("view-consumed", view);
  return true;
}

watch(
  () => props.initialView,
  (view) => {
    if (!view || consumeUnavailableNavigation(view)) return;
    if (view.connectionId === connectionId.value && key(view) === projectKey.value) {
      if (preparedProjectScope === projectScope.value && applyRepositoryFromNavigation() && requestedDraftId.value) {
        void load();
      }
      return;
    }
    connectionId.value = view.connectionId;
    projectKey.value = key(view);
  },
);
if (props.initialView) consumeUnavailableNavigation(props.initialView);
onBeforeUnmount(() => {
  boardRead?.abort();
});
</script>

<style scoped>
/* Inset and caption size of the inbox list tabs; the board follows the Jira board (jira-inbox.css). */
.github-projects {
  display: grid;
  align-content: start;
  gap: 10px;
  min-width: 0;
  padding: 10px 20px 20px;
  overflow: auto;
  font-size: 12px;
}
.github-projects > p,
.github-projects__preview p {
  margin: 0;
}
.github-projects__toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
/* One control height for selects, inputs and buttons in a toolbar row. */
.github-projects__toolbar input,
.github-projects__toolbar :deep(.custom-select__button),
.github-projects__toolbar > .button {
  box-sizing: border-box;
  height: 28px;
  font-size: 12px;
}
/* Field look of the inbox toolbars (.github-pr-lookup__form). */
.github-projects__toolbar input,
.github-projects__toolbar :deep(.custom-select__button),
.github-projects__url input {
  padding: 0 8px;
  border-radius: 6px;
  background: var(--panel);
}
.github-projects__toolbar > .button {
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  white-space: nowrap;
}
.github-projects__toolbar .custom-select {
  --cs-width: auto;
  min-width: 150px;
  max-width: min(260px, 100%);
}
.github-projects__search {
  width: 200px;
  max-width: 100%;
}
.github-projects__toolbar > .check-label {
  white-space: nowrap;
}
.github-projects__manage-toggle,
.github-projects__open {
  margin-left: auto;
  text-decoration: none;
}

.github-projects__manage {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
}
.github-projects__url {
  flex: 0 1 420px;
  min-width: min(240px, 100%);
}
.github-projects__url input {
  box-sizing: border-box;
  height: 28px;
  font-size: 12px;
}
.github-projects__manage-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.github-projects__manage-actions .button {
  box-sizing: border-box;
  height: 28px;
  padding: 0 12px;
  font-size: 12px;
  white-space: nowrap;
}

.github-projects__columns {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.github-projects__columns--board {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  align-items: start;
}
.github-projects__column {
  --tone: var(--status-muted);
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: rgba(var(--tint), 0.015);
}
.github-projects__columns--board .github-projects__column {
  border-top: 3px solid var(--tone);
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--tone) 10%, transparent), transparent 160px),
    rgba(var(--tint), 0.015);
}
.github-projects__column[data-tone="success"] {
  --tone: var(--status-success);
}
.github-projects__column[data-tone="review"] {
  --tone: var(--status-review);
}
.github-projects__column[data-tone="failed"] {
  --tone: var(--danger);
}
.github-projects__column-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 12px 9px;
}
.github-projects__column-header h3 {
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
.github-projects__column-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--tone);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tone) 24%, transparent);
}
.github-projects__column-count {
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
.github-projects__column-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
}
.github-projects__column-header + .github-projects__column-cards {
  padding-top: 2px;
}
.github-projects__empty {
  margin: 0;
  padding: 18px 8px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  color: var(--muted);
  text-align: center;
}
.github-projects__card {
  --card-tone: var(--status-success);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 10px 11px 9px 14px;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-card);
  box-shadow: var(--shadow);
  color: var(--text);
  font: inherit;
  text-align: left;
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    box-shadow 0.12s ease,
    transform 0.12s ease;
}
.github-projects__card[data-type="PULL_REQUEST"] {
  --card-tone: var(--status-merged);
}
.github-projects__card[data-type="DRAFT_ISSUE"] {
  --card-tone: var(--status-muted);
}
.github-projects__card::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
  background: var(--card-tone);
}
.github-projects__card:hover {
  border-color: color-mix(in srgb, var(--card-tone) 50%, var(--border));
  box-shadow: var(--menu-shadow);
  transform: translateY(-1px);
}
.github-projects__card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.github-projects__card[aria-current="true"] {
  border-color: var(--accent);
}
.github-projects__card strong {
  font-size: var(--font-size-body);
  font-weight: 500;
  line-height: 1.4;
}
/* Above the title on screen, after it in the accessible name. */
.github-projects__card-key {
  order: -1;
  color: var(--muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
}
.github-projects__card-footer {
  padding-top: 6px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 11px;
}
.github-projects__drop-target {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.github-projects__more {
  display: flex;
  justify-content: center;
}

.github-projects__preview {
  gap: 10px;
}
.github-projects__preview .section-head {
  align-items: flex-start;
  flex-wrap: wrap;
}
.github-projects__preview h3 {
  margin: 0;
  font-size: 14px;
}
.github-projects__preview a {
  text-decoration: none;
}
.github-projects__meta {
  color: var(--muted);
}
.github-projects__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.github-projects__card-fields {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
}
.github-projects__card-fields > div {
  display: contents;
}
.github-projects__card-fields dt {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.github-projects__card-fields dd {
  margin: 0;
}
.github-projects__confirm {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}
.github-projects__confirm .custom-select {
  --cs-width: min(260px, 100%);
}
.github-projects__confirm :deep(.custom-select__button) {
  box-sizing: border-box;
  height: 28px;
  padding: 0 8px;
  font-size: 12px;
}
.github-projects__change {
  overflow-wrap: anywhere;
}
.github-projects__issue-body {
  margin: 0;
  padding: 8px 10px;
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* Phones (portrait and landscape): touch-sized controls (36px like .azure-inbox__tool) and the Jira phone board,
   whose columns scroll sideways with snap and show the next column's edge. */
@media (max-width: 768px), (max-height: 500px) {
  .github-projects {
    grid-template-columns: minmax(0, 1fr);
    padding: 8px 12px 16px;
  }
  .github-projects__toolbar input,
  .github-projects__toolbar :deep(.custom-select__button),
  .github-projects__toolbar > .button,
  .github-projects__url input,
  .github-projects__manage-actions .button,
  .github-projects__confirm :deep(.custom-select__button) {
    height: 36px;
  }
  .github-projects__toolbar > .check-label {
    min-height: 36px;
  }
  /* Controls fill each wrapped row instead of leaving a ragged right edge. */
  .github-projects__toolbar > * {
    flex: 1 1 auto;
  }
  .github-projects__toolbar > .button {
    justify-content: center;
  }
  .github-projects__url {
    flex: 1 1 260px;
  }
  .github-projects .button--small {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-height: 34px;
    padding: 0 10px;
    font-size: 12px;
  }
  .github-projects__columns--board {
    display: flex;
    align-items: flex-start;
    overflow-x: auto;
    padding-bottom: 6px;
    overscroll-behavior-x: contain;
    scroll-snap-type: x proximity;
    -webkit-overflow-scrolling: touch;
  }
  .github-projects__columns--board .github-projects__column {
    flex: 0 0 min(82%, 280px);
    scroll-snap-align: start;
  }
  .github-projects__card {
    min-height: 44px;
  }
  /* Confirm actions stay a right-aligned row (primary last), not the global stacked footer. */
  .github-projects__confirm .dialog__footer {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
}

/* Narrow phones: full-width fields, paired selects, and no lone right-floating buttons. */
@media (max-width: 560px) {
  .github-projects__toolbar > :is(input, .custom-select) {
    flex-basis: 100%;
    max-width: none;
  }
  /* Repository | column field. */
  .github-projects__toolbar > .github-projects__half {
    flex-basis: calc(50% - 4px);
    min-width: 0;
  }
  .github-projects__search {
    width: 100%;
  }
  .github-projects__manage-toggle,
  .github-projects__open {
    margin-left: 0;
  }
  .github-projects__url {
    flex: 1 1 100%;
  }
  .github-projects__manage-actions,
  .github-projects__manage-actions .button {
    flex: 1 1 auto;
  }
  .github-projects__confirm .custom-select {
    --cs-width: 100%;
  }
  .github-projects__actions > * {
    flex: 1 1 auto;
  }
}
</style>
