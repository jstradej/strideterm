<template>
  <Transition name="toast">
    <div v-if="visible" class="notification-toast" :class="toastClasses" @click="onClickToast">
      <div
        class="notification-toast__icon"
        :role="resultLabel ? 'img' : undefined"
        :aria-label="resultLabel"
        :title="resultLabel"
      >
        <svg
          v-if="isPullRequestToast"
          class="notification-toast__pr-icon"
          viewBox="0 0 16 16"
          role="img"
          :aria-label="providerAriaLabel"
        >
          <path
            fill="currentColor"
            d="M4.5 3.25a1.75 1.75 0 1 0-1 1.67v6.16a1.75 1.75 0 1 0 1.5 0V6.25h4.25A2.75 2.75 0 0 0 12 3.5v-.58a1.75 1.75 0 1 0-1.5 0v.58c0 .69-.56 1.25-1.25 1.25H5V4.92c.6-.25 1-.85 1-1.67Zm-.5 0a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Zm8.5-1a.75.75 0 1 1 0 1.5.75.75 0 0 1 0-1.5ZM4.25 12.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0Z"
          />
        </svg>
        <component :is="kindIcon" v-else :size="18" :stroke-width="1.7" aria-hidden="true" />
      </div>
      <div class="notification-toast__content">
        <strong class="notification-toast__title" :class="{ 'notification-toast__title--event': pullRequestText }">{{
          pullRequestText?.event || titleText
        }}</strong>
        <span v-if="toastContext" class="notification-toast__context">{{ toastContext }}</span>
        <span v-if="isPullRequestToast && toast?.meta?.draftState" class="notification-toast__pr-state">
          {{ toast.meta.draftState === "draft" ? "Draft" : "Ready" }}
        </span>
        <p v-if="pullRequestText" class="notification-toast__pr-title">{{ pullRequestText.prTitle }}</p>
        <p v-if="bodyText && bodyText !== titleText" class="notification-toast__body">{{ bodyText }}</p>
        <button
          v-if="canStartReview"
          type="button"
          class="notification-toast__review-action"
          :disabled="
            reviewAction.isStarting(toast?.meta || {}) ||
            Boolean(reviewAction.recordFor(toast?.meta || {})?.operationId)
          "
          @click.stop="startReview"
        >
          {{ reviewActionLabel }}
        </button>
        <p
          v-if="canStartReview && reviewAction.recordFor(toast?.meta || {})?.error"
          class="notification-toast__review-error"
          role="alert"
        >
          {{ reviewAction.recordFor(toast?.meta || {})?.error }}
        </p>
        <button
          v-if="canOpenTerminal"
          type="button"
          class="notification-toast__open notification-toast__open--primary"
          @click.stop="openTerminalFromToast"
        >
          {{
            toast?.kind === "completed"
              ? "Open result"
              : resolvedToastSession?.meta?.companionQuestion
                ? "Answer"
                : "Open terminal"
          }}
        </button>
        <button type="button" class="notification-toast__open" @click.stop="openToast">Open in Alerts</button>
      </div>
      <button
        type="button"
        class="notification-toast__close"
        title="Hide this toast — the alert stays in the notification history panel so you can act on it later."
        @click.stop="dismiss"
      >
        &times;
      </button>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { Bell, CircleAlert, CircleCheck, CircleQuestionMark, Clock3, FileText, MessageSquare, Plug } from "@lucide/vue";
import { ref, watch, computed, onUnmounted, inject } from "vue";
import { needsNotificationReview, useNotificationStore } from "../../stores/notifications.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationProfileScope } from "../../composables/useNotificationProfileScope.js";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import type { StatePayload } from "../../../electron/shared/types/state.js";
import { isStartReviewTarget, usePullRequestReviewAction } from "../../composables/usePullRequestReviewAction.js";
import { reviewNotificationText } from "../../lib/review-notification-text.js";
import { questionNotificationBody, questionNotificationTitle } from "../../lib/notification-question-copy.js";
import { completedResultLabel } from "../../lib/notification-result.js";
import { reviewProviderInfo } from "../../../electron/shared/review-providers.js";

