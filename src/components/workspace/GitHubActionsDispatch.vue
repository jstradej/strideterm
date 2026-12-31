<template>
  <div :class="['github-actions-dispatch', { 'github-actions-dispatch--open': open }]">
    <button
      v-if="!open"
      type="button"
      class="button button--ghost github-actions-dispatch__open"
      title="Choose a branch and inputs to run this workflow on GitHub"
      @click="open = true"
    >
      Run workflow
    </button>
    <form v-else class="github-actions-dispatch__card" @submit.prevent="submit">
      <fieldset :disabled="busy || Boolean(confirmation) || Boolean(outcome)">
        <legend>
          <span class="eyebrow">GitHub Actions · Run workflow</span>
          <strong>{{ workflowName }}</strong>
        </legend>
        <label><span>Branch or tag</span> <input v-model.trim="refName" required maxlength="256" /></label>
        <label
          ><span>Workflow inputs (JSON object, optional)</span>
          <textarea v-model="inputs" rows="3" maxlength="65535" placeholder="{}" />
        </label>
      </fieldset>
      <section v-if="confirmation" class="github-actions-dispatch__confirm" aria-label="Confirm workflow dispatch">
        <p class="github-actions-dispatch__question">
          Run {{ confirmation.target.workflow }} on {{ confirmation.target.ref }}?
        </p>
        <dl>
          <dt>Account</dt>
          <dd>{{ confirmation.target.account }} · {{ confirmation.target.host }}</dd>
          <dt>Repository</dt>
          <dd>{{ confirmation.target.repository }}</dd>
          <dt>Commit</dt>
          <dd>
            <code>{{ confirmation.target.headSha }}</code>
          </dd>
          <dt>Event</dt>
          <dd>workflow_dispatch</dd>
          <template v-if="confirmation.target.inputNames.length">
            <dt>Inputs</dt>
            <dd>{{ confirmation.target.inputNames.join(", ") }}</dd>
          </template>
        </dl>
      </section>
      <GitHubFailureCallout v-if="error" :message="error" />
      <GitHubFailureCallout v-if="outcome && outcomeFailed" :message="outcome" />
      <p v-else-if="outcome" role="status">{{ outcome }}</p>
      <div class="dialog__footer dialog__footer--end">
        <a
          v-if="link"
          class="button button--ghost"
          :href="link.url"
          target="_blank"
          rel="noopener noreferrer"
          :title="`${link.label} in the browser`"
          >{{ link.label }}</a
        >
        <button
          type="button"
          class="button button--ghost"
          :disabled="busy"
          :title="confirmation ? 'Go back and change the branch or inputs' : 'Close without running the workflow'"
          @click="close"
        >
          {{ confirmation ? "Back" : "Close" }}
        </button>
        <button
          v-if="!outcome"
          type="submit"
          :class="['button', busy && 'button--busy']"
          :disabled="busy"
          :title="
            confirmation
              ? 'Start the workflow run on GitHub'
              : 'Check the target before anything runs; nothing starts yet'
          "
        >
          {{
            confirmation ? (busy ? "Starting…" : "Confirm workflow run") : busy ? "Checking…" : "Review workflow run"
          }}
        </button>
      </div>
    </form>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import GitHubFailureCallout from "../common/GitHubFailureCallout.vue";
import { userFacingMessage } from "../../lib/error-message.js";
import { rlog } from "../../lib/renderer-log.js";
import { waitForGitHubAction } from "../../lib/repository-actions.js";
import { mayHaveBeenCreated } from "../../lib/new-issue.js";
import { staleConfirmationText } from "../../lib/github-wording.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import {
  gitHubActionsDispatchSchema,
  type GitHubActionsDispatchPreview,
} from "../../../electron/shared/github-actions-catalog.js";

