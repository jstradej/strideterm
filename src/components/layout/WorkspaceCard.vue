<template>
  <div
    class="workspace-card"
    :class="{
      'workspace-card--active': workspace.active,
      'workspace-card--attention': workspace.attentionCount > 0,
      'workspace-card--attention-fresh': workspace.attentionFresh,
      'workspace-card--sub': workspace.depth > 0,
      'workspace-card--new-branch': workspace.newBranch,
      'workspace-card--pr-completed': workspace.prStatus === 'completed',
      'workspace-card--pr-abandoned': workspace.prStatus === 'abandoned',
      'workspace-card--in-grid': workspace.inGrid,
      'workspace-card--group': workspace.isGroup,
    }"
    :style="`--accent:${workspace.color}${workspace.depth > 0 ? `;margin-left:${workspace.depth * 16}px` : ''}`"
    :title="workspace.title"
    draggable="true"
    @click="$emit('activate')"
    @contextmenu.prevent.stop="$emit('open-menu', $event)"
    @dragstart="$emit('dragstart', $event)"
    @dragover.prevent="$emit('dragover', $event)"
    @drop="$emit('drop', $event)"
  >
    <span class="workspace-card__badge">
      <span v-if="!workspace.isGroup" class="workspace-card__index">{{ workspace.index }}</span><svg
        v-if="workspace.badgeGlyph"
        class="workspace-card__glyph"
        :viewBox="workspace.badgeGlyph === 'automation' ? '0 0 330 330' : '0 0 24 24'"
        aria-hidden="true"
      >
        <path v-for="d in BADGE_GLYPHS[workspace.badgeGlyph]" :key="d" :d="d" /></svg
      ><template v-else>{{ workspace.icon }}</template>
      <span
        v-if="statusDot"
        v-heartbeat="statusDot.heartbeat"
        :class="['workspace-card__status-dot', `workspace-card__status-dot--${statusDot.state}`]"
        :title="statusDot.label"
      ></span>
      <span
        v-if="workspace.cleanupBusy"
        class="workspace-card__cleanup-spinner"
        role="status"
        :aria-label="`Cleaning closed ${workspace.cleanupLabel || 'pull request'} workspaces`"
        title="Cleaning closed pull request workspaces…"
      ></span>
      <span
        v-if="workspace.slotIndex"
        class="workspace-card__slot"
        :title="`Grid slot ${workspace.slotIndex}${workspace.slotIndex <= 4 ? ` — focus with Alt+${workspace.slotIndex}` : ''}`"
        >{{ workspace.slotIndex }}</span
      >
    </span>
    <button
      v-if="!workspace.isGroup"
      type="button"
      draggable="false"
      class="workspace-card__star"
      :class="{ 'workspace-card__star--active': workspace.starred }"
      :title="
        workspace.starred
          ? 'Remove the star — this workspace will no longer be pinned to the top of the list and is no longer prioritised in the Telegram /task picker.'
          : 'Star this workspace — pins it to the top of the sidebar list and surfaces it first in the Telegram /task workspace picker.'
      "
      @mousedown.stop
      @click.stop="$emit('toggle-star')"
    >
      {{ workspace.starred ? "★" : "☆" }}
    </button>
    <span class="workspace-card__meta" :class="{ 'workspace-card__meta--inline-items': workspace.inlineWorkItems }">
      <span class="workspace-card__title-row">
        <strong>{{ workspace.name }}</strong>
        <GitBranch
          v-if="workspace.worktree && !workspace.badgeGlyph"
          class="workspace-card__worktree"
          :size="11"
          role="img"
          aria-label="Git worktree"
        />
        <svg
          v-if="workspace.isolated"
          class="workspace-card__isolated"
          viewBox="0 0 24 24"
          role="img"
          aria-label="Works in isolation"
          data-testid="workspace-isolated"
        >
          <title>Agents of this workspace run isolated. Each agent tab shows whether it really does.</title>
          <!-- Lucide "shield" (ISC) -->
          <path
            d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"
          />
        </svg>
        <button
          v-if="workspace.checksState === 'failed'"
          type="button"
          class="workspace-card__checks-action"
          aria-label="Open failed pull request checks"
          title="Open failed pull request checks"
          @click.stop="$emit('open-checks')"
        >
          <span class="workspace-card__checks-dot workspace-card__checks-dot--failed"></span>
        </button>
        <span
          v-else-if="workspace.checksState"
          v-heartbeat="workspace.checksState === 'pending'"
          :class="['workspace-card__checks-dot', `workspace-card__checks-dot--${workspace.checksState}`]"
          :title="
            workspace.checksState === 'pending'
              ? 'CI / pipeline checks for this workspace’s pull request are still running.'
              : 'All required CI / pipeline checks for this workspace’s pull request passed.'
          "
        ></span>
        <span v-if="workspace.attentionCount" class="workspace-card__attention" :title="workspace.attentionTooltip">
          🔔<span class="workspace-card__attention-count">{{ workspace.attentionCount }}</span>
        </span>
      </span>
      <small
        class="workspace-card__subline"
        :class="{ 'workspace-card__subline--status': workspace.branchStatus?.summary }"
      >
        <span class="workspace-card__summary"
          >{{ workspace.branchStatus ? workspace.branchStatus.summary : workspace.summary
          }}<span
            v-if="workspace.relativeAge && !workspace.branchStatus"
            class="workspace-card__age"
            :title="`Created ${workspace.relativeAge} ago`"
            >· {{ workspace.relativeAge }}</span
          ></span
        >
        <template v-if="workspace.branchStatus">
          <span
            class="workspace-card__branch-status"
            :class="`workspace-card__branch-status--${workspace.branchStatus.state}`"
            :title="workspace.branchStatus.title"
            ><span aria-hidden="true">{{ BRANCH_MARKS[workspace.branchStatus.state] }}</span>
            {{ workspace.branchStatus.text }}</span
          >
          <span
            v-if="workspace.branchStatus.uncommitted"
            class="workspace-card__uncommitted"
            :title="workspace.branchStatus.title"
            >{{ workspace.branchStatus.uncommitted }}</span
          >
          <span
            v-if="workspace.relativeAge"
            class="workspace-card__age"
            :title="`Created ${workspace.relativeAge} ago`"
            >{{ workspace.relativeAge }}</span
          >
        </template>
        <button
          v-if="workspace.notMerged"
          type="button"
          draggable="false"
          class="workspace-card__not-merged"
          :aria-label="`${workspace.notMerged} not merged`"
          :title="`${workspace.notMerged} ${workspace.notMerged === 1 ? 'branch is' : 'branches are'} not merged. Open Git > Worktrees.`"
          @mousedown.stop
          @click.stop="$emit('open-worktrees')"
        >
          {{ BRANCH_MARKS.unmerged }}{{ workspace.notMerged }}
        </button>
        <span v-if="rightTimestamp" class="workspace-card__last-activity" :title="rightTimestamp.title">{{
          rightTimestamp.relative
        }}</span>
      </small>
      <span v-if="workspace.workItems?.length" class="workspace-card__jira-items" aria-label="Linked Jira issues">
        <a
          v-for="item in workspace.workItems.slice(0, 3)"
          :key="`${item.ref.connectionId}:${item.ref.issueId}`"
          :href="jiraUrl(item)"
          target="_blank"
          rel="noopener noreferrer"
          class="workspace-card__jira-chip"
          :title="`${item.ref.issueKey}${item.status ? ` · ${item.status}` : ''}${item.summary ? ` — ${item.summary}` : ''}`"
          @click.stop.prevent="openJira(item)"
        >
          <strong>{{ item.ref.issueKey }}</strong><span v-if="item.status">{{ item.status }}</span>
        </a>
        <span v-if="workspace.workItems.length > 3" class="workspace-card__jira-more"
          >+{{ workspace.workItems.length - 3 }}</span
        >
      </span>
      <span
        v-if="workspace.githubWorkItems?.length"
        class="workspace-card__jira-items"
        aria-label="Linked GitHub issues"
      >
        <component
          :is="githubIssueUrl(item) ? 'a' : 'span'"
          v-for="item in workspace.githubWorkItems.slice(0, 3)"
          :key="`${item.ref.origin}:${item.ref.connectionId}:${item.ref.issueId}`"
          :href="githubIssueUrl(item)"
          target="_blank"
          rel="noopener noreferrer"
          class="workspace-card__jira-chip"
          :title="`${item.ref.repository}#${item.ref.number} · ${item.status} — ${item.summary}`"
          @click.stop="openGitHubIssue($event, item)"
        >
          <strong>{{ item.ref.repository }}#{{ item.ref.number }}</strong>
        </component>
        <span v-if="workspace.githubWorkItems.length > 3" class="workspace-card__jira-more">
          +{{ workspace.githubWorkItems.length - 3 }}
        </span>
      </span>
      <span v-if="workspace.githubPullRequestSource" class="workspace-card__pr-items">
        <component
          :is="sourcePullRequestUrl ? 'a' : 'span'"
          :href="sourcePullRequestUrl"
          class="workspace-card__jira-chip"
          aria-label="Source pull request"
          target="_blank"
          rel="noopener noreferrer"
          @click.stop
        >
          <strong
            >Source PR {{ workspace.githubPullRequestSource.repository }}#{{
              workspace.githubPullRequestSource.number
            }}</strong
          >
        </component>
      </span>
      <span v-if="workspace.githubPullRequestLink" class="workspace-card__pr-items">
        <a
          class="workspace-card__jira-chip"
          :href="gitHubWorkspacePullRequestUrl(workspace.githubPullRequestLink)"
          :title="linkedPullRequestDescription"
          :aria-label="linkedPullRequestDescription"
          target="_blank"
          rel="noopener noreferrer"
          @click.stop
        >
          <strong>PR #{{ workspace.githubPullRequestLink.number }}</strong>
          <span>{{ linkedPullRequestState }}</span>
          <span v-if="workspace.githubPullRequestLink.checks?.incomplete">· CI incomplete</span>
          <span v-else-if="workspace.githubPullRequestLink.checks?.failed">
            · {{ workspace.githubPullRequestLink.checks.failed }} failed
          </span>
          <span v-else-if="workspace.githubPullRequestLink.checks?.pending">
            · {{ workspace.githubPullRequestLink.checks.pending }} pending
          </span>
          <span v-else-if="workspace.githubPullRequestLink.checks?.passed">
            · {{ workspace.githubPullRequestLink.checks.passed }} passed
          </span>
        </a>
      </span>
    </span>
    <span class="workspace-card__actions">
      <button
        v-if="workspace.active && workspace.kind === 'task' && isTaskRunningState(workspace.taskState)"
        class="workspace-card__action"
        type="button"
        title="Pause the agent task immediately — the Worker / Judge processes keep running but the runner stops sending new prompts. Click Continue (or Reset) afterwards from the Dashboard."
        @click.stop="$emit('task-stop')"
      >
        ⏸
      </button>
      <button
        v-if="
          workspace.active &&
          workspace.kind === 'task' &&
          !isTaskRunningState(workspace.taskState) &&
          workspace.taskState !== 'idle'
        "
        class="workspace-card__action"
        type="button"
        title="Resume the agent task from where it left off — the runner re-prompts the Worker (or Judge) with the orientation prompt and continues the round."
        @click.stop="$emit('task-toggle')"
      >
        ▶
      </button>
      <!-- Kebab menu is always present so the user can edit / delete / star
           an inactive workspace without having to activate it first. CSS
           keeps it hidden until hover (or when the card is active). -->
      <button
        class="workspace-card__action workspace-card__action--menu"
        type="button"
        :title="
          workspace.isGroup
            ? 'Open the group actions menu — Edit or Delete the group.'
            : 'Open the workspace actions menu — Edit, Delete, Star/Unstar, and (for Azure / GitHub / GitLab workspaces) New branch / New worktree / Create task agent shortcuts.'
        "
        @mousedown.stop
        @click.stop="$emit('open-menu', $event)"
      >
        &#x2026;
      </button>
      <span
        v-if="workspace.isGroup"
        :class="['disclosure-chevron', !workspace.collapsed && 'disclosure-chevron--open']"
        data-role="group-chevron"
        aria-hidden="true"
      />
    </span>
  </div>