interface Toast {
  id?: string;
  urgency?: string;
  kind?: string;
  category?: string;
  reviewable?: boolean;
  meta?: {
    kind?: string;
    exitCode?: number | null;
    taskFailure?: boolean;
    automationOutcome?: string;
    automationFailure?: boolean;
    reviewActionKind?: string;
    provider?: string;
    draftState?: string;
    prKey?: string;
    profileId?: string;
    headSha?: string;
    pullRequestTitle?: string;
    /** Notification Center thread a toast opens when clicked (sandbox requests). */
    threadId?: string;
    sourceEventId?: string;
    connectionId?: string;
  } | null;
  title?: string;
  body?: string;
  /** Thread this toast belongs to — `workspaceId:viewId`, see notification store. */
  viewId?: string;
  /** Backend identity of the alert this toast was built from, when it had one. */
  sourceAlertId?: string;
  workspaceId?: string;
  workspaceName?: string;
  tabName?: string;
}

const props = withDefaults(
  defineProps<{
    toast?: Toast | null;
  }>(),
  {
    toast: null,
  },
);

const emit = defineEmits<{
  (_e: "dismissed"): void;
}>();
const notifStore = useNotificationStore();
const appStore = useAppStore();
const { activeProfileId, sessionInActiveProfile } = useNotificationProfileScope();
const api = inject<Transport>(apiKey) ?? null;
const reviewAction = usePullRequestReviewAction();

const visible = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;

const isQuestion = computed(() => props.toast?.kind === "question");
const titleText = computed(() => {
  const title = props.toast?.title || "";
  return isQuestion.value ? questionNotificationTitle(title, props.toast?.body) : title;
});

const resultFailed = computed(() => {
  const toast = props.toast;
  const exitCode = toast?.meta?.exitCode;
  return (
    toast?.meta?.taskFailure ||
    toast?.meta?.automationFailure ||
    (toast?.kind === "completed" && typeof exitCode === "number" && exitCode !== 0)
  );
});

const resultLabel = computed(() => {
  const toast = props.toast;
  if (toast?.urgency === "urgent" || resultFailed.value) return;
  return completedResultLabel(toast, toast?.category, toast?.meta);
});

const kindIcon = computed(() => {
  const toast = props.toast;
  if (isQuestion.value) return CircleQuestionMark;
  if (toast?.meta?.kind === "connection-error") return Plug;
  if (resultFailed.value || toast?.kind === "error" || toast?.urgency === "urgent") return CircleAlert;
  if (toast?.kind === "review") return MessageSquare;
  if (toast?.kind === "waiting") return Clock3;
  if (toast?.kind === "completed") return resultLabel.value ? CircleCheck : FileText;
  return Bell;
});

const isPullRequestToast = computed(() => {
  const kind = props.toast?.meta?.reviewActionKind || props.toast?.meta?.kind;
  return props.toast?.category === "review" && (kind === "pr-new" || kind === "pr-ready");
});
const pullRequestText = computed(() => {
  if (props.toast?.category !== "review") return null;
  const text = reviewNotificationText(props.toast.title, props.toast.body, props.toast.meta?.pullRequestTitle);
  return text.prTitle ? text : null;
});
const bodyText = computed(() => {
  if (pullRequestText.value) return pullRequestText.value.detail;
  const body = props.toast?.body || "";
  return isQuestion.value ? questionNotificationBody(body) : body;
});
const canStartReview = computed(() => isPullRequestToast.value && isStartReviewTarget(props.toast?.meta));
const reviewActionLabel = computed(() => {
  const record = props.toast?.meta ? reviewAction.recordFor(props.toast.meta) : undefined;
  if (record?.operationId) return "Review starting…";
  if (props.toast?.meta && reviewAction.isStarting(props.toast.meta)) return "Starting…";
  return record?.error ? "Retry basic review" : "Start basic review";
});

