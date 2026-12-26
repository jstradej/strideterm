<template>
  <div
    class="notification-item"
    tabindex="-1"
    role="group"
    :aria-label="
      [pullRequestText(row.session)?.event || sessionHeadline(row.session), sessionContext(row.session)]
        .filter(Boolean)
        .join(' · ')
    "
    :data-notification-session="row.session.id"
    :class="[itemClass(row.session), { 'notification-item--completed-result': row.completionLabel }]"
    @focusin="selectNotification(row.session.id)"
    @click="onClickSession(row.session)"
    @pointermove="clearFlash(row.session.id)"
  >
    <div class="notification-item__icon" :title="row.completionLabel">
      <svg
        v-if="isPullRequestNotification(row.session)"
        class="notification-item__pr-icon"
        viewBox="0 0 16 16"
        role="img"
        :aria-label="`${providerLabel(row.session)} ${providerPrNoun(row.session)}`"
      >
        <path
          fill="currentColor"
          d="M4.5 3.25a1.75 1.75 0 1 0-1 1.67v6.16a1.75 1.75 0 1 0 1.5 0V6.25h4.25a2.75 2.75 0 0 0 2.75-2.75v-.58a1.75 1.75 0 1 0-1.5 0v.58c0 .69-.56 1.25-1.25 1.25H5V4.92c.6-.25 1-.85 1-1.67Zm-.5 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm8.5-1a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5ZM4.25 12.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z"
        />
      </svg>
      <CircleCheck
        v-else-if="row.completionLabel"
        class="notification-item__success-icon"
        :size="16"
        :stroke-width="1.7"
        role="img"
        :aria-label="row.completionLabel"
      />
      <component :is="sessionIcon(row.session)" v-else :size="16" :stroke-width="1.7" aria-hidden="true" />
    </div>
    <div class="notification-item__content">
      <div class="notification-item__head">
        <strong
          class="notification-item__title"
          :class="{ 'notification-item__title--event': pullRequestText(row.session) }"
        >
          <span v-if="flashingIds.has(row.session.id)" class="notification-item__new-pill">NEW</span>
          {{ pullRequestText(row.session)?.event || sessionHeadline(row.session) }}
        </strong>
        <span class="notification-item__meta">
          <span
            v-if="typeof row.session.meta?.exitCode === 'number' && row.session.meta.exitCode !== 0"
            class="notification-item__failure"
            >Failed · exit {{ row.session.meta.exitCode }}</span
          >
          <span
            v-if="pullRequestDraftState(row.session)"
            class="notification-item__pr-state"
            :class="`notification-item__pr-state--${pullRequestDraftState(row.session)}`"
            :aria-label="`${pullRequestDraftState(row.session) === 'draft' ? 'Draft' : 'Ready'} ${providerPrNoun(row.session)}`"
            >{{ pullRequestDraftState(row.session) === "draft" ? "Draft" : "Ready" }}</span
          >
          <span
            v-if="sessionProfileLabel(row.session)"
            class="notification-item__profile-label"
            :title="`Profile: ${sessionProfileLabel(row.session)}`"
            >{{ sessionProfileLabel(row.session) }}</span
          >
          <span
            v-if="row.session.events && row.session.events.length > 1"
            class="notification-item__count"
            :title="`${row.session.events.length} events on this session`"
            >·{{ row.session.events.length }}×</span
          >
          <time class="notification-item__time" :title="row.session.latestAt">
            {{ relativeTime(row.session.latestAt) }}
          </time>
        </span>
      </div>
      <p v-if="sessionContext(row.session)" class="notification-item__context">
        {{ sessionContext(row.session) }}
      </p>
      <TaskResultDetails
        v-if="taskResultState(row.session)"
        :key="row.session.events[0].id"
        :task="taskResultState(row.session)!"
        :workspace-id="row.session.workspaceId"
        :summary="sessionBody(row.session) || sessionHeadline(row.session)"
        :reviewable="needsNotificationReview(row.session)"
        @continue="jump(row.session)"
        @integrate="openTaskWorktrees(row.session)"
        @review="notifStore.reviewResult(row.session.viewId, row.session.events[0].id)"
      />
      <template v-if="pullRequestText(row.session)">
        <p class="notification-item__pr-title" :title="pullRequestText(row.session)?.prTitle">
          {{ pullRequestText(row.session)?.prTitle }}
        </p>
        <p
          v-if="pullRequestText(row.session)?.detail"
          class="notification-item__body"
          :title="pullRequestText(row.session)?.detail"
        >
          {{ pullRequestText(row.session)?.detail }}
        </p>
      </template>
      <SandboxRequestList
        v-else-if="row.session.category === 'sandbox'"
        :workspace-id="row.session.workspaceId"
        :fallback="sessionBody(row.session)"
      />
      <UsageLimitActions
        v-else-if="row.session.category === 'usage-limit'"
        :warning-id="String(row.session.meta?.warningId || '')"
        :fallback="sessionBody(row.session)"
      />
      <ReviewTrustActions
        v-else-if="row.session.category === 'review-trust'"
        :view-id="row.session.viewId"
        :fallback="sessionBody(row.session)"
        @open="openReviewTrustTerminal(row.session)"
      />
      <div v-else-if="hasLongTerminalPrompt(row.session)" class="notification-item__prompt">
        <p class="notification-item__body notification-item__prompt-preview">
          {{ sessionBody(row.session) }}
        </p>
        <details class="disclosure notification-item__details" @click.stop>
          <summary>Full prompt</summary>
          <p>{{ sessionBody(row.session) }}</p>
        </details>
      </div>
      <p
        v-else-if="row.session.meta?.companionQuestion && row.session.state === 'waiting'"
        class="notification-item__body notification-item__body--request"
        data-testid="notification-companion-question"
      >
        {{ row.session.meta.companionQuestion }}
      </p>
      <p
        v-else-if="sessionBody(row.session) && sessionBody(row.session) !== sessionHeadline(row.session)"
        class="notification-item__body"
        :class="{ 'notification-item__body--request': isPendingNotificationQuestion(row.session) }"
        :title="sessionBody(row.session)"
      >
        {{ sessionBody(row.session) }}
      </p>
      <a
        v-if="jiraNotificationUrl(row.session)"
        class="quick-action notification-item__jira-link"
        :href="jiraNotificationUrl(row.session) || undefined"
        target="_blank"
        rel="noopener noreferrer"
        @click.stop.prevent="openJiraNotification(row.session)"
        >Open {{ row.session.meta?.jiraIssueRef?.issueKey }} in Jira</a
      >
      <span v-else-if="row.session.category === 'jira'" class="notification-item__jira-unavailable">
        Jira connection unavailable in this profile.
      </span>
      <details
        v-if="sessionDetails(row.session)"
        class="disclosure notification-item__details"
        @click.stop
        @keydown.stop
      >
        <summary>Details</summary>
        <p v-if="sessionDetails(row.session)?.workspaceTitle">
          Workspace: {{ sessionDetails(row.session)?.workspaceTitle }}
        </p>
        <p v-if="sessionDetails(row.session)?.rawError" class="notification-item__raw-error">
          {{ sessionDetails(row.session)?.rawError }}
        </p>
        <p v-if="sessionDetails(row.session)?.path" class="notification-item__path">
          {{ sessionDetails(row.session)?.path }}
        </p>
        <button
          v-if="sessionDetails(row.session)?.path"
          type="button"
          class="quick-action"
          @click="copyNotificationPath(sessionDetails(row.session)?.path || '', row.session.id)"
        >
          {{ copiedPathId === row.session.id ? "Copied" : "Copy path" }}
        </button>
      </details>
      <div v-if="needsNotificationReview(row.session)" class="notification-item__quick-actions">
        <button
          type="button"
          class="quick-action"
          data-testid="notification-open-result"
          @click.stop="jump(row.session)"
        >
          Open result
        </button>
        <button
          type="button"
          class="quick-action quick-action--reviewed"
          data-testid="notification-mark-reviewed"
          aria-label="Mark reviewed"
          title="Mark reviewed without opening"
          @click.stop="notifStore.reviewResult(row.session.viewId, row.session.events[0].id)"
        >
          <CheckCheck :size="16" aria-hidden="true" />
          <span class="notification-item__review-label">Mark reviewed</span>
        </button>
      </div>
      <div v-else-if="needsNotificationAttention(row.session)" class="notification-item__quick-actions">
        <template v-if="row.session.meta?.companionQuestion">
          <button
            type="button"
            class="quick-action"
            data-testid="notification-answer-companion"
            @click.stop="jump(row.session)"
          >
            Answer
          </button>
        </template>
        <template v-else-if="isActionableTerminalWait(row.session)">
          <button class="quick-action" title="Open the request. Shortcut: Enter." @click.stop="jump(row.session)">
            {{ row.session.meta?.taskFailure ? "Open task" : "Open terminal" }}
          </button>
          <button
            v-if="!isPendingNotificationQuestion(row.session)"
            class="quick-action"
            title="Dismiss this terminal alert. Shortcut: d."
            @click.stop="dismiss(row.session)"
          >
            Dismiss
          </button>
        </template>
        <template v-else-if="!isSourceOwnedDecision(row.session)">
          <button v-if="canOpenAttentionDestination(row.session)" class="quick-action" @click.stop="jump(row.session)">
            {{ attentionDestinationLabel(row.session) }}
          </button>
          <button class="quick-action" @click.stop="acknowledge(row.session)">Acknowledge</button>
        </template>
        <span v-if="row.session.category !== 'sandbox'" class="notification-snooze" @click.stop>
          <button
            class="quick-action"
            title="Hide this reminder for ten minutes. The request keeps its original deadline. Shortcut: s."
            @click="snooze(row.session)"
          >
            Snooze 10 min
          </button>
          <span class="quick-action notification-snooze-more">
            <CustomSelect
              aria-label="More snooze options"
              placeholder=""
              title="Choose a longer snooze duration"
              :options="[
                { value: 30, label: 'Snooze 30 min' },
                { value: 60, label: 'Snooze 60 min' },
              ]"
              @update:model-value="onSnoozeDurationChange(row.session, $event)"
            />
          </span>
        </span>
        <button
          v-if="
            isActionableTerminalWait(row.session) &&
            isPendingNotificationQuestion(row.session) &&
            !row.session.meta?.companionQuestion
          "
          type="button"
          class="quick-action quick-action--reviewed"
          aria-label="Mark handled"
          title="Mark handled without sending an answer. Shortcut: d."
          @click.stop="dismiss(row.session)"
        >
          <CircleCheck :size="16" aria-hidden="true" />
        </button>
      </div>
      <div
        v-if="row.session.category === 'peer-attachment' && row.session.meta?.path"
        class="notification-item__quick-actions"
      >
        <button
          type="button"
          class="quick-action"
          data-testid="peer-attachment-copy-path"
          @click.stop="copyNotificationPath(String(row.session.meta?.path), row.session.id)"
        >
          {{ copiedPathId === row.session.id ? "Copied" : "Copy path" }}
        </button>
      </div>
      <div v-if="canDiscardOperation(row.session)" class="notification-item__quick-actions">
        <button
          class="quick-action"
          data-testid="discard-operation"
          title="Forget this failed run and free its idempotency key, so the same request can be started again. Nothing on disk is deleted."
          @click.stop="discardOperation(row.session)"
        >
          Discard
        </button>
      </div>
      <div v-if="isStartReviewAvailable(row.session)" class="notification-item__quick-actions">
        <button
          type="button"
          class="quick-action notification-item__start-review"
          :disabled="
            reviewAction.isStarting(row.session.meta || {}) ||
            Boolean(reviewAction.recordFor(row.session.meta || {})?.operationId)
          "
          :aria-label="`Start basic review for ${pullRequestText(row.session)?.prTitle || sessionTitle(row.session)}`"
          @click.stop="startBasicReview(row.session)"
        >
          {{ reviewActionLabel(row.session) }}
        </button>
      </div>
      <p
        v-if="isStartReviewAvailable(row.session) && reviewAction.recordFor(row.session.meta || {})?.error"
        class="notification-item__review-error"
        role="alert"
      >
        {{ reviewAction.recordFor(row.session.meta || {})?.error }}
      </p>
    </div>
    <!-- Hard-delete from history. Hidden on "waiting" items so the
       user is nudged toward Dismiss/Snooze/Jump instead of
       silently dropping a live alert. -->
    <button
      v-if="!needsNotificationAttention(row.session) && !needsNotificationReview(row.session)"
      class="notification-item__remove"
      title="Permanently remove just this notification from the history list. Cannot be undone."
      @click.stop="notifStore.remove(row.session.id)"
    >
      &times;
    </button>
  </div>
