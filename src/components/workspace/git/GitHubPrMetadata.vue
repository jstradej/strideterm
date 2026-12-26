<template>
  <details class="git-card disclosure git-pr-meta-card">
    <summary>{{ field === "reviewer" ? "Request a GitHub review" : `Add GitHub ${field}` }}</summary>
    <form class="git-pr-form git-pr-meta-form" @submit.prevent="submit">
      <label class="git-pr-form__field git-pr-form__field--stacked">
        <span v-if="field === 'reviewer'" class="git-pr-form__label">GitHub username or organization/team</span>
        <span v-else class="git-pr-form__label"
          >{{ field === "labels" ? "Labels" : "GitHub usernames" }} (one per line)</span
        >
        <input v-if="field === 'reviewer'" v-model="text" class="git-pr-form__input" :disabled="busy" @input="reset" />
        <textarea v-else v-model="text" class="git-pr-form__input" rows="3" :disabled="busy" @input="reset" />
      </label>
      <div v-if="preview" class="git-card__hint git-pr-meta-form__preview">
        <p>{{ preview.repository }} #{{ preview.number }} · {{ preview.account }}</p>
        <ul class="plain-list">
          <li v-for="entry in preview.entries" :key="entry">{{ entry }}</li>
        </ul>
      </div>
      <div class="git-operation-actions git-operation-actions--end">
        <button
          v-if="preview"
          type="button"
          class="button button--ghost button--small"
          :disabled="busy"
          title="Discard this preview and change the entries"
          @click="reset"
        >
          Cancel
        </button>
        <button
          type="submit"
          class="button button--small"
          :disabled="!text.trim() || busy"
          :title="
            preview
              ? 'Send these entries to the pull request on GitHub'
              : 'Check the entries with GitHub first; nothing is changed yet'
          "
        >
          {{
            busy
              ? "Checking GitHub…"
              : preview
                ? field === "reviewer"
                  ? "Confirm review request"
                  : `Confirm ${field}`
                : field === "reviewer"
                  ? "Preview review request"
                  : `Preview ${field}`
          }}
        </button>
      </div>
      <p v-if="message" :class="['git-card__hint', failed && 'git-card__hint--warning']" role="status">{{ message }}</p>
    </form>
  </details>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import type {
  GitHubPullRequestLabelsRequest,
  GitHubPullRequestAssigneesRequest,
  GitHubPullRequestAssigneesResult,
  GitHubPullRequestLabelsResult,
  GitHubPullRequestReviewerRequest,
  GitHubPullRequestReviewerResult,
} from "../../../../electron/shared/github-pr-lookup.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { mayHaveBeenCreated } from "../../../lib/new-issue.js";
import { rlog } from "../../../lib/renderer-log.js";
import { useNotificationStore } from "../../../stores/notifications.js";

const props = defineProps<{
  target: Omit<GitHubPullRequestLabelsRequest, "labels" | "confirmation">;
  field: "labels" | "assignees" | "reviewer";
  updateLabels?: (request: GitHubPullRequestLabelsRequest) => Promise<GitHubPullRequestLabelsResult>;
  updateAssignees?: (request: GitHubPullRequestAssigneesRequest) => Promise<GitHubPullRequestAssigneesResult>;
  requestReviewer?: (request: GitHubPullRequestReviewerRequest) => Promise<GitHubPullRequestReviewerResult>;
}>();
const notifications = useNotificationStore();
let unmounted = false;
onBeforeUnmount(() => (unmounted = true));
const text = ref("");
const message = ref("");
const failed = ref(false);
const busy = ref(false);
const preview = ref<{ confirmation: string; account: string; repository: string; number: number; entries: string[] }>();

function reset() {
  preview.value = undefined;
  message.value = "";
  failed.value = false;
}

async function submit() {
  const entries = text.value
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries.length || busy.value) return;
  const confirmation = preview.value?.confirmation;
  reset();
  busy.value = true;
  try {
    const request = { ...props.target, ...(confirmation && { confirmation }) };
    const result =
      props.field === "labels"
        ? await props.updateLabels?.({ ...request, labels: entries })
        : props.field === "assignees"
          ? await props.updateAssignees?.({ ...request, assignees: entries })
          : await props.requestReviewer?.({ ...request, reviewer: text.value.trim() });
    if (!result) throw new Error("This GitHub action is unavailable.");
    if (result.kind === "preview") {
      preview.value = {
        ...result,
        entries: "labels" in result ? result.labels : "assignees" in result ? result.assignees : [result.reviewer],
      };
    } else {
      const reviewer = text.value.trim();
      text.value = "";
      message.value =
        props.field === "labels"
          ? "Labels applied."
          : props.field === "assignees"
            ? "Assignees added."
            : `Review requested from ${reviewer}.`;
    }
  } catch (error) {
    failed.value = true;
    message.value =
      confirmation && mayHaveBeenCreated(error)
        ? "The change may have reached GitHub. Check the pull request before trying again."
        : userFacingMessage(error, `Could not update GitHub ${props.field}.`);
    rlog("warn", "[github-pr] metadata change failed", { field: props.field, err: error });
    // The user may have left the pull request before the answer.
    if (unmounted) notifications.showError(`Could not update GitHub ${props.field}`, message.value);
  } finally {
    busy.value = false;
  }
}
</script>
