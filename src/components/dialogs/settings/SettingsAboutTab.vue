<template>
  <div class="about-content settings-fields">
    <div class="about-product">
      <img class="about-logo" src="../../../icon.svg" alt="" />
      <div>
        <h2>strIDEterm</h2>
        <p>Organize your terminals, coding agents, Git repositories and Docker containers in project workspaces.</p>
      </div>
    </div>

    <div class="about-installation">
      <div class="about-build">
        <div>
          <div class="about-version">
            <h2>{{ api?.isRemote ? "Host version" : "Version" }} {{ appVersion || "unavailable" }}</h2>
            <button
              v-if="appVersion && canCopy"
              type="button"
              class="about-copy"
              :title="copied ? 'Copied' : 'Copy version details'"
              :aria-label="copied ? 'Copied' : 'Copy version details'"
              @click="copyVersion"
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path v-if="copied" d="m3 10 5 5 9-10" />
                <template v-else>
                  <rect x="7" y="7" width="10" height="11" rx="2" />
                  <path d="M4.5 13H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v.5" />
                </template>
              </svg>
            </button>
          </div>
          <p v-if="buildDetails" class="about-platform">{{ buildDetails }}</p>
        </div>

        <div class="about-actions">
          <a
            v-if="repo && distribution !== 'microsoft-store'"
            :href="repo + '/releases'"
            target="_blank"
            rel="noopener noreferrer"
            class="link-accent"
            >Release notes</a
          >
          <template v-if="appUpdate.phase !== 'unsupported'">
            <button v-if="appUpdate.phase === 'ready'" type="button" class="button" @click="emit('restart-for-update')">
              Restart and install
            </button>
            <button
              v-else-if="updateActionLabel"
              type="button"
              class="button button--ghost"
              @click="emit('download-update')"
            >
              {{ updateActionLabel }}
            </button>
          </template>
          <button
            v-else-if="canCheckUpdates"
            type="button"
            class="button button--ghost"
            :disabled="checkingUpdate"
            @click="emit('check-updates')"
          >
            {{ checkingUpdate ? "Checking..." : "Check for updates" }}
          </button>
        </div>
      </div>

      <template v-if="appUpdate.phase !== 'unsupported'">
        <div
          v-if="updateMessage"
          class="update-banner"
          :class="{ 'update-banner--current': appUpdate.phase === 'current' }"
        >
          <p class="update-banner__text" role="status">{{ updateMessage }}</p>
          <progress
            v-if="appUpdate.phase === 'downloading'"
            :value="appUpdate.percent"
            max="100"
            aria-label="Update download"
          />
          <a
            v-if="appUpdate.phase === 'failed'"
            :href="APP_UPDATE_RELEASES_URL"
            class="link-accent"
            @click.prevent="openRelease"
            >Download from GitHub</a
          >
        </div>
      </template>
      <div v-else-if="updateInfo" class="update-banner" :class="updateInfo.kind">
        <p class="update-banner__text" role="status">{{ updateInfo.message }}</p>
        <a
          v-if="updateInfo.url"
          :href="updateInfo.url"
          class="link-accent"
          @click.prevent="api?.openExternal?.(updateInfo.url)"
          >{{ updateInfo.linkLabel || "View release" }}</a
        >
      </div>
      <p v-else-if="checkingUpdate" role="status">Checking for updates…</p>
    </div>

    <div v-if="repo">
      <h2 class="settings-section-heading">Resources</h2>
      <div class="about-resources">
        <a
          v-for="resource in resources"
          :key="resource.label"
          :href="repo + resource.path"
          target="_blank"
          rel="noopener noreferrer"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true"><path :d="resource.icon" /></svg>
          {{ resource.label }}
          <svg class="about-external" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 15 15 5M6 5h9v9" /></svg>
        </a>
      </div>
    </div>

    <footer class="about-footer">
      <span>© 2025 strIDEterm Contributors</span>
      <template v-if="repo">
        <a :href="repo + '/blob/HEAD/LICENSE'" target="_blank" rel="noopener noreferrer">MIT license</a>
        <a :href="repo + '/blob/HEAD/PRIVACY.md'" target="_blank" rel="noopener noreferrer">Privacy policy</a>
      </template>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import type { AppDistribution } from "../../../../electron/shared/app-distribution.js";
import { DISTRIBUTION_INFO } from "../../../app/distribution-info.js";
import { APP_UPDATE_RELEASES_URL, type AppUpdateStatus } from "../../../../electron/shared/app-update.js";
import type { Transport } from "../../../transport.js";
import { useNotificationStore } from "../../../stores/notifications.js";

interface UpdateInfo {
  kind: string;
  message: string;
  url: string;
  linkLabel?: string;
}

interface Props {
  api?: Transport | null;
  appVersion?: string;
  platform?: string;
  distribution?: AppDistribution | "";
  repositoryUrl?: string;
  checkingUpdate?: boolean;
  canCheckUpdates?: boolean;
  updateInfo?: UpdateInfo | null;
  appUpdate?: AppUpdateStatus;
  hasNewerVersion?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  api: null,
  appVersion: "",
  platform: "",
  distribution: "",
  repositoryUrl: "",
  checkingUpdate: false,
  canCheckUpdates: true,
  updateInfo: null,
  appUpdate: () => ({ phase: "unsupported" }),
  hasNewerVersion: false,
});

