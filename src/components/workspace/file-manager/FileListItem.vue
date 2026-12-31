<template>
  <div
    :class="[
      'fli',
      selected && 'fli--selected',
      viewMode === 'grid' ? 'fli--grid' : 'fli--list',
      gitStatus && `fli--git-${gitStatus}`,
      isDropTarget && 'fli--drop',
    ]"
    :title="gitStatus ? statusTitle(gitStatus) : entry.name"
    :data-upload-folder="entry.kind === 'directory' ? entry.relativePath : undefined"
    draggable="true"
    @click="$emit('click', $event)"
    @dblclick="$emit('dblclick', $event)"
    @contextmenu="$emit('contextmenu', $event)"
    @dragstart="onDragStart"
    @dragover.prevent="onDragOver"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <template v-if="viewMode === 'list'">
      <span class="fli__col fli__col--name">
        <span class="fli__icon">{{ icon }}</span>
        <span class="fli__fname">{{ entry.name }}</span>
        <span
          v-if="gitStatus"
          class="fli__status-dot"
          :style="{ background: statusColor(gitStatus) }"
          :aria-label="statusLabel(gitStatus)"
        ></span>
        <FileActionsButton
          v-if="appStore.isMobileSession?.()"
          :name="entry.name"
          @open="$emit('contextmenu', $event)"
        />
      </span>
      <span class="fli__col fli__col--size">{{ entry.kind === "directory" ? "" : formatSize(entry.size) }}</span>
      <span class="fli__col fli__col--modified">{{ formatDate(entry.modifiedAt) }}</span>
      <span class="fli__col fli__col--type">
        <span v-if="gitStatus" class="fli__status-badge" :style="{ color: statusColor(gitStatus) }">
          {{ statusBadge(gitStatus) }}
        </span>
        {{ entry.kind === "directory" ? "folder" : entry.extension || "file" }}
      </span>
    </template>
    <template v-else>
      <span class="fli__grid-icon">
        {{ icon }}
        <span v-if="gitStatus" class="fli__grid-status" :style="{ background: statusColor(gitStatus), color: '#fff' }">
          {{ statusBadge(gitStatus) }}
        </span>
      </span>
      <span class="fli__grid-name">{{ entry.name }}</span>
      <FileActionsButton
        v-if="appStore.isMobileSession?.()"
        class="fli__grid-actions"
        :name="entry.name"
        @open="$emit('contextmenu', $event)"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import FileActionsButton from "./FileActionsButton.vue";
import { computed, inject, ref } from "vue";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import { useAppStore } from "../../../stores/app.js";
import { runtimeAbsolutePath, setDragPaths } from "../../../lib/terminal-path-drop.js";
import { statusBadge, statusColor, statusLabel, statusTitle } from "./git-status-helpers.js";
import { formatSize } from "./file-format.js";
import { iconFor } from "./file-icons.js";

const props = withDefaults(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  defineProps<{ entry: Record<string, any>; selected?: boolean; viewMode?: string }>(),
  { selected: false, viewMode: "list" },
);

defineEmits<{
  (e: "click", event: MouseEvent): void;
  (e: "dblclick", event: MouseEvent): void;
  (e: "contextmenu", event: MouseEvent): void;
}>();

const store = useFileManagerStore();
const appStore = useAppStore();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fmDragState = inject<any>("fm-drag-state", null);
const isDropTarget = ref<boolean>(false);

const icon = computed(() => iconFor(props.entry as { kind: string; name: string; extension?: string }));

const gitStatus = computed(() => {
  if (!store.gitIsRepo) return null;
  const rel = props.entry.relativePath;
  if (props.entry.kind === "directory") {
    return store.getDirectoryStatusFor(rel) || null;
  }
  return store.getStatusFor(rel)?.status || null;
});

function formatDate(iso: string) {
  if (!iso) return "";
  const d = new Date(iso);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const mins = String(d.getMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${mins}`;
}

function onDragStart(event: DragEvent) {
  if (fmDragState) fmDragState.value = props.entry;
  if (event.dataTransfer) {
    setDragPaths(event.dataTransfer, [
      runtimeAbsolutePath(store.rootPath, props.entry.relativePath, appStore.payload?.meta?.platform || ""),
    ]);
  }
}

function onDragOver(event: DragEvent) {
  if (!fmDragState?.value) return;
  if (props.entry.kind !== "directory") return;
  if (fmDragState.value.relativePath === props.entry.relativePath) return;
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  isDropTarget.value = true;
}

function onDragLeave() {
  isDropTarget.value = false;
}

async function onDrop() {
  isDropTarget.value = false;
  const dragged = fmDragState?.value;
  if (!dragged) return;
  if (props.entry.kind !== "directory") return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await store.moveEntryTo(dragged as any, props.entry.relativePath);
  if (fmDragState) fmDragState.value = null;
}
</script>

<style scoped>
/* List mode */
.fli--list {
  display: grid;
  grid-template-columns: var(--fm-file-columns, minmax(0, 1fr) 80px 120px 90px);
  gap: 4px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
  align-items: center;
  position: relative;
}

.fli--list:hover {
  background: var(--border);
}

.fli--selected {
  background: color-mix(in srgb, var(--accent) 10%, transparent) !important;
}

.fli--drop {
  outline: 1px dashed var(--accent);
  outline-offset: -1px;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}

.fli--list.fli--git-modified::before,
.fli--list.fli--git-staged::before,
.fli--list.fli--git-untracked::before,
.fli--list.fli--git-conflict::before {
  content: "";
  position: absolute;
  left: 0;
  top: 2px;
  bottom: 2px;
  width: 3px;
  border-radius: 2px;
}
.fli--list.fli--git-modified::before {
  background: var(--fm-status-modified, #d8a14b);
}
.fli--list.fli--git-staged::before {
  background: var(--fm-status-staged, #6cb478);
}
.fli--list.fli--git-untracked::before {
  background: var(--fm-status-untracked, #5e9bd6);
}
.fli--list.fli--git-conflict::before {
  background: var(--fm-status-conflict, #e26b6b);
}

.fli--git-ignored {
  opacity: 0.5;
}

.fli__col--name {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
}

.fli__icon {
  flex-shrink: 0;
  width: 16px;
  text-align: center;
  font-size: 11px;
}

.fli__fname {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@container file-list (max-width: 420px) {
  .fli--list {
    --fm-file-columns: minmax(96px, 1fr) 60px 92px;
  }

  .fli__col--type {
    display: none;
  }
}

.fli__status-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}

.fli__col--size,
.fli__col--modified,
.fli__col--type {
  text-align: right;
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}

.fli__status-badge {
  font-weight: 700;
  font-size: 10px;
  padding: 0 4px;
  border-radius: 2px;
  background: rgba(var(--tint), 0.06);
  margin-right: 4px;
}

/* Grid mode */
.fli--grid {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  width: 90px;
  height: 70px;
  border-radius: 6px;
  cursor: pointer;
  text-align: center;
  gap: 4px;
  position: relative;
}

.fli__grid-actions {
  position: absolute;
  top: 0;
  right: 0;
}

.fli--grid:hover {
  background: var(--border);
}

.fli--grid.fli--selected {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.fli__grid-icon {
  font-size: 22px;
  position: relative;
}

.fli__grid-status {
  position: absolute;
  top: -4px;
  right: -10px;
  font-size: 9px;
  font-weight: 700;
  padding: 0 4px;
  border-radius: 8px;
  line-height: 1.4;
}

.fli__grid-name {
  font-size: 10px;
  max-width: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
