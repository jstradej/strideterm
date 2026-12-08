<!--
  GitLab publication of local review drafts (plan §7.3, §5.8): "Send as review" (the backend turns the queued drafts
  into draft notes, publishes exactly those in one go, then optionally approves) and the per-step result of every
  publish action. The steps shown are the backend's own journal (one per comment, then the publication and the
  approval as separate results), never derived from the sync queue. An interrupted review is offered for finish or
  discard; nothing is deleted or repeated automatically. The panel closes only after every step succeeded.
-->
<template>
  <section class="gitlab-publish" aria-label="GitLab publish" data-testid="gitlab-publish-panel">
    <form v-if="showForm" class="gitlab-publish__form" @submit.prevent="send">
      <p class="eyebrow">Send as review</p>
      <p class="gitlab-publish__hint">
        Publishes your {{ pendingCount }} queued {{ pendingCount === 1 ? "comment" : "comments" }} on GitLab, then
        records the decision below. This changes the merge request on GitLab immediately.
      </p>
      <fieldset class="gitlab-publish__options" :disabled="busy || working">
        <legend class="gitlab-publish__legend">Review decision</legend>
        <label class="gitlab-publish__option">
          <input v-model="decision" type="radio" name="gitlab-review-decision" value="none" />
          <span>Comments only</span>
        </label>
        <label class="gitlab-publish__option">
          <input v-model="decision" type="radio" name="gitlab-review-decision" value="approve" />
          <span>Approve{{ approvedByMe ? " (already approved by you)" : "" }}</span>
        </label>
        <label v-if="canRequestChanges" class="gitlab-publish__option">
          <input v-model="decision" type="radio" name="gitlab-review-decision" value="request_changes" />
          <span>Request changes</span>
        </label>
      </fieldset>
      <p v-if="decision !== 'none' && !headSha" class="dialog__error" role="alert">
        GitLab has not reported the head commit of this merge request yet; refresh before sending a decision.
      </p>
      <p v-if="error" class="dialog__error" role="alert" data-testid="gitlab-publish-error">{{ error }}</p>
      <div class="gitlab-publish__actions">
        <button
          type="submit"
          :class="['button', working && 'button--busy']"
          :disabled="busy || working || !canSend"
          data-testid="gitlab-send-review"
        >
          {{ working ? "Sending…" : sendLabel }}
        </button>
        <button type="button" class="button button--ghost" :disabled="working" @click="$emit('close')">Cancel</button>
      </div>
    </form>

    <div v-if="allSteps.length" class="gitlab-publish__steps" data-testid="gitlab-publish-steps">
      <p class="eyebrow">Publish result</p>
      <ul class="gitlab-publish__list">
        <li
          v-for="step in allSteps"
          :key="step.id"
          :class="['gitlab-publish__step', `gitlab-publish__step--${step.state}`]"
        >
          <span class="gitlab-publish__state">{{ GITLAB_PUBLISH_STATE_TEXT[step.state] }}</span>
          <span class="gitlab-publish__label" :title="step.label">{{ step.label }}</span>
          <a v-if="step.href" :href="step.href" target="_blank" rel="noopener noreferrer" class="gitlab-publish__link"
            >Open on GitLab</a
          >
          <small v-if="step.detail" class="gitlab-publish__detail">{{ step.detail }}</small>
        </li>
      </ul>
      <p v-if="recoverable" class="gitlab-publish__hint" data-testid="gitlab-publish-recovery">
        An earlier review was not finished. Its draft notes are still waiting on GitLab. Finish it to publish them as
        planned, or discard it to delete them from GitLab.
      </p>
      <div v-if="recoverable" class="gitlab-publish__actions">
        <button
          type="button"
          class="button button--small"
          :disabled="busy || working"
          data-testid="gitlab-finish-review"
          @click="recoverReview('finish')"
        >
          Finish review
        </button>
        <button
          type="button"
          class="button button--ghost button--small"
          :disabled="busy || working"
          data-testid="gitlab-discard-review"
          @click="recoverReview('discard')"
        >
          Discard draft notes
        </button>
      </div>
      <p v-if="hasVerify" class="gitlab-publish__hint">
        An item marked “Verify on GitLab” may have reached GitLab although the answer was lost. Check the merge request
        before publishing it again.
      </p>
      <button v-if="!showForm" type="button" class="button button--ghost button--small" @click="$emit('close')">
        Dismiss
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { userFacingMessage } from "../../../lib/error-message.js";
import { useNotificationStore } from "../../../stores/notifications.js";
import { GITLAB_PUBLISH_STATE_TEXT, gitlabPublishSteps, type GitLabPublishOperationView } from "./gitlabReview.js";

type Decision = "none" | "approve" | "request_changes";