const emit = defineEmits<{
  "check-updates": [];
  "download-update": [];
  "restart-for-update": [];
}>();

const repo = computed(() => props.repositoryUrl.replace(/\/+$/, ""));
const resources = [
  { label: "Documentation", path: "#features", icon: "M10 5Q6 2 2 4v12q4-2 8 1 4-3 8-1V4q-4-2-8 1v12" },
  {
    label: "Keyboard shortcuts",
    path: "#keyboard-shortcuts",
    icon: "M3 4h14q2 0 2 2v8q0 2-2 2H3q-2 0-2-2V6q0-2 2-2ZM5 8h.1M8.3 8h.1M11.6 8h.1M15 8h.1M6 12h8",
  },
  { label: "GitHub repository", path: "", icon: "m6 5-5 5 5 5m8-10 5 5-5 5M12 3 8 17" },
  { label: "Report an issue", path: "/issues/new", icon: "M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10 6v5m0 3h.01" },
];

const buildDetails = computed(() => {
  const platform =
    ({ darwin: "macOS", win32: "Windows", linux: "Linux" } as Record<string, string>)[props.platform] || props.platform;
  const build = props.distribution && DISTRIBUTION_INFO[props.distribution]?.label;
  if (!platform || build?.startsWith(platform)) return build;
  return [platform, build].filter(Boolean).join(" · ");
});

const canCopy = typeof navigator.clipboard?.writeText === "function";
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout>;
onBeforeUnmount(() => clearTimeout(copyTimer));

async function copyVersion() {
  const text = [`strIDEterm ${props.appVersion}`, buildDetails.value].filter(Boolean).join(" · ");
  if (
    await useNotificationStore().runWithToast("Could not copy version details", () =>
      navigator.clipboard.writeText(text),
    )
  ) {
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied.value = false), 2000);
  }
}

const updateMessage = computed(() => {
  const update = props.appUpdate;
  switch (update.phase) {
    case "checking":
      return "Checking for updates…";
    case "downloading":
      return `Downloading v${update.version} (${update.percent}%)`;
    case "ready":
      return `Version ${update.version} is ready to install.`;
    case "restarting":
      return `Preparing to install v${update.version}…`;
    case "current":
      return "You are on the latest version.";
    case "failed":
      return update.message;
    case "idle":
      return props.hasNewerVersion ? "A new version is available." : "";
    default:
      return "";
  }
});

const updateActionLabel = computed(() => {
  switch (props.appUpdate.phase) {
    case "idle":
      return props.hasNewerVersion ? "Download update" : "Check for and download updates";
    case "current":
      return "Check for and download updates";
    case "failed":
      return props.appUpdate.retryable ? "Try again" : "";
    default:
      return "";
  }
});

async function openRelease(): Promise<void> {
  try {
    await props.api?.openAppUpdateRelease?.();
  } catch (error) {
    useNotificationStore().showError("Could not open the release page", error);
  }
}
</script>

<style scoped>
.about-content {
  font-size: var(--font-size-body);
  line-height: 1.5;
}
.about-product,
.about-build,
.about-version,
.about-actions,
.about-footer {
  display: flex;
  align-items: center;
}
.about-product {
  gap: clamp(14px, 3vw, 24px);
  padding-top: 6px;
}
.about-logo {
  width: clamp(64px, 10vw, 100px);
  flex-shrink: 0;
}
.about-product h2 {
  font-size: 24px;
  line-height: 1.25;
}
.about-product p {
  margin-top: 4px;
  max-width: 62ch;
  color: var(--muted);
}
.about-build {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.about-version {
  gap: 6px;
}
.about-version h2 {
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.about-platform,
.about-footer {
  color: var(--muted);
  font-size: var(--font-size-caption);
}
.about-copy {
  display: grid;
  place-items: center;
  background: transparent;
  border: none;
  color: var(--muted);
  cursor: pointer;
  border-radius: 4px;
  padding: 5px;
}
.about-content svg {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.about-actions,
.about-footer {
  flex-wrap: wrap;
  gap: 8px 16px;
}
.about-resources {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr));
  gap: 8px;
}
.about-resources a {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 12px;
  font-weight: 500;
  color: var(--text);
  text-decoration: none;
}
.about-resources .about-external {
  margin-left: auto;
  color: var(--muted);
  width: 14px;
}
.about-resources a:hover,
.about-copy:hover {
  background: rgba(var(--tint), 0.05);
  color: var(--accent);
}
.about-footer span {
  margin-right: auto;
}
.about-footer a {
  color: inherit;
}
.link-accent {
  color: var(--accent);
}
.about-footer a,
.link-accent {
  text-underline-offset: 3px;
}
.update-banner {
  display: grid;
  gap: 4px;
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 6px;
  background: rgba(var(--tint), 0.05);
  overflow-wrap: anywhere;
}
.update-banner--current {
  color: var(--success-fg);
  background: color-mix(in srgb, var(--success) 10%, transparent);
}
.update-banner--behind {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.update-banner progress {
  width: min(20rem, 100%);
  accent-color: var(--accent);
}
</style>