async function startReview(): Promise<void> {
  if (!props.toast?.meta || !api) return;
  try {
    const record = await reviewAction.start(props.toast.meta, api);
    const outcome = record?.outcome;
    if (outcome && "result" in outcome && record) {
      const workspaceId = String(outcome.result.workspaceId || outcome.workspaceId || "");
      const profileId = String(outcome.profileId || record.profileId || "default");
      if (workspaceId && profileId === (appStore.myActiveProfileId || "default")) {
        let exists = appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
        if (!exists && api.getState) {
          const state = await api.getState();
          if ("appState" in state) appStore.adoptPayload(state as StatePayload);
          exists = appStore.payload?.appState?.workspaces?.some((workspace) => workspace.id === workspaceId) || false;
        }
        if (exists) {
          await appStore.activateWorkspaceInGrid(workspaceId);
          reviewAction.markNavigated(record.operationId || "");
        }
      }
    }
  } catch (error) {
    notifStore.showError("Could not start review", error, {
      profileId: String(props.toast.meta.profileId || ""),
    });
  }
}

const providerAriaLabel = computed(() => {
  const info = reviewProviderInfo(props.toast?.meta?.provider);
  return info ? `${info.label} ${info.prNoun}` : "Pull request";
});

const toastClasses = computed(() => {
  const kind = resultFailed.value ? "error" : props.toast?.kind || "info";
  const classes = [`notification-toast--${kind}`];
  if (resultLabel.value) classes.push("notification-toast--success");
  if (props.toast?.urgency === "urgent") classes.push("notification-toast--urgent");
  // Review notifications may further carry a provider-specific class when the
  // session was tagged with meta.provider (added by useReviewNotifications).
  if (kind === "review") {
    const provider = props.toast?.meta?.provider;
    const info = reviewProviderInfo(provider);
    if (info) classes.push(`notification-toast--review-${info.workspaceKind}`);
  }
  return classes;
});

function dismiss() {
  visible.value = false;
  clearTimeout(hideTimer);
  emit("dismissed");
}

function resolveToastSessionId(): string | undefined {
  const toast = props.toast;
  if (!toast) return undefined;
  const requestedProfileId = toast.meta?.profileId;
  const matchesProfile = (session: (typeof notifStore.sessions)[number]) =>
    sessionInActiveProfile(session) &&
    (!requestedProfileId || requestedProfileId === activeProfileId.value) &&
    (!requestedProfileId || !session.meta?.profileId || session.meta.profileId === requestedProfileId);
  const explicitThreadId = toast.meta?.threadId;
  if (explicitThreadId) {
    const exact = notifStore.sessions.find((session) => session.id === explicitThreadId && matchesProfile(session));
    if (exact) return exact.id;
  }

  const exactEvents = notifStore.sessions.filter(
    (session) =>
      matchesProfile(session) &&
      session.events.some(
        (event) =>
          (toast.id && event.id === toast.id) ||
          (toast.sourceAlertId && event.sourceAlertId === toast.sourceAlertId) ||
          (toast.meta?.sourceEventId &&
            (event.id === toast.meta.sourceEventId || session.meta?.sourceEventId === toast.meta.sourceEventId)),
      ),
  );
  if (exactEvents.length === 1) return exactEvents[0].id;

  // Review toast events carry structured PR identity. Use it only if it
  // identifies one thread; never guess from a bare/reused viewId.
  const { provider, prKey, connectionId } = toast.meta || {};
  if (toast.category === "review" && provider && prKey && connectionId) {
    const candidates = notifStore.sessions.filter(
      (session) =>
        matchesProfile(session) &&
        session.category === "review" &&
        session.meta?.provider === provider &&
        session.meta?.prKey === prKey &&
        session.meta?.connectionId === connectionId,
    );
    if (candidates.length === 1) return candidates[0].id;
  }
  return undefined;
}

const resolvedToastSession = computed(() => {
  const sessionId = resolveToastSessionId();
  return sessionId ? notifStore.sessions.find((session) => session.id === sessionId) : undefined;
});

