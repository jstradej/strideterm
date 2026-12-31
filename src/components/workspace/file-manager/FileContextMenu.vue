<template>
  <Teleport to="body">
    <div
      v-if="fileContextMenu && commanderRef?.remoteActive"
      ref="fileMenuRef"
      class="context-menu"
      :style="{ position: 'fixed', left: fileContextMenu.x + 'px', top: fileContextMenu.y + 'px', zIndex: 9999 }"
      @click.stop
    >
      <button
        v-for="action in remoteActions"
        :key="action.label"
        type="button"
        class="context-menu__item"
        :title="action.label + ' on the SFTP server'"
        :disabled="action.disabled"
        @click="
          emit('dismiss');
          action.run();
        "
      >
        <span class="context-menu__icon" aria-hidden="true"><component :is="action.icon" :size="15" /></span>
        <span>{{ action.label }}</span>
      </button>
    </div>
    <div
      v-else-if="fileContextMenu"
      ref="fileMenuRef"
      class="context-menu"
      :style="{ position: 'fixed', left: fileContextMenu.x + 'px', top: fileContextMenu.y + 'px', zIndex: 9999 }"
      @click.stop
    >
      <button
        v-if="fileContextMenu.entry.kind === 'file'"
        type="button"
        class="context-menu__item"
        title="Open the file in the editor"
        @click="emit('open')"
      >
        <span class="context-menu__icon" aria-hidden="true"><ExternalLink :size="15" /></span><span>Open</span>
      </button>
      <button
        v-if="fileContextMenu.entry.kind === 'file' && isTextLikeEntry(fileContextMenu.entry)"
        type="button"
        class="context-menu__item"
        title="Open the file in the editor, ready for typing"
        @click="emit('edit')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Pencil :size="15" /></span><span>Edit</span>
      </button>
      <button
        v-if="fileContextMenu.entry.kind === 'file'"
        type="button"
        class="context-menu__item"
        title="Compare the saved file against HEAD, a branch or a commit"
        @click="emit('diff')"
      >
        <span class="context-menu__icon" aria-hidden="true"><FileDiffIcon :size="15" /></span
        ><span>Diff vs HEAD / branch / commit…</span>
      </button>
      <button
        v-if="fileContextMenu.entry.kind === 'directory'"
        type="button"
        class="context-menu__item"
        :title="
          store.layoutMode === 'commander'
            ? 'Open a terminal in this folder, in the other panel'
            : 'Open a new terminal tab in this folder'
        "
        @click="emit('open-terminal')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Terminal :size="15" /></span><span>Open in Terminal</span>
      </button>
      <button
        v-if="
          fileContextMenu.entry.kind === 'directory' && store.layoutMode === 'commander' && !commanderRef?.remoteActive
        "
        type="button"
        class="context-menu__item"
        title="Start the last used agent in this folder"
        @click="emit('open-agent')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Bot :size="15" /></span><span>Open Agent Here</span>
      </button>
      <details
        v-if="
          fileContextMenu.entry.kind === 'directory' &&
          store.layoutMode !== 'commander' &&
          folderAgentTemplates.length &&
          !appStore.isRemoteTransport
        "
        @toggle="emit('reposition-agent-menu')"
      >
        <summary class="context-menu__item">
          <span class="context-menu__icon" aria-hidden="true"><Bot :size="15" /></span>Open Agent Here…
        </summary>
        <button
          v-for="agent in folderAgentTemplates"
          :key="agent.command"
          type="button"
          class="context-menu__item"
          :title="`Open ${agent.title} in this folder`"
          @click="emit('open-agent-template', agent)"
        >
          <span class="context-menu__icon" aria-hidden="true"><Bot :size="15" /></span>
          <span>{{ agent.title || agent.command }}</span>
        </button>
      </details>
      <button
        v-if="!appStore.isRemoteTransport"
        type="button"
        class="context-menu__item"
        :title="revealLabel"
        @click="emit('reveal')"
      >
        <span class="context-menu__icon" aria-hidden="true"><FolderOpen :size="15" /></span
        ><span>{{ revealLabel }}</span>
      </button>
      <button
        v-if="canUpload"
        type="button"
        class="context-menu__item"
        :disabled="!!store.uploadStatus"
        title="Choose files from this device to add to the selected folder. Existing names are skipped."
        @click="emit('upload')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Upload :size="15" /></span><span>Upload files here…</span>
      </button>
      <button
        v-if="canCopyToThisComputer && fileContextMenu.entry.kind === 'file'"
        type="button"
        class="context-menu__item"
        data-role="copy-to-this-computer"
        title="Download the file to this device"
        @click="emit('copy-to-this-computer')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Download :size="15" /></span
        ><span>{{ appStore.isMobileSession?.() ? "Save to phone…" : "Copy to this computer" }}</span>
      </button>
      <button
        v-if="appStore.isMobileSession?.() && store.gitIsRepo && !fileContextMenu.background"
        type="button"
        class="context-menu__item"
        @click="emit('git-ignore')"
      >
        <span class="context-menu__icon" aria-hidden="true"><EyeOff :size="15" /></span><span>Add to .gitignore</span>
      </button>
      <div class="context-menu__divider"></div>
      <button
        type="button"
        class="context-menu__item"
        title="Copy the full path to the clipboard"
        @click="emit('copy-path')"
      >
        <span class="context-menu__icon" aria-hidden="true"><ClipboardCopy :size="15" /></span
        ><span>Copy Absolute Path</span>
      </button>
      <button
        v-if="!fileContextMenu.background || fileContextMenu.entry.relativePath"
        type="button"
        class="context-menu__item"
        title="Copy the path relative to the workspace folder"
        @click="emit('copy-relative-path')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Link :size="15" /></span><span>Copy Relative Path</span>
      </button>
      <button
        v-if="!fileContextMenu.background"
        type="button"
        class="context-menu__item"
        title="Copy the file or folder name"
        @click="emit('copy-name', fileContextMenu.entry.name)"
      >
        <span class="context-menu__icon" aria-hidden="true"><Copy :size="15" /></span><span>Copy Name</span>
      </button>
      <div class="context-menu__divider"></div>
      <button
        v-if="!fileContextMenu.background"
        type="button"
        class="context-menu__item"
        title="Paste a copy elsewhere and keep the original."
        @click="emit('copy')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Copy :size="15" /></span><span>Copy</span>
      </button>
      <button
        v-if="!fileContextMenu.background"
        type="button"
        class="context-menu__item"
        title="Move this item when you choose Paste here."
        @click="emit('cut')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Scissors :size="15" /></span><span>Cut</span>
      </button>
      <button
        v-if="commanderRef?.copied"
        type="button"
        class="context-menu__item"
        title="Copy the Commander selection into this folder"
        @click="emit('paste')"
      >
        <span class="context-menu__icon" aria-hidden="true"><ClipboardPaste :size="15" /></span><span>Paste here</span>
      </button>
      <button
        v-else-if="store.clipboard"
        type="button"
        class="context-menu__item"
        :title="`${store.clipboard.op === 'cut' ? 'Move' : 'Copy'} ${store.clipboard.entry.name} into this folder`"
        @click="emit('paste')"
      >
        <span class="context-menu__icon" aria-hidden="true"><ClipboardPaste :size="15" /></span><span>Paste here</span>
      </button>
      <button
        v-if="!fileContextMenu.background"
        type="button"
        class="context-menu__item"
        :title="isMobileViewport ? 'Rename this item' : 'Rename this item (F2)'"
        @click="emit('rename')"
      >
        <span class="context-menu__icon" aria-hidden="true"><TextCursorInput :size="15" /></span><span>Rename</span
        ><kbd v-if="!isMobileViewport" class="fm-menu__shortcut">F2</kbd>
      </button>
      <div
        v-if="!fileContextMenu.background || store.clipboard || commanderRef?.copied"
        class="context-menu__divider"
      ></div>
      <button
        type="button"
        class="context-menu__item"
        title="Create a new file in this folder"
        @click="emit('new-file')"
      >
        <span class="context-menu__icon" aria-hidden="true"><FilePlus :size="15" /></span><span>New File…</span>
      </button>
      <button
        type="button"
        class="context-menu__item"
        title="Create a new folder in this folder"
        @click="emit('new-folder')"
      >
        <span class="context-menu__icon" aria-hidden="true"><FolderPlus :size="15" /></span><span>New Folder…</span>
      </button>
      <button
        v-if="fileContextMenu.background"
        type="button"
        class="context-menu__item"
        title="Reload the folder listing"
        @click="emit('refresh')"
      >
        <span class="context-menu__icon" aria-hidden="true"><RefreshCw :size="15" /></span><span>Refresh</span>
      </button>
      <button
        v-if="fileContextMenu.background && commanderRef?.allowParent"
        type="button"
        class="context-menu__item"
        :disabled="!!store.uploadStatus || store.transfer?.running"
        title="Revoke outside folder access in all windows for this workspace and return to the workspace"
        @click="emit('forget-access')"
      >
        <span class="context-menu__icon" aria-hidden="true"><ShieldOff :size="15" /></span
        ><span>Forget folder access</span>
      </button>
      <div v-if="!fileContextMenu.background" class="context-menu__divider"></div>
      <button
        v-if="!fileContextMenu.background"
        type="button"
        class="context-menu__item context-menu__item--danger"
        :disabled="store.layoutMode === 'commander' && !commanderRef?.deleteTarget"
        :title="commanderRef?.deleteProblem || 'Delete it after a confirmation'"
        @click="emit('delete')"
      >
        <span class="context-menu__icon" aria-hidden="true"><Trash2 :size="15" /></span
        ><span>Delete{{ commanderRef?.deleteTarget ? " " + commanderRef.deleteTarget.name : "" }}</span
        ><kbd v-if="!isMobileViewport" class="fm-menu__shortcut">{{
          store.layoutMode === "commander" ? "F8" : "Del"
        }}</kbd>
      </button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { isMobileViewport } from "../../../composables/useIsNarrow.js";
