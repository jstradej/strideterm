<template>
  <dialog
    ref="dialog"
    class="image-dialog"
    aria-label="Annotate image"
    aria-modal="true"
    @cancel.prevent="requestClose"
    @mousedown.stop
    @keydown.stop
    @keydown.f4.self.prevent="requestClose"
  >
    <div
      v-if="discard"
      class="image-dialog__confirm"
      role="alertdialog"
      aria-label="Discard annotations?"
      @keydown.stop.esc.prevent="keepEditing"
    >
      <p>Discard unsaved annotations?</p>
      <button ref="keep" title="Return to the image without losing changes (Esc)" class="button" @click="keepEditing">
        Keep editing
      </button>
      <button class="button button--ghost" title="Close the editor and lose unsaved annotations" @click="emit('close')">
        Discard
      </button>
    </div>
    <div class="image-dialog__content" :inert="discard">
      <FileCommanderImageEditor
        v-if="src"
        ref="editor"
        :src="src"
        :name="entry.name"
        :busy="busy"
        @save="save"
        @copy="copy"
        @dirty="dirty = $event"
        @error="report"
        @close="requestClose"
      />
      <div v-else class="image-dialog__loading">
        <p>{{ failed ? "Cannot open this image." : "Opening " + entry.name + "…" }}</p>
        <button class="button" title="Close the image editor (Esc)" @click="requestClose">Close</button>
      </div>
    </div>
    <div v-if="status" role="status" class="image-dialog__status" :class="{ 'image-dialog__status--error': failed }">
      {{ status }}
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { useAppStore } from "../../../stores/app.js";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { readHostFile } from "../../../lib/attachment-download.js";
import type { CommanderEntry } from "./commander-helpers.js";
import FileCommanderImageEditor from "./FileCommanderImageEditor.vue";

const props = defineProps<{ entry: CommanderEntry; rootPath: string }>();
const emit = defineEmits<{ (event: "close"): void }>();
const store = useFileManagerStore();
const app = useAppStore();
const dialog = ref<HTMLDialogElement>();
const editor = ref<InstanceType<typeof FileCommanderImageEditor>>();
const keep = ref<HTMLButtonElement>();
const dirty = ref(false);
const discard = ref(false);
const src = ref("");
const busy = ref(false);
const status = ref("");
const failed = ref(false);
const controller = new AbortController();

function message(text: string) {
  failed.value = false;
  status.value = text;
}

function report(error: unknown) {
  failed.value = true;
  status.value = error instanceof Error ? error.message : String(error);
  void store.notifyOpError("Image editor", status.value, props.rootPath);
}

onMounted(async () => {
  dialog.value?.showModal();
  try {
    const limit = 64 * 1024 * 1024;
    function checkSize(bytes: number) {
      if (bytes > limit) throw new Error("Choose an image up to 64 MiB for editing.");
    }
    checkSize(props.entry.size ?? 0);
    const original = await readHostFile(app.getApi(), {
      rootPath: props.rootPath,
      relativePath: props.entry.relativePath,
      signal: controller.signal,
      onProgress: checkSize,
    });
    if (controller.signal.aborted) return;
    const type = props.entry.name.split(".").pop()?.toLowerCase();
    src.value = URL.createObjectURL(
      original.slice(
        0,
        original.size,
        type === "svg" ? "image/svg+xml" : type === "jpg" ? "image/jpeg" : "image/" + type,
      ),
    );
  } catch (error) {
    if (!controller.signal.aborted) report(error);
  }
});

onBeforeUnmount(() => {
  controller.abort();
  if (src.value) URL.revokeObjectURL(src.value);
});

function requestClose() {
  if (busy.value) return;
  if (discard.value) return keepEditing();
  if (!dirty.value) return emit("close");
  discard.value = true;
  nextTick(() => keep.value?.focus());
}

function keepEditing() {
  discard.value = false;
  nextTick(() => dialog.value?.querySelector<HTMLElement>("canvas")?.focus());
}

async function save(file: File) {
  if (busy.value) return;
  busy.value = true;
  message("Saving…");
  try {
    if (props.rootPath !== store.rootPath) throw new Error("The active workspace changed.");
    const path = props.entry.relativePath;
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (!(await store.uploadFiles([file], folder, props.rootPath))) {
      failed.value = true;
      status.value =
        "Could not save this copy. Check the name and destination or try again after other uploads finish.";
      return;
    }
    editor.value?.markSaved();
    message("Saved " + file.name);
  } catch (error) {
    report(error);
  } finally {
    busy.value = false;
  }
}

async function copy(blob: Blob) {
  if (busy.value) return;
  busy.value = true;
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
      throw new Error("Image clipboard unavailable. Save a PNG instead.");
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    message("Image copied to clipboard");
  } catch (error) {
    report(error);
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.image-dialog {
  width: 94vw;
  height: 90vh;
  max-width: 100%;
  max-height: 100%;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
}
.image-dialog[open] {
  display: flex;
  flex-direction: column;
}
.image-dialog::backdrop {
  background: rgba(0, 0, 0, 0.62);
}
.image-dialog__content {
  flex: 1;
  min-height: 0;
}
.image-dialog__loading,
.image-dialog__confirm {
  text-align: center;
  padding: 24px;
}
.image-dialog__confirm {
  position: absolute;
  inset: 0;
  z-index: 5;
  background: var(--bg);
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: center;
}
.image-dialog__status {
  padding: 5px 12px;
  font-size: 12px;
  background: var(--panel);
  overflow-wrap: anywhere;
}
.image-dialog__status--error {
  color: var(--danger, #eb7567);
}
</style>
