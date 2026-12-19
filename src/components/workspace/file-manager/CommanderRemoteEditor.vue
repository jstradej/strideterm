<template>
  <dialog
    ref="dialog"
    class="remote-editor"
    :aria-label="create ? 'New Remote File' : 'Edit Remote File'"
    @cancel.prevent="requestClose"
  >
    <form class="remote-editor__form" :inert="discard" @submit.prevent="save" @keydown="onKeydown">
      <header>
        <h2>{{ create ? "New Remote File" : "Edit Remote File" }}</h2>
        <div class="remote-editor__location">{{ host.label }} · {{ path }}</div>
      </header>
      <label v-if="create">
        File name
        <input ref="fileNameInput" v-model="fileName" required maxlength="255" :disabled="saving" />
      </label>
      <textarea
        v-if="ready"
        ref="editor"
        v-model="text"
        aria-label="File contents"
        spellcheck="false"
        :disabled="saving"
      ></textarea>
      <p v-else-if="loading" role="status">Opening remote file…</p>
      <div v-if="error" role="alert" class="remote-editor__error">{{ error }}</div>
      <footer>
        <button type="button" class="button button--ghost" :disabled="saving" @click="requestClose">Close</button>
        <button type="submit" class="button button--primary" :disabled="!canSave">
          {{ saving ? "Saving…" : "Save" }}
        </button>
      </footer>
    </form>
    <div
      v-if="discard"
      role="alertdialog"
      aria-label="Discard changes?"
      class="remote-editor__discard"
      @keydown.esc.stop.prevent="keepEditing"
    >
      <p>Discard unsaved changes?</p>
      <button ref="keep" class="button" @click="keepEditing">Keep editing</button>
      <button class="button button--ghost" @click="emit('close')">Discard</button>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { SSH_FILE_TEXT_MAX_BYTES } from "../../../../electron/shared/ssh-file-events.js";
import { userFacingMessage } from "../../../lib/error-message.js";
import { useAppStore } from "../../../stores/app.js";
import { target, type RemoteSource } from "./commander-sftp.js";

const props = defineProps<{ host: RemoteSource; path: string; create?: boolean }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const app = useAppStore();
const dialog = ref<HTMLDialogElement>();
const editor = ref<HTMLTextAreaElement>();
const fileNameInput = ref<HTMLInputElement>();
const keep = ref<HTMLButtonElement>();
const fileName = ref("");
const text = ref("");
const original = ref("");
const revision = ref<string | null>(null);
const loading = ref(false);
const saving = ref(false);
const ready = ref(false);
const discard = ref(false);
const error = ref("");
let crlf = false;
let mounted = true;
const dirty = computed(() => text.value !== original.value || (props.create && fileName.value !== ""));
const canSave = computed(() => !saving.value && ready.value && dirty.value && (!props.create || fileName.value !== ""));

onMounted(async () => {
  dialog.value?.showModal();
  if (props.create) {
    ready.value = true;
    fileNameInput.value?.focus();
    return;
  }
  loading.value = true;
  try {
    const preview = app.getApi().sshFilePreview;
    if (!preview) throw new Error("Remote file editing requires the desktop app.");
    const result = await preview({ ...target(props.host), path: props.path });
    if (!mounted) return;
    if (result.kind !== "text") throw new Error("Choose a UTF-8 text file up to 1 MiB to edit.");
    revision.value = result.revision;
    crlf = result.text.includes("\r\n") && !/(^|[^\r])\n|\r(?!\n)/.test(result.text);
    original.value = result.text.replace(/\r\n?/g, "\n");
    text.value = original.value;
    ready.value = true;
    await nextTick();
    editor.value?.focus();
  } catch (reason) {
    if (mounted) error.value = userFacingMessage(reason, "Could not open the remote file.");
  } finally {
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  mounted = false;
});

function requestClose() {
  if (saving.value) return;
  if (discard.value) return keepEditing();
  if (!dirty.value) return emit("close");
  discard.value = true;
  void nextTick(() => keep.value?.focus());
}

function keepEditing() {
  discard.value = false;
  void nextTick(() => (editor.value ?? fileNameInput.value)?.focus());
}

async function save() {
  if (!canSave.value) return;
  const name = fileName.value;
  if (props.create && (!name.trim() || name === "." || name === ".." || /[/\\\u0000]/.test(name))) {
    error.value = "Enter a file name without slashes.";
    fileNameInput.value?.focus();
    return;
  }
  const contents = crlf ? text.value.replaceAll("\n", "\r\n") : text.value;
  if (new TextEncoder().encode(contents).length > SSH_FILE_TEXT_MAX_BYTES) {
    error.value = "Text files are limited to 1 MiB.";
    return;
  }
  saving.value = true;
  error.value = "";
  try {
    const saveText = app.getApi().sshFileSaveText;
    if (!saveText) throw new Error("Remote file editing requires the desktop app.");
    const path = props.create ? props.path.replace(/\/$/, "") + "/" + name : props.path;
    await saveText({ ...target(props.host), path, text: contents, revision: revision.value });
    if (!mounted) return;
    emit("saved");
    emit("close");
  } catch (reason) {
    if (mounted) error.value = userFacingMessage(reason, "Could not save the remote file.");
  } finally {
    saving.value = false;
  }
}

function onKeydown(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) void save();
}
</script>

<style scoped>
.remote-editor {
  width: min(760px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  padding: 18px;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
}
.remote-editor::backdrop {
  background: rgb(0 0 0 / 55%);
}
.remote-editor__form,
.remote-editor label {
  display: grid;
  gap: 10px;
}
.remote-editor h2 {
  margin: 0;
}
.remote-editor__location {
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.remote-editor input,
.remote-editor textarea {
  width: 100%;
  padding: 9px;
  color: inherit;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
}
.remote-editor textarea {
  height: min(52dvh, 500px);
  font-family: var(--font-mono, monospace);
  resize: vertical;
}
.remote-editor footer,
.remote-editor__discard {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.remote-editor__discard {
  align-items: center;
  flex-wrap: wrap;
  margin-top: 10px;
}
.remote-editor__error {
  color: var(--danger, #c44);
}
</style>