import {
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  FileDiff as FileDiffIcon,
  EyeOff,
  FilePlus,
  Bot,
  FolderOpen,
  FolderPlus,
  Link,
  Pencil,
  RefreshCw,
  ShieldOff,
  Scissors,
  Terminal,
  TextCursorInput,
  Trash2,
  Upload,
} from "@lucide/vue";
import { type Component, ref } from "vue";
import { useAppStore } from "../../../stores/app.js";
import { useFileManagerStore } from "../../../stores/file-manager.js";
import type { TabTemplate } from "../../../app/tab-templates.js";
import { revealLabel } from "./file-shortcuts.js";
import type FileCommander from "./FileCommander.vue";

defineProps<{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fileContextMenu: { x: number; y: number; background?: boolean; entry: Record<string, any> } | null;
  commanderRef: InstanceType<typeof FileCommander> | null;
  remoteActions: { label: string; icon: Component; run: () => unknown; disabled?: boolean }[];
  folderAgentTemplates: TabTemplate[];
  canUpload: boolean;
  canCopyToThisComputer: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  isTextLikeEntry: (entry: Record<string, any>) => boolean;
}>();

const emit = defineEmits<{
  open: [];
  edit: [];
  diff: [];
  "open-terminal": [];
  "open-agent": [];
  reveal: [];
  upload: [];
  "copy-to-this-computer": [];
  "git-ignore": [];
  "copy-path": [];
  "copy-relative-path": [];
  copy: [];
  cut: [];
  paste: [];
  rename: [];
  "new-file": [];
  "new-folder": [];
  refresh: [];
  "forget-access": [];
  delete: [];
  "open-agent-template": [agent: TabTemplate];
  "copy-name": [name: string];
  "reposition-agent-menu": [];
  dismiss: [];
}>();

const appStore = useAppStore();
const store = useFileManagerStore();
const fileMenuRef = ref<HTMLElement | null>(null);

defineExpose({ fileMenuRef });
</script>

<style scoped>
.fm-menu__shortcut {
  margin-left: auto;
  padding-left: 18px;
  color: var(--muted);
  font: inherit;
  font-size: 11px;
}

.context-menu {
  max-height: calc(100dvh - 8px);
  overflow-y: auto;
}

.context-menu__item--danger .fm-menu__shortcut {
  color: inherit;
  opacity: 0.7;
}
</style>