const canOpenTerminal = computed(() => {
  const toast = props.toast;
  const session = resolvedToastSession.value;
  if (!toast || !session || !sessionInActiveProfile(session)) return false;
  if (toast.kind === "completed") return needsNotificationReview(session) && session.events[0].id === toast.id;
  return (
    toast.kind === "question" &&
    toast.category === "terminal" &&
    session.category === "terminal" &&
    session.state === "waiting"
  );
});

const toastContext = computed(() => {
  const session = resolvedToastSession.value;
  const workspace = session?.workspaceName || props.toast?.workspaceName;
  const tab = session?.tabName || props.toast?.tabName;
  return [workspace, tab].filter((part) => typeof part === "string" && part.trim()).join(" · ");
});

function openToast() {
  const sessionId = resolveToastSessionId();
  if (sessionId) notifStore.openPanelOnSession(sessionId);
  else notifStore.openPanelOnTab("alerts");
  dismiss();
}

function openTerminalFromToast(): void {
  const sessionId = canOpenTerminal.value ? resolvedToastSession.value?.id : undefined;
  if (!sessionId) {
    openToast();
    return;
  }
  notifStore.requestOpenTerminalForSession(sessionId, props.toast?.id || props.toast?.sourceAlertId || "");
  dismiss();
}

function onClickToast() {
  if (canOpenTerminal.value) openTerminalFromToast();
  else openToast();
}

watch(
  () => props.toast,
  (next) => {
    clearTimeout(hideTimer);
    visible.value = Boolean(next);
    if (!next) return;
    // A question blocks the agent until it is answered, so its toast must not
    // time out from under the user — it goes away on click, on the close
    // button, or when the backend alert clears (see the watch below).
    if (next.kind === "question" || next.kind === "error") return;
    hideTimer = setTimeout(() => {
      visible.value = false;
      emit("dismissed");
    }, 5000);
  },
);

// A sticky question toast still has to disappear once ITS question is gone.
//
// Tracked by alert id, not by the thread's state. The backend keeps one alert
// per panel, so a second question REPLACES the first: the thread stays
// "waiting", and a toast watching the thread would sit there showing a
// question nobody is being asked any more while the live one waits in the
// queue behind it. The alert's own id disappears from the payload in both
// cases — answered, or replaced — which is exactly the signal wanted here.
//
// A toast with no alert id (a legacy payload, a hand-built one) keeps the old
// thread-state rule; it is a degraded fallback, not a second identity.
watch(
  () => {
    if (!props.toast || !isQuestion.value) return undefined;
    const alertId = props.toast.sourceAlertId;
    if (alertId) return notifStore.liveAlertIds.includes(alertId) ? "waiting" : "gone";
    return notifStore.sessions.find((s) => s.viewId && s.viewId === props.toast?.viewId)?.state;
  },
  (state) => {
    if (!state || state === "waiting") return;
    dismiss();
  },
);

onUnmounted(() => clearTimeout(hideTimer));
</script>

<style scoped>
.notification-toast__context {
  display: block;
  margin-top: 2px;
  color: var(--muted);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.notification-toast__open {
  min-height: 28px;
  margin: 8px 4px 0 0;
  padding: 3px 7px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}

.notification-toast__open:hover {
  border-color: var(--border);
}

.notification-toast__open--primary {
  color: var(--text);
  border-color: color-mix(in srgb, var(--accent) 52%, transparent);
  background: color-mix(in srgb, var(--accent) 15%, transparent);
}

.notification-toast--question .notification-toast__icon {
  color: var(--accent);
}

@media (any-pointer: coarse) {
  .notification-toast__open,
  .notification-toast__close {
    min-height: 44px;
  }
}

.notification-toast__open:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.notification-toast--question .notification-toast__body {
  display: block;
  max-block-size: min(9em, 28dvh);
  overflow: auto;
  overflow-wrap: anywhere;
  overscroll-behavior: contain;
  -webkit-line-clamp: unset;
}
</style>