</template>

<script setup lang="ts">
import {
  gitHubWorkItemOrigin,
  gitHubWorkItemUrl,
  type GitHubWorkItem,
} from "../../../electron/shared/github-work-item.js";
import {
  gitHubWorkspacePullRequestUrl,
  type GitHubWorkspacePullRequest,
  type GitHubPullRequestIdentity,
} from "../../../electron/shared/github-workspace-pr.js";
import { computed } from "vue";
import { GitBranch } from "@lucide/vue";
import { vHeartbeat } from "../../app/heartbeat-directive.js";
import type { CardBranchStatus } from "../../app/workspace-render.js";
import { BADGE_GLYPHS, type WorkspaceBadgeGlyph } from "../../app/workspace-badge-glyphs.js";
import { isTaskRunningState, resolveWorkspaceStatusCue } from "../../app/workspace-status.js";
import { jiraIssueUrl, type JiraLinkRoute } from "../../lib/jira-issue-links.js";

interface WorkspaceCardData {
  active: boolean;
  attentionCount: number;
  attentionFresh: boolean;
  attentionTooltip?: string;
  depth: number;
  badgeGlyph?: WorkspaceBadgeGlyph | null;
  newBranch?: boolean;
  /** A linked Git worktree. */
  worktree?: boolean;
  branchStatus?: CardBranchStatus | null;
  /** Branches of this repository with commits outside the default branch. */
  notMerged?: number;
  /** The linked issues share the summary line instead of taking a row of their own. */
  inlineWorkItems?: boolean;
  prStatus?: string;
  color?: string;
  index?: number | string;
  icon?: string;
  kind?: string;
  taskState?: string;
  automationState?: string;
  automationNextRunAt?: string | null;
  automationDisabledReason?: string | null;
  starred?: boolean;
  checksState?: string;
  isolated?: boolean;
  agentActivityState?: string | null;
  agentActivityLabel?: string;
  programStatus?: string | null;
  name: string;
  summary?: string;
  title?: string;
  id: string;
  inGrid?: boolean;
  /** A group card: a collapsible header over the workspaces filed in it, never opened itself. */
  isGroup?: boolean;
  collapsed?: boolean;
  slotIndex?: number;
  relativeAge?: string;
  lastActivity?: string;
  lastActivityTitle?: string;
  cleanupBusy?: boolean;
  /** Provider and its noun for the spinner's label, e.g. "GitLab merge request". */
  cleanupLabel?: string;
  githubWorkItems?: GitHubWorkItem[];
  githubPullRequestLink?: GitHubWorkspacePullRequest;
  githubPullRequestSource?: GitHubPullRequestIdentity;
  workItems?: Array<{
    ref: { connectionId: string; issueId: string; issueKey: string };
    summary?: string;
    status?: string;
  }>;
}