const props = defineProps<{ connectionId: string; repository: string; workflowId: number; workflowName: string }>();
const emit = defineEmits<{ (e: "busy", busy: boolean): void }>();
const appStore = useAppStore();
const notifications = useNotificationStore();
const open = ref(false);
const busy = ref(false);
// The pane holds its workflow and repository controls while a request is in flight (a switch would remount this
// card and lose the outcome).
watch(busy, (value) => emit("busy", value));
let unmounted = false;
onBeforeUnmount(() => {
  unmounted = true;
  if (busy.value) emit("busy", false);
});
const refName = ref("");
const inputs = ref("");
const error = ref("");
const outcome = ref("");
// The outcome is a rejection or could not be confirmed: shown as a warning, not a neutral status.
const outcomeFailed = ref(false);
const link = ref<{ label: string; url: string }>();
const confirmation = ref<{ target: GitHubActionsDispatchPreview; id: string }>();

function close() {
  error.value = "";
  if (confirmation.value) confirmation.value = undefined;
  else {
    open.value = false;
    outcome.value = "";
    outcomeFailed.value = false;
    link.value = undefined;
  }
}

const dispatchOutcomeText = {
  rejected:
    "GitHub rejected the run request. Check that the workflow has a workflow_dispatch trigger and that the inputs match the ones it declares.",
  uncertain: "The run request could not be confirmed. Check the workflow runs on GitHub before running it again.",
};

// The pane was closed while the request was in flight.
function reportHiddenOutcome(repository: string, workflowName: string, kind: string) {
  const title = `Run workflow: ${workflowName} (${repository})`;
  if (kind === "accepted") notifications.pushEphemeralToast({ title, body: "GitHub accepted the workflow run." });
  else if (kind === "rejected") notifications.showError(title, dispatchOutcomeText.rejected);
  else if (kind === "stale") notifications.showError(title, staleConfirmationText("workflow request"));
  else notifications.showError(title, dispatchOutcomeText.uncertain);
}

