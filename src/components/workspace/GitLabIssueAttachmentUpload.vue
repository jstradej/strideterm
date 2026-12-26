<template>
  <details v-if="available" class="disclosure gitlab-issue-attachments git-card" aria-label="Issue attachments">
    <summary>Attachments</summary>
    <p class="git-card__hint">
      Uploads go to this project. Successful files add a Markdown link to the comment draft below; post the note to
      attach them to the issue. GitLab project visibility and media settings apply, including for confidential issues.
    </p>
    <input
      ref="filePicker"
      class="gitlab-issue-attachments__input"
      type="file"
      multiple
      aria-label="Choose GitLab issue attachments"
      @change="onChoose"
    />
    <button
      type="button"
      class="button button--ghost button--small"
      :disabled="disabled || uploading"
      @click="filePicker?.click()"
    >
      Choose files
    </button>
    <ul v-if="files.length" class="gitlab-issue-attachments__files" aria-label="Selected attachment files">
      <li v-for="(item, index) in files" :key="item.key" class="gitlab-issue-attachments__file">
        <span>{{ item.file.name }} · {{ formatSize(item.file.size) }}</span>
        <span v-if="item.state === 'ready'">Ready</span>
        <span v-else-if="item.state === 'uploading'" role="status">Uploading…</span>
        <span v-else-if="item.state === 'uploaded'" role="status">Uploaded · Markdown added</span>
        <span v-else-if="item.state === 'uncertain'" role="alert">
          Not confirmed. Check the project upload before trying this file again.
        </span>
        <span v-else-if="item.state === 'invalid'" role="alert">{{ item.message }}</span>
        <span v-else role="alert">{{ item.message }}</span>
        <button
          v-if="item.state === 'failed'"
          type="button"
          class="button button--ghost button--xs"
          :disabled="uploading || disabled"
          :aria-label="`Retry ${item.file.name}`"
          @click="uploadOne(index)"
        >
          Retry
        </button>
        <button
          v-else-if="item.state === 'ready' || item.state === 'invalid'"
          type="button"
          class="button button--ghost button--xs"
          :disabled="uploading || disabled"
          :aria-label="`Remove ${item.file.name}`"
          @click="remove(index)"
        >
          Remove
        </button>
      </li>
    </ul>
    <button
      v-if="files.some((item) => item.state === 'ready')"
      type="button"
      class="button button--small"
      :disabled="uploading || disabled"
      @click="uploadReady"
    >
      {{ uploading ? "Uploading…" : `Upload ${files.filter((item) => item.state === "ready").length} files` }}
    </button>
  </details>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  gitLabIssueAttachmentMaxBytes,
  type GitLabIssueAttachmentUploadResult,
} from "../../../electron/shared/gitlab-issues.js";
import { bytesToBase64 } from "../../composables/useAttachmentUpload.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { rlog } from "../../lib/renderer-log.js";
import { useAppStore } from "../../stores/app.js";
import { isPeerWindow } from "../../window-backend.js";

interface UploadApi {
  isRemote?: boolean;
  uploadGitLabIssueAttachment?: (payload: {
    connectionId: string;
    projectId: number;
    iid: number;
    expectedUpdatedAt: string;
    fileName: string;
    mediaType?: string;
    dataBase64: string;
  }) => Promise<GitLabIssueAttachmentUploadResult>;
}
interface FileEntry {
  key: string;
  file: File;
  state: "ready" | "uploading" | "uploaded" | "failed" | "uncertain" | "invalid";
  message: string;
}

