<template>
  <div
    v-if="entries.length"
    class="gh-strip"
    :data-testid="provider === 'gitea' ? 'gitea-attachment-strip' : 'gh-attachment-strip'"
    role="group"
    :aria-label="label"
  >
    <template v-for="entry in entries" :key="entry.uuid">
      <button
        v-if="entry.state === 'ready'"
        type="button"
        class="gh-strip__thumb"
        :title="`${entry.alt || 'Attachment'}: click to enlarge`"
        :aria-label="`Enlarge ${entry.alt || 'attachment'}`"
        @click="show(entry.uuid)"
      >
        <img :src="entry.src" :alt="entry.alt" loading="lazy" />
      </button>
      <span v-else-if="entry.state === 'loading'" class="gh-strip__thumb gh-strip__thumb--loading" aria-busy="true">
        <Spinner size="sm" label="Loading attachment" />
      </span>
      <a
        v-else
        class="gh-strip__link"
        :href="entry.url"
        target="_blank"
        rel="noopener noreferrer"
        :title="entry.message || `Open this attachment on ${providerLabel}.`"
        :data-reason="entry.reason"
      >
        <span class="gh-strip__link-main">{{
          provider === "gitea" && entry.alt ? entry.alt : `Open on ${providerLabel}`
        }}</span>
        <span v-if="entry.message" class="gh-strip__link-note">{{ entry.message }}</span>
      </a>
    </template>
  </div>

  <Teleport to="body">
    <div
      v-if="viewing"
      class="gh-lightbox"
      role="dialog"
      aria-modal="true"
      :aria-label="viewing.alt || 'Attachment'"
      :data-testid="provider === 'gitea' ? 'gitea-attachment-lightbox' : 'gh-attachment-lightbox'"
      tabindex="-1"
      @click.self="close"
      @keydown.esc.stop.prevent="close"
      @keydown.left.prevent="step(-1)"
      @keydown.right.prevent="step(1)"
    >
      <figure class="gh-lightbox__figure">
        <img :src="viewing.src" :alt="viewing.alt" />
        <figcaption v-if="viewing.alt">{{ viewing.alt }}</figcaption>
      </figure>
      <div class="gh-lightbox__bar">
        <button
          v-if="readyEntries.length > 1"
          type="button"
          class="button button--ghost button--small"
          title="Previous image"
          @click="step(-1)"
        >
          Previous
        </button>
        <button
          v-if="readyEntries.length > 1"
          type="button"
          class="button button--ghost button--small"
          title="Next image"
          @click="step(1)"
        >
          Next
        </button>
        <a
          class="button button--ghost button--small gh-lightbox__open"
          :href="viewing.url"
          target="_blank"
          rel="noopener noreferrer"
          :title="`Open this attachment on ${providerLabel}.`"
          >Open on {{ providerLabel }}</a
        >
        <button ref="closeButton" type="button" class="button button--small" title="Close (Esc)" @click="close">
          Close
        </button>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Spinner from "./Spinner.vue";
import {
  extractGitHubAttachmentReferences,
  githubAttachmentTypeOfName,
  type GitHubIssueAttachmentError,
} from "../../../electron/shared/github-issue-attachments.js";
import { GITEA_ATTACHMENT_MAX_BYTES, type GiteaAttachmentData } from "../../../electron/shared/gitea-requests.js";
import { giteaAttachmentUrl, parseGiteaHost } from "../../../electron/shared/gitea-host.js";
import type { GiteaAttachment } from "../../../electron/backend/gitea-api.js";
import { rlog } from "../../lib/renderer-log.js";
import { useAppStore } from "../../stores/app.js";

/**
 * The attachments an issue body or comment points at. Images are fetched by the runtime with the connection's token
 * and shown as thumbnails. Other files and unavailable previews link to the original attachment.
 * Loading starts when this component is mounted (the issue was opened), never from polling, and every blob URL is
 * revoked when it goes away.
 */
const props = defineProps<{
  connectionId: string;
  repository: string;
  issueNumber: number;
  provider?: "github" | "gitea";
  /** GitHub discovers attachment URLs in the issue or comment body. */
  text?: string;
  /** GitHub web host or Gitea instance base URL. */
  host: string;
  /** Gitea returns attachments on the issue and each comment. */
  assets?: readonly GiteaAttachment[];
  commentId?: number;
  label?: string;
}>();

interface Entry {
  uuid: string;
  url: string;
  alt: string;
  state: "loading" | "ready" | "link";
  src: string;
  reason: string;
  message: string;
  attachmentId?: number;
}

const store = useAppStore();
const entries = ref<Entry[]>([]);
const viewingId = ref("");
const closeButton = ref<HTMLButtonElement | null>(null);
const blobUrls = new Set<string>();
let generation = 0;

const providerLabel = computed(() => (props.provider === "gitea" ? "Gitea" : "GitHub"));
const readyEntries = computed(() => entries.value.filter((entry) => entry.state === "ready"));
const viewing = computed(() =>
  entries.value.find((entry) => entry.uuid === viewingId.value && entry.state === "ready"),
);

const reasons: Record<GitHubIssueAttachmentError, string> = {
  "not-referenced": "",
  "not-image": "",
  "too-large": "Too large to preview.",
  "not-found": "Couldn't load it here. This account may not be allowed to read it.",
  forbidden: "Couldn't load it here. This account's token may not be allowed to read it.",
  unavailable: "Couldn't load it here.",
};