async function submit() {
  const request = appStore.getApi()?.runGitHubActionsCommand;
  if (!request || busy.value || outcome.value) return;
  error.value = "";
  let values: unknown;
  try {
    values = inputs.value.trim() ? JSON.parse(inputs.value) : {};
  } catch {
    error.value = "Enter workflow inputs as a JSON object.";
    return;
  }
  const plan = confirmation.value;
  const parsed = gitHubActionsDispatchSchema.safeParse({
    connectionId: props.connectionId,
    repository: props.repository,
    workflowId: props.workflowId,
    action: "dispatch",
    ref: refName.value,
    inputs: values,
    ...(plan && { confirmation: plan.id }),
  });
  if (!parsed.success) {
    error.value = "Check the branch or tag name and the workflow inputs.";
    return;
  }
  busy.value = true;
  try {
    let result = await request(parsed.data);
    if (result.kind === "pending" && result.operationId) {
      outcome.value = "Waiting for GitHub to confirm the workflow run…";
      result = await waitForGitHubAction(result.operationId);
      outcome.value = "";
    }
    if (unmounted) {
      // The pane was closed while the request was in flight: a preview changed nothing, but a run's outcome must
      // still reach the user.
      if (result.kind !== "preview") reportHiddenOutcome(parsed.data.repository, props.workflowName, result.kind);
      return;
    }
    if (result.kind === "preview") {
      const target = result.target;
      const { repository, workflowId, ref, inputs } = parsed.data;
      const inputNames = Object.keys(inputs).sort();
      if (
        target.action !== "dispatch" ||
        target.repository.toLowerCase() !== repository.toLowerCase() ||
        target.workflowId !== workflowId ||
        (target.ref !== `refs/heads/${ref}` && target.ref !== `refs/tags/${ref}`) ||
        target.inputNames.length !== inputNames.length ||
        [...target.inputNames].sort().some((name, index) => name !== inputNames[index])
      ) {
        throw new Error("The Actions confirmation did not match the selected workflow.");
      }
      confirmation.value = { target, id: result.confirmation };
      return;
    }
    const actionsUrl = plan ? URL.parse(plan.target.actionsUrl) : null;
    const verifiedActionsUrl =
      actionsUrl &&
      (actionsUrl.protocol === "https:" || actionsUrl.protocol === "http:") &&
      !actionsUrl.username &&
      !actionsUrl.password &&
      !actionsUrl.search &&
      !actionsUrl.hash &&
      actionsUrl.pathname.toLowerCase() === `/${parsed.data.repository.toLowerCase()}/actions`
        ? actionsUrl.href
        : undefined;
    confirmation.value = undefined;
    if (result.kind === "accepted") {
      outcome.value = "GitHub accepted the workflow run.";
      if (verifiedActionsUrl) {
        const runId = result.runId;
        link.value =
          runId !== undefined && Number.isSafeInteger(runId) && runId > 0
            ? { url: `${verifiedActionsUrl}/runs/${runId}`, label: `Open run #${runId} on GitHub` }
            : { url: verifiedActionsUrl, label: "Open workflow runs on GitHub" };
      }
    } else {
      // Returned as results, not thrown: shown as a warning and logged, so they never look like success.
      rlog("warn", "[github-actions] workflow run was not started", {
        action: "dispatch",
        repository: parsed.data.repository,
        workflowId: parsed.data.workflowId,
        kind: result.kind,
      });
      if (result.kind === "stale") {
        error.value = staleConfirmationText("workflow request");
      } else if (result.kind === "rejected") {
        outcome.value = dispatchOutcomeText.rejected;
        outcomeFailed.value = true;
      } else {
        outcome.value = dispatchOutcomeText.uncertain;
        outcomeFailed.value = true;
        if (verifiedActionsUrl) link.value = { url: verifiedActionsUrl, label: "Open workflow runs on GitHub" };
      }
    }
  } catch (cause) {
    confirmation.value = undefined;
    if (plan && mayHaveBeenCreated(cause)) {
      if (unmounted) reportHiddenOutcome(parsed.data.repository, props.workflowName, "uncertain");
      else {
        outcome.value = dispatchOutcomeText.uncertain;
        outcomeFailed.value = true;
      }
      return;
    }
    const message = userFacingMessage(cause, "Could not prepare the workflow run.");
    if (unmounted) notifications.showError(`Run workflow failed: ${props.workflowName}`, message);
    else error.value = message;
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
/* Closed: one button in the Actions workflow row. Open: a card on its own line, framed like a dialog. */
.github-actions-dispatch--open {
  flex: 1 0 100%;
}
.github-actions-dispatch__open {
  padding: 0 12px;
  white-space: nowrap;
}
.github-actions-dispatch__card {
  display: grid;
  gap: 10px;
  max-width: 640px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--panel);
  font-size: 12px;
}
.github-actions-dispatch__card p {
  margin: 0;
}
fieldset {
  display: grid;
  gap: 10px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
legend {
  display: grid;
  gap: 2px;
  padding: 0;
  margin-bottom: 10px;
  font-size: 14px;
}
legend .eyebrow {
  margin: 0;
}
textarea {
  resize: vertical;
  font-family: "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", monospace;
  font-size: 12px;
}
.github-actions-dispatch__confirm {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: 6px;
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}
.github-actions-dispatch__question {
  font-weight: 600;
}
dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
}
dt {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dialog__footer a {
  text-decoration: none;
}

/* Phones: 36px touch targets; the actions stay a right-aligned row instead of the global stacked footer. */
@media (max-width: 768px), (max-height: 500px) {
  .github-actions-dispatch__card {
    padding: 12px;
  }
  .github-actions-dispatch__card input {
    box-sizing: border-box;
    height: 36px;
  }
  .github-actions-dispatch__card .dialog__footer {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .github-actions-dispatch__card .dialog__footer .button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-height: 36px;
  }
}
@media (max-width: 560px) {
  dl {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  dd + dt {
    margin-top: 6px;
  }
}
</style>