</template>

<script setup lang="ts">
import CustomSelect from "../common/CustomSelect.vue";
import {
  isPendingNotificationQuestion,
  needsNotificationAttention,
  needsNotificationReview,
  useNotificationStore,
  type NotificationInboxSession as NotificationSession,
} from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import TaskResultDetails from "./TaskResultDetails.vue";
import { completedTaskForAlert } from "../../app/completed-task.js";
import { reviewProviderInfo } from "../../../electron/shared/review-providers.js";
import { CheckCheck, CircleCheck } from "@lucide/vue";
import SandboxRequestList from "./SandboxRequestList.vue";
import ReviewTrustActions from "./ReviewTrustActions.vue";
import UsageLimitActions from "./UsageLimitActions.vue";
import {
  failedWorkResult,
  sessionIcon,
  isPullRequestNotification,
  providerLabel,
  providerPrNoun,
  pullRequestDraftState,
  isStartReviewAvailable,
  sessionContext,
  pullRequestText,
  sessionBody,
  hasLongTerminalPrompt,
  isSourceOwnedDecision,
  isActionableTerminalWait,
  attentionDestinationLabel,
  sessionDetails,
  type NotificationItemContext,
  type TimelineRow,
} from "./notification-session-format.js";

const props = defineProps<{ row: Extract<TimelineRow, { kind: "item" }>; context: NotificationItemContext }>();
const notifStore = useNotificationStore();
const appStore = useAppStore();
// The panel builds this once and never replaces it, so reading it here is enough.
const {
  relativeTime,
  jiraNotificationUrl,
  openJiraNotification,
  reviewActionLabel,
  startBasicReview,
  sessionTitle,
  sessionHeadline,
  canOpenAttentionDestination,
  sessionProfileLabel,
  copyNotificationPath,
  api,
  gitUiStore,
  reviewAction,
  jump,
  navigateToTarget,
  openReviewTrustTerminal,
  dismiss,
  snooze,
  selectNotification,
  clearFlash,
  flashingIds,
  keyboardActive,
  selectedIndex,
  displayedSessions,
  copiedPathId,
} = props.context;