function release(): void {
  for (const url of blobUrls) URL.revokeObjectURL(url);
  blobUrls.clear();
}

function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function load(): Promise<void> {
  const current = ++generation;
  release();
  viewingId.value = "";
  const api = store.getApi();
  if (props.provider === "gitea") {
    const host = parseGiteaHost(props.host);
    entries.value = (props.assets || []).flatMap((asset) => {
      const url = host && giteaAttachmentUrl(host, asset.uuid);
      if (!url) return [];
      const image = ["png", "jpeg", "gif", "webp"].includes(githubAttachmentTypeOfName(asset.name) || "");
      const tooLarge = asset.size > GITEA_ATTACHMENT_MAX_BYTES;
      return [
        {
          uuid: asset.uuid,
          url,
          alt: asset.name,
          attachmentId: asset.id,
          state: image && !tooLarge && api?.giteaRequest ? "loading" : "link",
          src: "",
          reason: image && tooLarge ? "too-large" : "",
          message: image && tooLarge ? reasons["too-large"] : "",
        },
      ];
    });
  } else {
    entries.value = extractGitHubAttachmentReferences(props.text ?? "", props.host).map((reference) => ({
      uuid: reference.uuid,
      url: reference.url,
      alt: reference.alt,
      state: reference.image && api?.getGitHubIssueAttachment ? "loading" : "link",
      src: "",
      reason: "",
      message: "",
    }));
  }
  const queue = entries.value.filter((entry) => entry.state === "loading");
  const worker = async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      try {
        const result = entry.attachmentId
          ? await store.giteaRequest<GiteaAttachmentData>({
              operation: "get-issue-attachment",
              connectionId: props.connectionId,
              repository: props.repository,
              number: props.issueNumber,
              attachmentId: entry.attachmentId,
              commentId: props.commentId,
            })
          : await api!.getGitHubIssueAttachment!({
              connectionId: props.connectionId,
              repository: props.repository,
              issueNumber: props.issueNumber,
              assetUrl: entry.url,
            });
        if (current !== generation) return;
        if ("state" in result && result.state === "error") {
          entry.state = "link";
          entry.reason = result.code;
          entry.message = reasons[result.code];
        } else if (result.contentType.startsWith("image/")) {
          const src = URL.createObjectURL(new Blob([fromBase64(result.data)], { type: result.contentType }));
          blobUrls.add(src);
          entry.src = src;
          entry.state = "ready";
        } else {
          entry.state = "link";
          entry.reason = "not-image";
        }
      } catch (cause) {
        if (current !== generation) return;
        entry.state = "link";
        entry.reason = "unavailable";
        entry.message = reasons.unavailable;
        rlog("warn", "Could not load an issue attachment", {
          provider: props.provider || "github",
          message: cause instanceof Error ? cause.message : "unknown error",
        });
      }
    }
  };
  await Promise.all([worker(), worker()]);
}

function show(uuid: string): void {
  viewingId.value = uuid;
  void nextTick(() => closeButton.value?.focus());
}

function close(): void {
  viewingId.value = "";
}

function step(direction: 1 | -1): void {
  const ready = readyEntries.value;
  if (!ready.length) return;
  const index = ready.findIndex((entry) => entry.uuid === viewingId.value);
  viewingId.value = ready[(index + direction + ready.length) % ready.length]!.uuid;
}

watch(
  () => [
    props.provider,
    props.text,
    props.assets,
    props.commentId,
    props.connectionId,
    props.repository,
    props.issueNumber,
    props.host,
  ],
  () => void load(),
  { immediate: true },
);

onBeforeUnmount(() => {
  generation += 1;
  release();
});
</script>

<style scoped>
.gh-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 8px;
  margin: 8px 0;
}

.gh-strip__thumb {
  display: grid;
  place-items: center;
  width: 112px;
  height: 84px;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.04);
  color: var(--muted);
  cursor: zoom-in;
}

.gh-strip__thumb--loading {
  cursor: progress;
}

button.gh-strip__thumb:hover,
button.gh-strip__thumb:focus-visible {
  border-color: var(--accent);
}

.gh-strip__thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.gh-strip__link {
  display: grid;
  align-content: center;
  gap: 2px;
  max-width: 220px;
  min-height: 34px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.03);
  color: var(--accent);
  font-size: 12px;
  text-decoration: none;
}

.gh-strip__link:hover .gh-strip__link-main {
  text-decoration: underline;
}

.gh-strip__link-note {
  color: var(--muted);
  font-size: 11px;
  line-height: 1.35;
}

.gh-lightbox {
  position: fixed;
  inset: 0;
  z-index: 10050;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  justify-items: center;
  gap: 10px;
  padding: 20px;
  background: rgba(0, 0, 0, 0.82);
}

.gh-lightbox__figure {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
  gap: 6px;
  max-width: 100%;
  min-height: 0;
  margin: 0;
}

.gh-lightbox__figure img {
  max-width: 100%;
  max-height: 100%;
  min-height: 0;
  margin: 0 auto;
  object-fit: contain;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.04);
}

.gh-lightbox__figure figcaption {
  color: #d8d8de;
  font-size: 12px;
  text-align: center;
  overflow-wrap: anywhere;
}

.gh-lightbox__bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}

.gh-lightbox__open {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}

@media (max-width: 768px), (max-height: 500px) {
  .gh-strip__thumb {
    width: 96px;
    height: 72px;
  }

  .gh-lightbox {
    padding: 10px;
  }

  .gh-lightbox__bar .button {
    min-height: 34px;
  }
}
</style>