const BRANCH_MARKS = { unmerged: "\u2191", empty: "\u25CB", merged: "\u2713", integrated: "\u2713" };

const props = defineProps<{
  workspace: WorkspaceCardData;
  jiraRoutes?: JiraLinkRoute[];
  githubHosts?: Map<string, string>;
  showGitHubIssueDetails?: boolean;
}>();
const sourcePullRequestUrl = computed(() => {
  const source = props.workspace.githubPullRequestSource;
  return source && gitHubWorkItemOrigin(props.githubHosts?.get(source.connectionId)) === source.origin
    ? gitHubWorkspacePullRequestUrl(source)
    : undefined;
});
const linkedPullRequestState = computed(() => {
  const link = props.workspace.githubPullRequestLink;
  return link?.state === "open" && link.draft ? "Draft" : link?.state;
});
const linkedPullRequestDescription = computed(() => {
  const link = props.workspace.githubPullRequestLink;
  if (!link) return "";
  const parts = [
    `PR #${link.number} · ${linkedPullRequestState.value}`,
    `${link.sourceRepository}:${link.sourceBranch} → ${link.repository}:${link.targetBranch}`,
  ];
  if (link.checks) {
    const { passed, failed, pending, incomplete } = link.checks;
    parts.push(`CI: ${passed} passed, ${failed} failed, ${pending} pending${incomplete ? " · Incomplete" : ""}`);
  }
  return parts.join(" · ");
});
type JiraWorkspaceItem = NonNullable<WorkspaceCardData["workItems"]>[number];
function routeFor(item: JiraWorkspaceItem) {
  return (props.jiraRoutes || []).find((route) => route.connectionId === item.ref.connectionId);
}
function jiraUrl(item: JiraWorkspaceItem) {
  const route = routeFor(item);
  return route ? (jiraIssueUrl(route, item.ref.issueKey) ?? undefined) : undefined;
}
function githubIssueUrl(item: GitHubWorkItem) {
  const host = props.githubHosts?.get(item.ref.connectionId);
  return host && gitHubWorkItemUrl(item, host);
}
function openGitHubIssue(event: MouseEvent, item: GitHubWorkItem) {
  if (
    !props.showGitHubIssueDetails ||
    !githubIssueUrl(item) ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  emit("open-github-issue", item);
}
function openJira(item: JiraWorkspaceItem) {
  emit("open-jira-issue", item.ref);
}

// The ONE shared semantic resolver, also used by the RUNNING and RECENT
// activity rows — so the same workspace wears the same dot, colour, glyph and
// tooltip wherever it is drawn (V6 review, §"P2 UX — Recent zahazuje
// kanonický status dot na icon badge").
const statusDot = computed(() => resolveWorkspaceStatusCue(props.workspace));

// The card's right-hand chip: PR/git/attention "last activity". The old
// recent view also fed a "last opened" time in here; V2 moved that to the
// compact recent shortcut card, so a card now has exactly one meaning for it.
const rightTimestamp = computed((): { relative: string; title?: string } | null => {
  if (props.workspace.lastActivity) {
    return { relative: props.workspace.lastActivity, title: props.workspace.lastActivityTitle };
  }
  return null;
});

const emit = defineEmits<{
  (e: "activate"): void;
  (e: "open-checks"): void;
  (e: "open-worktrees"): void;
  (e: "open-jira-issue", ref: { connectionId: string; issueId: string; issueKey: string }): void;
  (e: "open-github-issue", item: GitHubWorkItem): void;
  (e: "open-menu", event: MouseEvent): void;
  (e: "dragstart", event: DragEvent): void;
  (e: "dragover", event: DragEvent): void;
  (e: "drop", event: DragEvent): void;
  (e: "toggle-star"): void;
  (e: "task-toggle"): void;
  (e: "task-stop"): void;
}>();
</script>