const props = defineProps<{
  headSha: string;
  pendingCount: number;
  capabilities: { requestChanges?: "yes" | "no" | "unknown" } | null;
  approvedByMe: boolean;
  isOwnMr: boolean;
  /** The newest journalled publish operation of this MR (Publish only, Push & publish or Send as review). */
  operation: GitLabPublishOperationView | null;
  /** An interrupted review that still holds draft notes on GitLab. */
  recoverable: GitLabPublishOperationView | null;
  showForm: boolean;
  busy: boolean;
  /** Sends the review; resolves with the operation's result (per-step states) and rejects when it could not run. */
  submit: (input: { decision: Decision; expectedSha: string }) => Promise<{ review?: GitLabPublishOperationView }>;
  /** Finish or discard an interrupted review. */
  recover: (action: "finish" | "discard", operationId: string) => Promise<{ review?: GitLabPublishOperationView }>;
}>();
const emit = defineEmits<{ (e: "close"): void }>();

const decision = ref<Decision>("none");
const working = ref(false);
const error = ref("");
/** The result of what this panel just ran; until then the journalled operation is shown. */
const lastResult = ref<GitLabPublishOperationView | null>(null);

// "Request changes" only when the connection's probe said GitLab supports it; "unknown" hides it.
const canRequestChanges = computed(() => props.capabilities?.requestChanges === "yes");
const canSend = computed(() => (decision.value === "none" ? props.pendingCount > 0 : !!props.headSha));
const sendLabel = computed(() =>
  decision.value === "approve"
    ? "Publish and approve"
    : decision.value === "request_changes"
      ? "Publish and request changes"
      : "Publish comments",
);
const allSteps = computed(() => gitlabPublishSteps(lastResult.value || props.operation));
const hasVerify = computed(() => allSteps.value.some((s) => s.state === "verify-on-gitlab"));

async function finishWith(
  run: () => Promise<{ review?: GitLabPublishOperationView }>,
  fallback: string,
): Promise<void> {
  if (working.value) return;
  working.value = true;
  error.value = "";
  lastResult.value = null;
  try {
    const outcome = await run();
    lastResult.value = outcome?.review ?? null;
    // Closes only when every step finished; otherwise the per-step result stays on screen.
    if (outcome?.review?.state === "done") emit("close");
  } catch (cause) {
    error.value = userFacingMessage(cause, fallback);
    // The inline message is for the user; the error toast also reaches strideterm.log.
    useNotificationStore().showError(fallback, cause);
  } finally {
    working.value = false;
  }
}

function send(): Promise<void> {
  if (!canSend.value) return Promise.resolve();
  return finishWith(
    () => props.submit({ decision: decision.value, expectedSha: props.headSha }),
    "Sending the review failed.",
  );
}

function recoverReview(action: "finish" | "discard"): Promise<void> {
  const id = props.recoverable?.operationId;
  if (!id) return Promise.resolve();
  return finishWith(() => props.recover(action, id), `Could not ${action} the review.`);
}
</script>

<style scoped>
.gitlab-publish {
  display: grid;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: rgba(var(--tint), 0.03);
  font-size: 12px;
}
.gitlab-publish__form,
.gitlab-publish__steps {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.gitlab-publish__hint {
  margin: 0;
  color: var(--muted);
}
.gitlab-publish__options {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  margin: 0;
  padding: 0;
  border: 0;
}
.gitlab-publish__legend {
  padding: 0;
  color: var(--muted);
}
.gitlab-publish__option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  cursor: pointer;
}
/* The global `input { width: 100% }` and the uppercase `label span` would push the radio away from its text. */
.gitlab-publish__option input {
  flex: none;
  width: auto;
  padding: 0;
}
.gitlab-publish__option span {
  font-size: inherit;
  letter-spacing: normal;
  text-transform: none;
  color: inherit;
}
@media (max-width: 768px) {
  .gitlab-publish__options {
    flex-direction: column;
    gap: 0;
  }
  .gitlab-publish__option {
    min-height: 40px;
  }
}
.gitlab-publish__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.gitlab-publish__list {
  display: grid;
  gap: 4px;
  max-height: 180px;
  margin: 0;
  padding: 0;
  overflow: auto;
  list-style: none;
}
.gitlab-publish__step {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.gitlab-publish__state {
  flex: none;
  min-width: 96px;
  font-weight: 600;
}
.gitlab-publish__step--published .gitlab-publish__state {
  color: var(--success, #4caf50);
}
.gitlab-publish__step--failed .gitlab-publish__state,
.gitlab-publish__step--needs-anchor .gitlab-publish__state,
.gitlab-publish__step--verify-on-gitlab .gitlab-publish__state {
  color: var(--danger-fg, var(--danger, #e53935));
}
.gitlab-publish__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 160px;
}
.gitlab-publish__link {
  flex: none;
  color: var(--accent, inherit);
}
.gitlab-publish__detail {
  flex-basis: 100%;
  color: var(--muted);
  overflow-wrap: anywhere;
}
</style>