const props = defineProps<{
  connectionId: string;
  scopeKey: string;
  hostUrl: string;
  projectId: number;
  projectPath: string;
  iid: number;
  expectedUpdatedAt: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{ uploading: [value: boolean] }>();
const model = defineModel<string>({ default: "" });
const store = useAppStore();
const api = () => store.getApi() as unknown as UploadApi;
const available = computed(() => !isPeerWindow() && !api().isRemote && Boolean(api().uploadGitLabIssueAttachment));
const filePicker = ref<HTMLInputElement>();
const files = ref<FileEntry[]>([]);
const uploading = ref(false);
let generation = 0;
const target = computed(() =>
  JSON.stringify([
    props.scopeKey,
    props.connectionId,
    props.projectId,
    props.projectPath,
    props.iid,
    props.expectedUpdatedAt,
  ]),
);

watch(target, () => {
  generation++;
  files.value = [];
  uploading.value = false;
  emit("uploading", false);
});
onBeforeUnmount(() => {
  generation++;
  emit("uploading", false);
});

function identity(file: File): string {
  return `${file.name}\u0000${file.size}\u0000${file.lastModified}`;
}
function onChoose(event: Event): void {
  const input = event.target as HTMLInputElement;
  for (const file of Array.from(input.files || [])) {
    const key = identity(file);
    if (files.value.some((entry) => entry.key === key)) continue;
    files.value.push({
      key,
      file,
      state: file.size > 0 && file.size <= gitLabIssueAttachmentMaxBytes ? "ready" : "invalid",
      message:
        file.size > gitLabIssueAttachmentMaxBytes ? "Choose a file no larger than 10 MiB." : "Choose a non-empty file.",
    });
  }
  input.value = "";
}
function remove(index: number): void {
  if (files.value[index]?.state === "ready" || files.value[index]?.state === "invalid") files.value.splice(index, 1);
}
function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
}
function isUncertainError(value: unknown): boolean {
  const message = value instanceof Error ? value.message : String(value || "");
  return /may have accepted|not confirmed/i.test(message);
}
async function uploadOne(index: number): Promise<void> {
  const item = files.value[index];
  const upload = api().uploadGitLabIssueAttachment;
  if (!item || !upload || item.state === "uploaded" || item.state === "uncertain" || uploading.value || props.disabled)
    return;
  const requestGeneration = generation;
  const targetSnapshot = target.value;
  item.state = "uploading";
  item.message = "";
  uploading.value = true;
  emit("uploading", true);
  try {
    const dataBase64 = bytesToBase64(new Uint8Array(await item.file.arrayBuffer()));
    if (requestGeneration !== generation || targetSnapshot !== target.value) return;
    const result = await upload({
      connectionId: props.connectionId,
      projectId: props.projectId,
      iid: props.iid,
      expectedUpdatedAt: props.expectedUpdatedAt,
      fileName: item.file.name,
      mediaType: item.file.type || "application/octet-stream",
      dataBase64,
    });
    if (requestGeneration !== generation || targetSnapshot !== target.value) return;
    if (!isCanonicalUploadResult(result))
      throw new Error("GitLab may have accepted the attachment upload without confirming a canonical Markdown link.");
    item.state = "uploaded";
    model.value = `${model.value}${model.value ? (model.value.endsWith("\n") ? "" : "\n\n") : ""}${result.markdown}`;
  } catch (value) {
    if (requestGeneration !== generation || targetSnapshot !== target.value) return;
    item.state = isUncertainError(value) ? "uncertain" : "failed";
    item.message = isUncertainError(value)
      ? "Not confirmed. Check the project upload before trying this file again."
      : userFacingMessage(value, "The attachment could not be uploaded.");
    rlog("warn", "GitLab issue attachment upload failed", {
      connectionId: props.connectionId,
      projectId: props.projectId,
      iid: props.iid,
      fileName: item.file.name,
      message: item.message,
    });
  } finally {
    if (requestGeneration === generation) {
      uploading.value = false;
      emit("uploading", false);
    }
  }
}
function isCanonicalUploadResult(result: GitLabIssueAttachmentUploadResult): boolean {
  try {
    const configuredHost = new URL(props.hostUrl);
    const url = new URL(result.url);
    const prefix = configuredHost.pathname.replace(/\/+$/u, "");
    const projectRoutes = [
      `/-/project/${props.projectId}`,
      `/${props.projectPath.split("/").map(encodeURIComponent).join("/")}`,
    ];
    const matchesUpload = projectRoutes.some((route) => {
      const expectedPrefix = `${prefix}${route}/uploads/`;
      return (
        url.pathname.startsWith(expectedPrefix) &&
        /^[a-f0-9]{32}\/[^/]+$/iu.test(url.pathname.slice(expectedPrefix.length))
      );
    });
    return (
      url.origin === configuredHost.origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      matchesUpload &&
      result.markdown.endsWith(`](${url.href})`)
    );
  } catch {
    return false;
  }
}
async function uploadReady(): Promise<void> {
  const requestGeneration = generation;
  const targetSnapshot = target.value;
  const batch = [...files.value];
  for (const item of batch) {
    if (requestGeneration !== generation || targetSnapshot !== target.value) return;
    if (item.state !== "ready") continue;
    const index = files.value.indexOf(item);
    if (index >= 0) await uploadOne(index);
  }
}
</script>

<style scoped>
.gitlab-issue-attachments {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
}
.gitlab-issue-attachments summary {
  cursor: pointer;
  font-weight: 600;
}
.gitlab-issue-attachments__input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}
.gitlab-issue-attachments__files {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.gitlab-issue-attachments__file {
  display: flex;
  min-width: 0;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  overflow-wrap: anywhere;
}
.gitlab-issue-attachments__file > :first-child {
  flex: 1 1 150px;
}
</style>