function taskResultState(session: NotificationSession) {
  return completedTaskForAlert(session, appStore.payload?.taskRunner);
}

async function openTaskWorktrees(session: NotificationSession): Promise<void> {
  gitUiStore.gitSwitchTab(session.workspaceId, "worktrees");
  const opened = await navigateToTarget({ workspaceId: session.workspaceId, viewId: `git:${session.workspaceId}` });
  if (opened && !notifStore.pinned) notifStore.closePanel();
}

function itemClass(s: NotificationSession): Record<string, boolean> {
  const attention = needsNotificationAttention(s);
  const reviewPending = needsNotificationReview(s);
  const provider = s.meta?.provider || "";
  const providerSuffix = reviewProviderInfo(provider)?.workspaceKind || "";
  // Flash (warm pulse + icon shake) is meant to draw the eye to something new.
  // Once the user has acted on the session (resolved: jumped/dismissed/snoozed),
  // the row goes grey and any ongoing flash should stop — otherwise the shake
  // keeps running on an item the user already handled.
  const shouldFlash = attention && s.state !== "resolved" && flashingIds.value.has(s.id);
  const cls: Record<string, boolean> = {
    "notification-item--urgent": attention && s.urgency === "urgent",
    "notification-item--unread": attention && s.state === "waiting",
    "notification-item--activity": !attention,
    "notification-item--review-pending": reviewPending,
    "notification-item--failed": failedWorkResult(s),
    "notification-item--selected": keyboardActive.value && displayedSessions.value[selectedIndex.value]?.id === s.id,
    "notification-item--review": s.category === "review",
    [`notification-item--${s.state}`]: !reviewPending,
    "notification-item--flash": shouldFlash,
  };
  if (s.category === "review" && providerSuffix) {
    cls[`notification-item--review-${providerSuffix}`] = true;
  }
  return cls;
}

function canDiscardOperation(s: NotificationSession): boolean {
  return (
    s.category === "operation" &&
    typeof s.meta?.operationId === "string" &&
    !s.workspaceId &&
    s.events?.[0]?.kind === "error" &&
    typeof api?.discardOperation === "function"
  );
}

async function discardOperation(s: NotificationSession): Promise<void> {
  const discard = api?.discardOperation;
  if (!discard) return;
  const operationId = String(s.meta?.operationId);
  const done = await notifStore.runWithToast("Discard failed", () => discard(operationId));
  if (done) notifStore.remove(s.id);
}

function onSnoozeDurationChange(s: NotificationSession, minutes: string | number): void {
  if (minutes === 30 || minutes === 60) snooze(s, minutes);
}

function onClickSession(s: NotificationSession): void {
  jump(s);
}

function acknowledge(s: NotificationSession): void {
  notifStore.setState(s.id, "resolved");
}
</script>
