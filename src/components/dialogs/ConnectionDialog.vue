<template>
  <div class="dialog" style="width: min(680px, 100%)">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">{{ providerLabel }}</p>
        <h2>{{ connection ? "Edit connection" : "Add connection" }}</h2>
      </div>
    </div>
    <form class="form" @submit.prevent="handleSubmit">
      <!-- First, because it decides whether everything below is used at all, not only the refresh. -->
      <label class="connection-dialog__check">
        <input v-model="draft.enabled" type="checkbox" :title="copy.enabledTitle" />
        <span>Use this connection</span>
      </label>
      <div :class="copy.twoColumnGrid ? 'grid grid--two-col' : 'grid'">
        <label>
          <span>Label</span>
          <input
            ref="labelRef"
            v-model="draft.label"
            required
            data-validation-required="Enter a name for this connection."
            maxlength="60"
            :title="copy.labelTitle"
          />
        </label>
        <label>
          <span>Refresh every (seconds)</span>
          <input
            v-model.number="draft.pollSeconds"
            type="number"
            :min="isGitea ? 30 : 15"
            max="3600"
            :disabled="!draft.enabled"
            :title="draft.enabled ? copy.pollSecondsTitle : 'This connection is not used, so it is not refreshed.'"
          />
        </label>
      </div>
      <label v-if="isGitea">
        <span>Instance URL</span>
        <input
          v-model="draft.hostUrl"
          placeholder="https://gitea.example.com"
          required
          :readonly="!!connection"
          data-validation-required="Enter the Gitea instance URL."
          maxlength="300"
        />
        <small v-if="tokenPage"
          ><a :href="tokenPage" target="_blank" rel="noopener noreferrer">Manage Gitea access tokens</a></small
        >
      </label>
      <label v-else-if="isGitLab">
        <span>Host URL</span>
        <input
          v-model="draft.hostUrl"
          placeholder="https://gitlab.com"
          required
          data-validation-required="Enter your GitLab URL."
          maxlength="300"
        />
        <small style="color: var(--muted); font-size: 12px"
          >Use https://gitlab.com for GitLab.com or the URL of your self-managed instance. An instance served under a
          relative URL (https://host/gitlab) works too.</small
        >
        <small
          v-if="insecureHostUrl"
          class="connection-dialog__warning"
          role="alert"
          data-testid="gitlab-insecure-url"
          style="color: var(--danger, #e26b6b); font-size: 12px"
          >This URL uses plain http: the access token is sent unencrypted on every request. Use https unless the
          instance is only reachable on a trusted local network.</small
        >
      </label>
      <label v-else-if="isGitHub">
        <span>Host URL</span>
        <input
          v-model="draft.hostUrl"
          placeholder="https://github.com"
          required
          data-validation-required="Enter your GitHub or GitHub Enterprise URL."
          maxlength="300"
          title="The web address of your GitHub: https://github.com, or your GitHub Enterprise Server URL."
        />
        <small style="color: var(--muted); font-size: 12px"
          >Use https://github.com for GitHub.com or your GitHub Enterprise Server URL.</small
        >
      </label>
      <label v-else-if="isAzure">
        <span>Organization URL</span>
        <input
          v-model="draft.orgUrl"
          placeholder="https://dev.azure.com/your-org"
          required
          data-validation-required="Enter your Azure DevOps organization URL."
          maxlength="300"
          title="Your Azure DevOps organization root URL. Pasting a project or repository page URL also works — strIDEterm will normalize it down to the org root."
        />
        <small style="color: var(--muted); font-size: 12px"
          >A project or repository page URL also works. The app will normalize it.</small
        >
      </label>
      <template v-if="isGitea">
        <label>
          <span>PAT {{ connection ? "(leave empty to keep current token)" : "" }}</span>
          <input
            v-model="draft.pat"
            type="password"
            autocomplete="off"
            placeholder="Personal Access Token"
            maxlength="300"
          />
          <small
            >Use <code>read:user</code>, <code>read:repository</code> and <code>read:issue</code> for reads. Use
            <code>write:repository</code> and <code>write:issue</code> for reviews, Actions, and issue edits.</small
          >
        </label>
      </template>
      <template v-else-if="isGitLab">
        <label>
          <span>PAT {{ connection ? "(leave empty to keep current token)" : "" }}</span>
          <input
            v-model="draft.pat"
            type="password"
            autocomplete="off"
            placeholder="Personal Access Token"
            maxlength="300"
          />
          <small style="color: var(--muted); font-size: 12px"
            >Scope <code>read_api</code> reads merge requests; <code>api</code> is needed to comment, approve, merge and
            retry pipelines. <code>read_repository</code> / <code>write_repository</code> are only for git clone and
            push; the API does not cover them. Stored in the OS credential store, never shown again.</small
          >
        </label>
      </template>
      <template v-else-if="isGitHub">
        <label>
          <span>PAT {{ connection ? "(leave empty to keep current token)" : "" }}</span>
          <input
            v-model="draft.pat"
            type="password"
            placeholder="Personal Access Token"
            maxlength="300"
            title="Personal access token. Stored in the OS credential store, never in the state file. When editing, leave empty to keep the existing token."
          />
          <small style="color: var(--muted); font-size: 12px"
            >Classic token: repo scope, plus read:project (project to edit fields) for the Projects tab. Fine-grained
            token: access to your repositories, plus Projects access for organization projects. Stored in the OS
            credential store.</small
          >
        </label>
      </template>
      <div v-else-if="isAzure" class="grid grid--two-col">
        <label>
          <span>Login / UPN</span>
          <input
            v-model="draft.login"
            placeholder="me@company.com"
            required
            data-validation-required="Enter the Azure DevOps account email or user name used for Git authentication."
            maxlength="200"
            title="Your Azure DevOps account email / UPN. Used for git authentication when checking out PRs and pushing branches."
          />
        </label>
        <label>
          <span>PAT {{ connection ? "(leave empty to keep current token)" : "" }}</span>
          <input
            v-model="draft.pat"
            type="password"
            placeholder="Personal Access Token"
            maxlength="300"
            title="Personal Access Token (Code: read+write, Pull Request: read+write). Stored encrypted in the OS credential store; not in plain text. When editing, leave empty to keep the existing token."
          />
        </label>
      </div>
      <label>
        <span>Review checkout root</span>
        <div class="input-with-action">
          <input
            v-model="draft.reviewRoot"
            :placeholder="`C:/Users/me/.strideterm/${providerInfo.reviewRootDir}`"
            maxlength="500"
            :title="copy.reviewRootTitle"
          />
          <button
            v-if="canBrowse"
            type="button"
            class="button button--ghost input-with-action__btn"
            :title="copy.browseTitle"
            @click="browseReviewRoot"
          >
            Browse
          </button>
        </div>
      </label>
      <label v-if="isGitLab">
        <span>Project filters</span>
        <input v-model="draft.projectFilters" placeholder="group/project, group/subgroup" maxlength="500" />
        <small style="color: var(--muted); font-size: 12px"
          >Optional, comma-separated project or group paths. Empty = every project you are a member of.</small
        >
      </label>
      <label v-if="isGitLab">
        <span>SSH host (optional)</span>
        <input v-model="draft.sshHost" placeholder="gitlab-ssh.example.com" maxlength="300" />
        <small style="color: var(--muted); font-size: 12px"
          >Only when git over SSH uses a different host than the URL above.</small
        >
      </label>
      <div v-else-if="isGitHub || isAzure || isGitea" :class="copy.twoColumnGrid ? 'grid grid--two-col' : 'grid'">
        <label v-if="isGitHub">
          <span>Owner filters</span>
          <input
            v-model="draft.ownerFilters"
            placeholder="my-org, my-user"
            maxlength="500"
            title="Comma-separated GitHub organization or user names to include. Empty means every owner the token can see."
          />
          <small style="color: var(--muted); font-size: 12px"
            >Comma-separated GitHub org or user names. Leave empty to include every owner.</small
          >
        </label>
        <label v-else-if="isAzure">
          <span>Project filters</span>
          <input
            v-model="draft.projectFilters"
            placeholder="Platform, Mobile"
            maxlength="500"
            title="Comma-separated list of Azure DevOps project names or ids to poll. Empty = poll all projects visible to your PAT."
          />
          <small style="color: var(--muted); font-size: 12px">Comma-separated project ids or names.</small>
        </label>
        <label>
          <span>Repository filters</span>
          <input
            v-model="draft.repositoryFilters"
            :placeholder="copy.repositoryFiltersPlaceholder"
            maxlength="500"
            :title="copy.repositoryFiltersTitle"
          />
          <small style="color: var(--muted); font-size: 12px">{{ copy.repositoryFiltersHint }}</small>
        </label>
      </div>
      <div
        v-if="errorMessage"
        class="connection-dialog__result connection-dialog__result--error"
        role="alert"
        data-testid="connection-test-error"
      >
        <strong><span aria-hidden="true">✕</span> {{ errorMessage }}</strong>
      </div>
      <div
        v-if="verification"
        class="connection-dialog__result connection-dialog__result--ok"
        role="status"
        data-testid="connection-test-ok"
      >
        <strong><span aria-hidden="true">✓</span> Connection verified</strong>
        <template v-if="isGitLab">
          <small style="color: var(--muted)"
            >Authenticated as <strong>{{ gitlabInfo.login }}</strong>{{
              gitlabInfo.name && gitlabInfo.name !== gitlabInfo.login ? ` (${gitlabInfo.name})` : ""
            }}</small
          >
          <small v-if="gitlabInfo.version" style="color: var(--muted)"
            >Server GitLab {{ gitlabInfo.version }}{{ gitlabInfo.plan ? ` (${gitlabInfo.plan})` : "" }}</small
          >
          <small v-if="gitlabInfo.scopes.length" style="color: var(--muted)"
            >Token scopes: {{ gitlabInfo.scopes.join(", ") }}</small
          >
          <small v-if="gitlabInfo.expiresAt" style="color: var(--muted)"
            >Token expires {{ gitlabInfo.expiresAt }}</small
          >
          <small v-else-if="gitlabInfo.hasToken" style="color: var(--muted)">Token does not expire.</small>
          <small v-if="gitlabInfo.isBot" role="alert" style="color: var(--warning, var(--danger))"
            >This token belongs to a bot user (project or group access token). Review actions will appear as that
            bot.</small
          >
          <small
            v-for="warning in gitlabInfo.warnings"
            :key="warning"
            role="alert"
            style="color: var(--warning, var(--danger))"
            >{{ warning }}</small
          >
        </template>
        <template v-else-if="isGitHub || isGitea">
          <small v-if="isGitea && verification.version">Server Gitea {{ verification.version }}</small>
          <small style="color: var(--muted)"
            >Authenticated as <strong>{{ verification.login }}</strong>{{
              verification.name && verification.name !== verification.login ? ` (${verification.name})` : ""
            }}</small
          >
        </template>
        <template v-else-if="isAzure">
          <small style="color: var(--muted)">{{ verification.projectCount }} projects available.</small>
          <div style="display: flex; flex-wrap: wrap; gap: 6px">
            <span
              v-for="project in (verification.projects || []).slice(0, 8)"
              :key="project.name"
              class="workspace-chip"
              >{{ project.name }}</span
            >
          </div>
        </template>
      </div>
      <footer :class="copy.twoColumnGrid ? 'dialog__footer dialog__footer--end' : 'dialog__footer'">
        <button
          type="button"
          class="button button--ghost"
          :title="copy.cancelTitle"
          :disabled="busy"
          @click="emit('cancel')"
        >
          Cancel
        </button>
        <button
          type="button"
          :class="['button', 'button--ghost', busy && 'button--busy']"
          :disabled="busy"
          :title="copy.testTitle"
          @click="testConnection"
        >
          {{ busy ? "Testing…" : "Test connection" }}
        </button>
        <button type="submit" :class="['button', busy && 'button--busy']" :disabled="busy" :title="copy.saveTitle">
          {{ busy ? "Saving…" : "Save connection" }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { giteaTokenPage } from "../../../electron/shared/gitea-host.js";
import type { GiteaConnectionInput } from "../../../electron/shared/gitea-requests.js";
import type { ReviewWorkspaceKind } from "../../../electron/shared/review-providers.js";
import { ref, reactive, computed, inject, onMounted, useAttrs } from "vue";
import { confirmDiscardConnection } from "./settings/confirm-discard-connection.js";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import { useConnectionDialogForm } from "../../composables/useConnectionDialogForm.js";
import { useDirectoryPicker } from "../../composables/useDirectoryPicker.js";
import {
  REVIEW_PROVIDERS,
  assertNever,
  providerFromWorkspaceKind,
  type ReviewProviderId,
} from "../../../electron/shared/review-providers.js";

defineOptions({ inheritAttrs: false });

interface ConnectionDraftSource {
  id?: string;
  label?: string;
  orgUrl?: string;
  login?: string;
  hostUrl?: string;
  sshHost?: string;
  reviewRoot?: string;
  projectFilters?: string[];
  ownerFilters?: string[];
  repositoryFilters?: string[];
  pollSeconds?: number;
  enabled?: boolean;
}

interface VerificationResult {
  projectCount?: number;
  version?: string;
  projects?: { name: string }[];
  login?: string;
  name?: string;
  /** GitLab: what verification learned about the server and token (the token itself is never returned). */
  isBot?: boolean;
  warnings?: string[];
  server?: { version?: string; plan?: string };
  token?: { scopes?: string[]; expiresAt?: string | null };
  tokenInfo?: { scopes?: string[]; expiresAt?: string | null };
}

interface Props {
  connection?: ConnectionDraftSource | null;
  defaultReviewRoot?: string;
  /** Workspace kind of the provider; required, so an omitted value is an error and never Azure DevOps. */
  provider: ReviewWorkspaceKind;
}

const props = withDefaults(defineProps<Props>(), {
  connection: null,
  defaultReviewRoot: "",
});

const emit = defineEmits<{
  cancel: [];
}>();
const attrs = useAttrs();

const providerId: ReviewProviderId = (() => {
  const id = providerFromWorkspaceKind(props.provider);
  if (!id) throw new Error(`Unknown connection provider: ${String(props.provider)}`);
  return id;
})();
const providerInfo = REVIEW_PROVIDERS[providerId];
const isGitHub = computed(() => providerId === "github");
const isGitLab = computed(() => providerId === "gitlab");
const isGitea = computed(() => providerId === "gitea");
const isAzure = computed(() => providerId === "azure-devops");
// A plain-http GitLab host sends the PAT in cleartext. It is allowed (a lab instance may have no TLS) but warned about.
const insecureHostUrl = computed(() => isGitLab.value && /^http:\/\//i.test(draft.hostUrl.trim()));
const providerLabel = computed(() => providerInfo.label);

/** Per-provider form copy and layout; a new provider id fails typecheck here until it has an entry. */
interface FormCopy {
  twoColumnGrid: boolean;
  defaultHostUrl: string;
  labelTitle?: string;
  pollSecondsTitle?: string;
  reviewRootTitle?: string;
  browseTitle?: string;
  repositoryFiltersPlaceholder?: string;
  repositoryFiltersTitle?: string;
  repositoryFiltersHint?: string;
  enabledTitle?: string;
  cancelTitle?: string;
  testTitle?: string;
  saveTitle?: string;
}
const FORM_COPY: Record<ReviewProviderId, FormCopy> = {
  "azure-devops": {
    twoColumnGrid: true,
    defaultHostUrl: "",
    labelTitle: "Human-readable name for this Azure DevOps connection. Shown in the inbox header and connection list.",
    pollSecondsTitle:
      "How often (in seconds) strIDEterm should re-poll Azure DevOps for this connection. Lower = fresher but more API calls; minimum 15s, maximum 1 hour.",
    reviewRootTitle:
      "Local directory under which strIDEterm will create per-PR review worktrees. Each PR gets a folder named pr-<id>; cloning is shared across PRs from the same repo.",
    browseTitle: "Pick a directory using the OS file picker.",
    repositoryFiltersPlaceholder: "web-app, api",
    repositoryFiltersTitle:
      "Comma-separated list of repository names or ids inside the filtered projects. Empty = include every repo in the selected projects.",
    repositoryFiltersHint: "Optional repo ids or names.",
    enabledTitle:
      "When unchecked, strIDEterm keeps the connection and its settings but does not use it: no inbox refresh, no search, no New Branch and no agent tools through it. Useful for pausing one connection without deleting it.",
    cancelTitle: "Discard the changes you made and close the dialog.",
    testTitle:
      "Verify the URL, login and PAT against Azure DevOps and list the projects this connection can see. Does not save.",
    saveTitle: "Save this connection and (when enabled) start polling it on the configured interval.",
  },
  github: {
    twoColumnGrid: false,
    defaultHostUrl: "https://github.com",
    labelTitle: "Name for this connection. Shown in the inbox header and in the connection pickers.",
    pollSecondsTitle:
      "How often (in seconds) strIDEterm refreshes the inbox for this connection. Lower is fresher but uses more of your GitHub rate limit; minimum 15 s, maximum 1 hour.",
    reviewRootTitle:
      "Local directory under which strIDEterm creates review worktrees, one folder per pull request. Leave empty for the default.",
    browseTitle: "Pick a directory using the OS file picker.",
    repositoryFiltersPlaceholder: "owner/repo, owner/other-repo",
    repositoryFiltersTitle:
      "Comma-separated owner/repo names to include. Empty means every repository of the owners above.",
    repositoryFiltersHint: "Optional owner/repo names. Leave empty to include every repository.",
    enabledTitle:
      "When unchecked, strIDEterm keeps the connection and its settings but does not use it: no inbox refresh, no search, no New Branch and no agent tools through it. Useful for pausing one connection without deleting it.",
    cancelTitle: "Discard the changes you made and close the dialog.",
    testTitle: "Verify the URL and token against GitHub and show who the token signs in as. Does not save.",
    saveTitle: "Save this connection and (when enabled) start refreshing it on the configured interval.",
  },
  gitlab: { twoColumnGrid: false, defaultHostUrl: "https://gitlab.com" },
  gitea: {
    twoColumnGrid: false,
    defaultHostUrl: "",
    repositoryFiltersPlaceholder: "owner/repo, team/*",
    repositoryFiltersHint: "Optional comma-separated owner/repository names or owner/*.",
  },
};
const copy = FORM_COPY[providerId];

const gitlabInfo = computed(() => {
  const v = verification.value;
  const token = v?.tokenInfo ?? v?.token ?? null;
  return {
    login: v?.login ?? "",
    name: v?.name ?? "",
    version: v?.server?.version ?? "",
    plan: v?.server?.plan ?? "",
    hasToken: token !== null,
    scopes: token?.scopes ?? [],
    expiresAt: token?.expiresAt ?? "",
    isBot: v?.isBot === true,
    warnings: v?.warnings ?? [],
  };
});

const api = inject<Transport>(apiKey);
const { canBrowse, pickDirectory } = useDirectoryPicker(api);
const labelRef = ref<HTMLInputElement | null>(null);

const draft = reactive({
  id: props.connection?.id || "",
  label: props.connection?.label || "",
  orgUrl: props.connection?.orgUrl || "",
  login: props.connection?.login || "",
  hostUrl: props.connection?.hostUrl || copy.defaultHostUrl,
  sshHost: props.connection?.sshHost || "",
  pat: "",
  reviewRoot: props.connection?.reviewRoot || props.defaultReviewRoot || "",
  projectFilters: (props.connection?.projectFilters || []).join(", "),
  ownerFilters: (props.connection?.ownerFilters || []).join(", "),
  repositoryFilters: (props.connection?.repositoryFilters || []).join(", "),
  pollSeconds: props.connection?.pollSeconds || 120,
  enabled: props.connection?.enabled !== false,
});

const initialDraft = JSON.stringify(draft);
async function requestClose() {
  if (busy.value) return;
  if (JSON.stringify(draft) === initialDraft || (await confirmDiscardConnection(`${providerLabel.value} connection`)))
    emit("cancel");
}
defineExpose({ requestClose });

const tokenPage = computed(() => giteaTokenPage(draft.hostUrl));

onMounted(() => labelRef.value?.focus());

function buildDraftPayload() {
  const base = {
    id: draft.id,
    label: draft.label.trim(),
    pat: draft.pat.trim(),
    reviewRoot: draft.reviewRoot.trim(),
    enabled: draft.enabled,
    pollSeconds: Number(draft.pollSeconds) || 120,
    repositoryFilters: draft.repositoryFilters
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
  };
  const filterList = (value: string) =>
    value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  switch (providerId) {
    case "gitea":
      return { ...base, id: base.id || undefined, hostUrl: draft.hostUrl.trim() };
    case "gitlab":
      return {
        id: base.id,
        label: base.label,
        pat: base.pat,
        reviewRoot: base.reviewRoot,
        enabled: base.enabled,
        pollSeconds: base.pollSeconds,
        hostUrl: draft.hostUrl.trim(),
        sshHost: draft.sshHost.trim(),
        projectFilters: filterList(draft.projectFilters),
      };
    case "github":
      return { ...base, hostUrl: draft.hostUrl.trim(), ownerFilters: filterList(draft.ownerFilters) };
    case "azure-devops":
      return {
        ...base,
        orgUrl: draft.orgUrl.trim(),
        login: draft.login.trim(),
        projectFilters: filterList(draft.projectFilters),
      };
    default:
      return assertNever(providerId, "Unhandled connection provider");
  }
}

const { busy, errorMessage, verification, browseReviewRoot, testConnection, handleSubmit } = useConnectionDialogForm<
  ReturnType<typeof buildDraftPayload>,
  VerificationResult
>({
  draft,
  defaultReviewRoot: () => props.defaultReviewRoot,
  browseDirectory: canBrowse.value ? pickDirectory : undefined,
  buildPayload: buildDraftPayload,
  verify: (payload) => {
    switch (providerId) {
      case "gitea":
        return api?.verifyGiteaConnection?.({ ...payload, hostUrl: draft.hostUrl.trim() } as GiteaConnectionInput) as
          Promise<VerificationResult | null> | undefined;
      case "gitlab":
        return api?.verifyGitLabConnection?.(payload) as Promise<VerificationResult | null> | undefined;
      case "github":
        return api?.verifyGitHubConnection?.(payload) as Promise<VerificationResult | null> | undefined;
      case "azure-devops":
        return api?.verifyAzureConnection?.(payload) as Promise<VerificationResult | null> | undefined;
      default:
        return assertNever(providerId, "Unhandled connection provider");
    }
  },
  onSave: (payload) => (attrs.onSave as ((payload: unknown) => Promise<void>) | undefined)?.(payload),
  providerLabel: providerLabel.value,
});
</script>

<style scoped>
.connection-dialog__check {
  display: flex;
  align-items: center;
  gap: 8px;
  justify-self: start;
  cursor: pointer;
}

.connection-dialog__check input {
  width: auto;
  margin: 0;
}

.connection-dialog__check span {
  font-size: 13px;
  text-transform: none;
  letter-spacing: normal;
  color: inherit;
}

.connection-dialog__result {
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px 12px;
  display: grid;
  gap: 4px;
  font-size: 13px;
}

.connection-dialog__result strong {
  font-size: 13px;
}

.connection-dialog__result small {
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.connection-dialog__result--ok {
  border-color: var(--success);
  background: color-mix(in srgb, var(--success) 10%, transparent);
}

.connection-dialog__result--ok > strong {
  color: var(--success-fg);
}

.connection-dialog__result--error {
  border-color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}

.connection-dialog__result--error > strong {
  color: var(--danger-fg);
}
</style>
