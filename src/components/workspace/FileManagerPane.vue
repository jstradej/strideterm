<template>
  <div
    ref="paneRoot"
    :data-active-files="isActiveFiles || undefined"
    class="workspace-pane__body workspace-pane__body--files"
    tabindex="0"
    @keydown="onKeydownPane"
    @dragover.capture="onUploadDragOver"
    @drop.capture="onUploadDrop"
  >
    <PaneShell
      v-if="showHeader"
      :title="'Files'"
      :status="store.currentPath || 'root'"
      :actions="headerActions"
      @action="onHeaderAction"
    />
    <FileToolbar
      ref="fileToolbarRef"
      :show-hidden="store.showHidden"
      :view-mode="store.viewMode"
      :filter-text="store.layoutMode === 'commander' ? commanderRef?.filterText : store.filterText"
      :git-is-repo="store.gitIsRepo"
      :dirty-count="store.dirtyCount"
      :layout-mode="store.layoutMode"
      :show-upload="!appStore.isMobileSession?.()"
      :upload-disabled="!store.rootPath || !!store.uploadStatus"
      @upload="openUploadPicker()"
      @create-file="onCreateFile"
      @create-dir="onCreateDir"
      @refresh="refreshFiles"
      @toggle-hidden="toggleHidden"
      @toggle-view="store.viewMode = store.viewMode === 'list' ? 'grid' : 'list'"
      @set-layout="setLayout"
      @filter-focus="rememberFilterOrigin"
      @filter-escape="restoreListFocus"
      @filter="store.layoutMode === 'commander' ? commanderRef?.setFilter($event) : store.setFilter($event)"
    >
      <template #content-search><FileContentSearch /></template>
    </FileToolbar>
    <input ref="uploadPicker" type="file" multiple hidden @change="onUploadPicked" />
    <div v-if="store.uploadStatus" class="file-manager__upload-status" role="status">{{ store.uploadStatus }}</div>
    <FileBreadcrumb v-if="store.layoutMode !== 'commander'" :items="store.breadcrumbs" @navigate="store.navigate" />
    <div class="file-manager__body">
      <nav
        v-if="isNarrow && store.layoutMode !== 'commander'"
        class="file-manager__mobile-views"
        aria-label="Files views"
      >
        <button
          v-if="store.layoutMode === 'editor'"
          type="button"
          :aria-pressed="mobilePane === 'tree'"
          :class="{ 'file-manager__mobile-view--active': mobilePane === 'tree' }"
          title="Browse the workspace folder tree"
          @click="mobilePane = 'tree'"
        >
          Explorer
        </button>
        <button
          v-if="store.layoutMode === 'editor'"
          type="button"
          :disabled="!store.activeTabPath"
          :aria-pressed="mobilePane === 'editor'"
          :class="{ 'file-manager__mobile-view--active': mobilePane === 'editor' }"
          title="Return to the open file for editing"
          @click="mobilePane = 'editor'"
        >
          Editor
        </button>
        <template v-else>
          <button
            type="button"
            :aria-pressed="mobilePane === 'tree'"
            :class="{ 'file-manager__mobile-view--active': mobilePane === 'tree' }"
            title="Browse the workspace folder tree"
            @click="mobilePane = 'tree'"
          >
            Folders
          </button>
          <button
            type="button"
            :aria-pressed="mobilePane === 'list'"
            :class="{ 'file-manager__mobile-view--active': mobilePane === 'list' }"
            title="List files in this folder"
            @click="mobilePane = 'list'"
          >
            Files
          </button>
          <button
            v-if="store.selectedEntry"
            type="button"
            :aria-pressed="mobilePane === 'preview'"
            :class="{ 'file-manager__mobile-view--active': mobilePane === 'preview' }"
            title="Preview the selected file"
            @click="mobilePane = 'preview'"
          >
            Preview
          </button>
        </template>
      </nav>
      <FileCommander
        v-if="store.layoutMode === 'commander'"
        ref="commanderRef"
        :narrow="isNarrow"
        :host-view-id="`files:${props.workspaceId}`"
      />
      <Splitpanes v-else-if="store.layoutMode === 'editor'" class="default-theme fm-splitpanes">
        <Pane
          v-if="!isNarrow || mobilePane === 'tree'"
          :size="isNarrow ? 100 : 24"
          :min-size="isNarrow ? 100 : 12"
          :max-size="isNarrow ? 100 : 50"
        >
          <aside
            class="file-manager__tree file-manager__tree--editor"
            @dragover.prevent="onTreeRootDragOver"
            @drop.prevent="onTreeRootDrop"
          >
            <FileTree :editor-layout="true" @select-file="onEditorTreeFileSelect" />
          </aside>
        </Pane>
        <Pane v-if="!isNarrow || mobilePane === 'editor'" :size="isNarrow ? 100 : 76">
          <div class="file-manager__editor-area">
            <div v-if="store.editorTabs.length || store.canReopenClosedTab" class="file-manager__editor-tabs">
              <div class="file-manager__editor-tabs-scroll" role="tablist" aria-label="Open files">
                <div
                  v-for="tab in store.editorTabs"
                  :key="tab.entry.relativePath"
                  role="tab"
                  tabindex="0"
                  class="file-manager__editor-tab"
                  :class="{ 'file-manager__editor-tab--active': store.activeTabPath === tab.entry.relativePath }"
                  :aria-selected="store.activeTabPath === tab.entry.relativePath"
                  :title="`${tab.entry.relativePath}${tab.pinned ? ' (pinned)' : ''}`"
                  @click="store.activateTab(tab.entry.relativePath)"
                  @keydown.enter.prevent="store.activateTab(tab.entry.relativePath)"
                  @keydown.space.prevent="store.activateTab(tab.entry.relativePath)"
                  @keydown.delete.prevent="store.closeTab(tab.entry.relativePath)"
                >
                  <span class="file-manager__editor-tab-name">{{ tab.entry.name }}</span>
                  <button
                    type="button"
                    class="file-manager__editor-tab-pin"
                    :title="tab.pinned ? `Unpin ${tab.entry.name}` : `Pin ${tab.entry.name}`"
                    :aria-label="tab.pinned ? `Unpin ${tab.entry.name}` : `Pin ${tab.entry.name}`"
                    :aria-pressed="tab.pinned"
                    @click.stop="store.toggleTabPinned(tab.entry.relativePath)"
                    @keydown.stop
                  >
                    <Pin v-if="tab.pinned" :size="13" fill="currentColor" aria-hidden="true" /><Pin
                      v-else
                      :size="13"
                      aria-hidden="true"
                    />
                  </button>
                  <span v-if="tab.editDirty" class="file-manager__editor-tab-dirty" aria-label="Unsaved changes"
                    >●</span
                  >
                  <button
                    type="button"
                    class="file-manager__editor-tab-close"
                    :title="`Close ${tab.entry.name}`"
                    :aria-label="`Close ${tab.entry.name}`"
                    @click.stop="store.closeTab(tab.entry.relativePath)"
                    @keydown.stop
                  >
                    ×
                  </button>
                </div>
              </div>
              <div class="file-manager__editor-tab-actions" aria-label="Tab actions">
                <button
                  v-if="store.canReopenClosedTab"
                  type="button"
                  aria-label="Reopen closed"
                  title="Reopen the last closed file at its previous position"
                  @click="store.reopenLastClosedTab()"
                >
                  <Undo2 :size="14" aria-hidden="true" /><span>Reopen closed</span>
                </button>
                <template v-if="store.editorTabs.length">
                  <button
                    type="button"
                    title="Close other unpinned file tabs"
                    aria-label="Close others"
                    :disabled="
                      !store.editorTabs.some((tab) => !tab.pinned && tab.entry.relativePath !== store.activeTabPath)
                    "
                    @click="store.closeOtherTabs()"
                  >
                    <CopyMinus :size="14" aria-hidden="true" /><span>Close others</span>
                  </button>
                  <button
                    type="button"
                    title="Close unpinned files without unsaved changes"
                    aria-label="Close unmodified"
                    :disabled="!store.editorTabs.some((tab) => !tab.pinned && !tab.editDirty)"
                    @click="store.closeUnmodifiedTabs()"
                  >
                    <CheckCheck :size="14" aria-hidden="true" /><span>Close unmodified</span>
                  </button>
                  <button
                    type="button"
                    title="Close all unpinned file tabs in this workspace"
                    aria-label="Close all"
                    :disabled="!store.editorTabs.some((tab) => !tab.pinned)"
                    @click="store.closeAllTabs()"
                  >
                    <ListX :size="14" aria-hidden="true" /><span>Close all</span>
                  </button>
                </template>
              </div>
            </div>
            <FileDiff v-if="store.diffOpen" :key="store.activeTabPath || 'active-file'" />
            <FilePreview
              v-else-if="store.selectedEntry?.kind === 'file'"
              @open-in-explorer="store.openInExplorer(store.selectedEntry)"
            />
            <div v-else-if="!store.diffOpen" class="file-manager__no-preview">
              <div class="file-manager__welcome">
                <strong>{{ store.rootPath.split(/[\\/]/).pop() || "Files" }}</strong>
                <span>Select a file from the explorer to preview or edit it.</span>
              </div>
            </div>
          </div>
        </Pane>
      </Splitpanes>
      <Splitpanes v-else-if="!isNarrow" class="default-theme fm-splitpanes">
        <Pane :size="20" :min-size="10" :max-size="50">
          <aside class="file-manager__tree" @dragover.prevent="onTreeRootDragOver" @drop.prevent="onTreeRootDrop">
            <FileTree />
          </aside>
        </Pane>
        <Pane :size="80">
          <Splitpanes horizontal class="default-theme fm-splitpanes">
            <Pane :size="50" :min-size="20">
              <FileList @navigate="store.navigate" @select="store.selectEntry" @open-edit="onOpenEdit" />
            </Pane>
            <Pane :size="50" :min-size="15">
              <FileDiff v-if="store.diffOpen" :key="store.activeTabPath || 'active-file'" />
              <FilePreview
                v-else-if="store.selectedEntry"
                @open-in-explorer="store.openInExplorer(store.selectedEntry)"
              />
              <div v-else class="file-manager__no-preview">Select a file to preview</div>
            </Pane>
          </Splitpanes>
        </Pane>
      </Splitpanes>
      <div v-else class="file-manager__mobile-browser">
        <aside
          v-if="mobilePane === 'tree'"
          class="file-manager__tree"
          @dragover.prevent="onTreeRootDragOver"
          @drop.prevent="onTreeRootDrop"
        >
          <FileTree @navigate-directory="onMobileBrowserDirectory" />
        </aside>
        <FileList
          v-else-if="mobilePane === 'list'"
          @navigate="onMobileBrowserNavigate"
          @select="onMobileBrowserSelect"
          @open-edit="onMobileBrowserOpenEdit"
        />
        <FileDiff v-else-if="store.diffOpen" :key="store.activeTabPath || 'active-file'" />
        <FilePreview v-else-if="store.selectedEntry" @open-in-explorer="store.openInExplorer(store.selectedEntry)" />
        <div v-else class="file-manager__no-preview">Select a file to preview</div>
      </div>
    </div>

    <!-- File context menu -->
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
            dismissMenu();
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
          @click="onCtxOpen"
        >
          <span class="context-menu__icon" aria-hidden="true"><ExternalLink :size="15" /></span><span>Open</span>
        </button>
        <button
          v-if="fileContextMenu.entry.kind === 'file' && isTextLikeEntry(fileContextMenu.entry)"
          type="button"
          class="context-menu__item"
          title="Open the file in the editor, ready for typing"
          @click="onCtxEdit"
        >
          <span class="context-menu__icon" aria-hidden="true"><Pencil :size="15" /></span><span>Edit</span>
        </button>
        <button
          v-if="fileContextMenu.entry.kind === 'file'"
          type="button"
          class="context-menu__item"
          title="Compare the saved file against HEAD, a branch or a commit"
          @click="onCtxDiff"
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
          @click="onCtxOpenTerminal"
        >
          <span class="context-menu__icon" aria-hidden="true"><Terminal :size="15" /></span
          ><span>Open in Terminal</span>
        </button>
        <button
          v-if="
            fileContextMenu.entry.kind === 'directory' &&
            store.layoutMode === 'commander' &&
            !commanderRef?.remoteActive
          "
          type="button"
          class="context-menu__item"
          title="Start the last used agent in this folder"
          @click="onCtxOpenAgent"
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
          @toggle="repositionAgentMenu"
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
            @click="onCtxOpenAgentTemplate(agent)"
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
          @click="onCtxReveal"
        >
          <span class="context-menu__icon" aria-hidden="true"><FolderOpen :size="15" /></span
          ><span>{{ revealLabel }}</span>
        </button>
        <button
          v-if="!appStore.isMobileSession?.()"
          type="button"
          class="context-menu__item"
          :disabled="!!store.uploadStatus"
          title="Choose files from this computer to add to the selected folder. Existing names are skipped."
          @click="onCtxUpload"
        >
          <span class="context-menu__icon" aria-hidden="true"><Upload :size="15" /></span
          ><span>Upload files here…</span>
        </button>
        <button
          v-if="canCopyToThisComputer && fileContextMenu.entry.kind === 'file'"
          type="button"
          class="context-menu__item"
          data-role="copy-to-this-computer"
          title="Download the file from the other computer and save it on this one"
          @click="onCtxCopyToThisComputer"
        >
          <span class="context-menu__icon" aria-hidden="true"><Download :size="15" /></span
          ><span>Copy to this computer</span>
        </button>
        <div class="context-menu__divider"></div>
        <button
          type="button"
          class="context-menu__item"
          title="Copy the full path to the clipboard"
          @click="onCtxCopyPath"
        >
          <span class="context-menu__icon" aria-hidden="true"><ClipboardCopy :size="15" /></span
          ><span>Copy Absolute Path</span>
        </button>
        <button
          v-if="!fileContextMenu.background || fileContextMenu.entry.relativePath"
          type="button"
          class="context-menu__item"
          title="Copy the path relative to the workspace folder"
          @click="onCtxCopyRelativePath"
        >
          <span class="context-menu__icon" aria-hidden="true"><Link :size="15" /></span><span>Copy Relative Path</span>
        </button>
        <button
          v-if="!fileContextMenu.background"
          type="button"
          class="context-menu__item"
          title="Copy the file or folder name"
          @click="onCtxCopyName(fileContextMenu.entry.name)"
        >
          <span class="context-menu__icon" aria-hidden="true"><Copy :size="15" /></span><span>Copy Name</span>
        </button>
        <div class="context-menu__divider"></div>
        <button
          v-if="!fileContextMenu.background"
          type="button"
          class="context-menu__item"
          title="Paste a copy elsewhere and keep the original."
          @click="onCtxCopy"
        >
          <span class="context-menu__icon" aria-hidden="true"><Copy :size="15" /></span><span>Copy</span>
        </button>
        <button
          v-if="!fileContextMenu.background"
          type="button"
          class="context-menu__item"
          title="Move this item when you choose Paste here."
          @click="onCtxCut"
        >
          <span class="context-menu__icon" aria-hidden="true"><Scissors :size="15" /></span><span>Cut</span>
        </button>
        <button
          v-if="commanderRef?.copied"
          type="button"
          class="context-menu__item"
          title="Copy the Commander selection into this folder"
          @click="onCtxPaste"
        >
          <span class="context-menu__icon" aria-hidden="true"><ClipboardPaste :size="15" /></span
          ><span>Paste here</span>
        </button>
        <button
          v-else-if="store.clipboard"
          type="button"
          class="context-menu__item"
          :title="`${store.clipboard.op === 'cut' ? 'Move' : 'Copy'} ${store.clipboard.entry.name} into this folder`"
          @click="onCtxPaste"
        >
          <span class="context-menu__icon" aria-hidden="true"><ClipboardPaste :size="15" /></span
          ><span>Paste here</span>
        </button>
        <button
          v-if="!fileContextMenu.background"
          type="button"
          class="context-menu__item"
          title="Rename this item (F2)"
          @click="onCtxRename"
        >
          <span class="context-menu__icon" aria-hidden="true"><TextCursorInput :size="15" /></span><span>Rename</span
          ><kbd class="fm-menu__shortcut">F2</kbd>
        </button>
        <div
          v-if="!fileContextMenu.background || store.clipboard || commanderRef?.copied"
          class="context-menu__divider"
        ></div>
        <button type="button" class="context-menu__item" title="Create a new file in this folder" @click="onCtxNewFile">
          <span class="context-menu__icon" aria-hidden="true"><FilePlus :size="15" /></span><span>New File…</span>
        </button>
        <button
          type="button"
          class="context-menu__item"
          title="Create a new folder in this folder"
          @click="onCtxNewFolder"
        >
          <span class="context-menu__icon" aria-hidden="true"><FolderPlus :size="15" /></span><span>New Folder…</span>
        </button>
        <button
          v-if="fileContextMenu.background"
          type="button"
          class="context-menu__item"
          title="Reload the folder listing"
          @click="onCtxRefresh"
        >
          <span class="context-menu__icon" aria-hidden="true"><RefreshCw :size="15" /></span><span>Refresh</span>
        </button>
        <button
          v-if="fileContextMenu.background && commanderRef?.allowParent"
          type="button"
          class="context-menu__item"
          :disabled="!!store.uploadStatus || store.transfer?.running"
          title="Revoke outside folder access in all windows for this workspace and return to the workspace"
          @click="onCtxForgetAccess"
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
          @click="onCtxDelete"
        >
          <span class="context-menu__icon" aria-hidden="true"><Trash2 :size="15" /></span
          ><span>Delete{{ commanderRef?.deleteTarget ? " " + commanderRef.deleteTarget.name : "" }}</span
          ><kbd class="fm-menu__shortcut">{{ store.layoutMode === "commander" ? "F8" : "Del" }}</kbd>
        </button>
      </div>
    </Teleport>

    <!-- Toast for ephemeral feedback (copy path success, etc.) -->
    <Teleport to="body">
      <div v-if="toast" class="fm-toast">{{ toast }}</div>
    </Teleport>

    <!-- Create dialog -->
    <div v-if="createDialog" class="fm-dialog-backdrop" @keydown.stop @keydown.esc="createDialog = null">
      <div
        class="fm-dialog"
        role="dialog"
        aria-modal="true"
        :aria-label="createDialog.type === 'file' ? 'New File' : 'New Folder'"
      >
        <h3>{{ createDialog.type === "file" ? "New File" : "New Folder" }}</h3>
        <input
          ref="createInput"
          v-model="createDialog.name"
          title="Enter a name and press Enter to create it or Escape to cancel."
          class="fm-dialog__input"
          :placeholder="createDialog.type === 'file' ? 'filename.txt' : 'folder-name'"
          @keydown.enter="confirmCreate"
        />
        <p v-if="createDialog && store.error" class="fm-dialog__error">{{ store.error }}</p>
        <div class="fm-dialog__actions">
          <button
            type="button"
            class="button button--ghost"
            title="Cancel without creating anything (Esc)"
            @click="createDialog = null"
          >
            Cancel
          </button>
          <button
            type="button"
            class="button"
            :disabled="!createDialog.name.trim()"
            title="Create this item in the chosen folder (Enter)"
            @click="confirmCreate"
          >
            Create
          </button>
        </div>
      </div>
    </div>

    <!-- Rename dialog -->
    <div v-if="renameDialog" class="fm-dialog-backdrop" @keydown.stop @keydown.esc="renameDialog = null">
      <div class="fm-dialog" role="dialog" aria-modal="true" aria-label="Rename">
        <h3>Rename</h3>
        <input
          ref="renameInput"
          v-model="renameDialog.newName"
          title="Enter a new name. Press Enter to rename or Escape to cancel."
          class="fm-dialog__input"
          @keydown.enter="confirmRename"
        />
        <p v-if="store.error" class="fm-dialog__error">{{ store.error }}</p>
        <div class="fm-dialog__actions">
          <button
            type="button"
            class="button button--ghost"
            title="Keep the original name (Esc)"
            @click="renameDialog = null"
          >
            Cancel
          </button>
          <button
            type="button"
            class="button"
            :disabled="!renameDialog.newName.trim()"
            title="Apply the new name (Enter)"
            @click="confirmRename"
          >
            Rename
          </button>
        </div>
      </div>
    </div>

    <!-- Delete confirm -->
    <div v-if="deleteDialog" class="fm-dialog-backdrop" @keydown.stop @keydown.esc="!deleting && (deleteDialog = null)">
      <div class="fm-dialog" role="alertdialog" aria-modal="true" aria-label="Confirm deletion">
        <h3>Delete {{ deleteDialog.entry.kind === "directory" ? "folder" : "file" }}?</h3>
        <p class="fm-dialog__text">
          Permanently delete <strong>{{ deleteDialog.entry.relativePath }}</strong>{{
            deleteDialog.entry.kind === "directory" ? " and all its contents" : ""
          }}? This cannot be undone.
        </p>
        <p v-if="store.error" class="fm-dialog__error">{{ store.error }}</p>
        <div class="fm-dialog__actions">
          <button
            ref="deleteCancel"
            title="Keep this item (Esc)"
            type="button"
            class="button button--ghost"
            :disabled="deleting"
            @click="deleteDialog = null"
          >
            Cancel
          </button>
          <button
            type="button"
            class="button button--danger"
            :disabled="deleting"
            title="Delete from disk permanently, including all folder contents."
            @click="confirmDelete"
          >
            Delete permanently
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  FileDiff as FileDiffIcon,
  FilePlus,
  Bot,
  FolderOpen,
  FolderPlus,
  Link,
  Pencil,
  Pin,
  Undo2,
  CopyMinus,
  ListX,
  CheckCheck,
  RefreshCw,
  ShieldOff,
  Scissors,
  Terminal,
  TextCursorInput,
  Trash2,
  Upload,
} from "@lucide/vue";
import { revealLabel, commanderActionKey } from "./file-manager/file-shortcuts.js";
import { ref, watch, onMounted, onBeforeUnmount, nextTick, provide, computed, inject } from "vue";
import { Splitpanes, Pane } from "splitpanes";
import "splitpanes/dist/splitpanes.css";
import { useAppStore } from "../../stores/app.js";
import { agentTemplatesForPlatform, type TabTemplate } from "../../app/tab-templates.js";
import { useFileManagerStore } from "../../stores/file-manager.js";
import { rlog } from "../../lib/renderer-log.js";
import { canSaveHostFiles, readHostFile, saveBlobAsDownload } from "../../lib/attachment-download.js";
import { useNotificationStore } from "../../stores/notifications.js";
import PaneShell from "../layout/PaneShell.vue";
import { getDroppedFiles } from "./file-manager/file-drop.js";
import FileToolbar from "./file-manager/FileToolbar.vue";
import FileBreadcrumb from "./file-manager/FileBreadcrumb.vue";
import FileTree from "./file-manager/FileTree.vue";
import FileList from "./file-manager/FileList.vue";
import FileContentSearch from "./file-manager/FileContentSearch.vue";
import FileCommander from "./file-manager/FileCommander.vue";
import type { CommanderEntry } from "./file-manager/commander-helpers.js";
import FilePreview from "./file-manager/FilePreview.vue";
import FileDiff from "./file-manager/FileDiff.vue";
import { useContextMenu } from "../../composables/useContextMenu.js";
import { filesOwnerWorkspaceIdKey } from "../../types/keys.js";
import { isTextEntryTarget } from "../../lib/text-entry.js";

const props = withDefaults(defineProps<{ workspaceId: string; showHeader?: boolean }>(), { showHeader: false });

const appStore = useAppStore();
const folderAgentTemplates = computed(() =>
  agentTemplatesForPlatform(appStore.payload?.appState?.tabTemplates, appStore.payload?.meta?.platform || ""),
);
const store = useFileManagerStore();
const paneRoot = ref<HTMLElement | null>(null);
const commanderRef = ref<InstanceType<typeof FileCommander> | null>(null);
const fileToolbarRef = ref<InstanceType<typeof FileToolbar> | null>(null);
const paneWidth = ref(typeof window === "undefined" ? 1024 : window.innerWidth);
const isNarrow = computed(() => paneWidth.value <= 680);
const mobilePane = ref<"tree" | "editor" | "list" | "preview">("tree");
let paneResizeObserver: ResizeObserver | null = null;

function updatePaneWidth() {
  paneWidth.value = paneRoot.value?.clientWidth || (typeof window === "undefined" ? 1024 : window.innerWidth);
}

onMounted(() => {
  updatePaneWidth();
  if (typeof ResizeObserver !== "undefined" && paneRoot.value) {
    paneResizeObserver = new ResizeObserver(updatePaneWidth);
    paneResizeObserver.observe(paneRoot.value);
  }
});

watch(
  isNarrow,
  (narrow) => {
    if (!narrow) return;
    mobilePane.value =
      store.layoutMode === "editor"
        ? store.activeTabPath
          ? "editor"
          : "tree"
        : store.selectedEntry
          ? "preview"
          : "list";
  },
  { immediate: true },
);
const ownerWorkspaceId = inject(filesOwnerWorkspaceIdKey, null);
const isActiveFiles = computed(
  () =>
    appStore.activeViewId === `files:${props.workspaceId}` &&
    (!ownerWorkspaceId?.value || ownerWorkspaceId.value === appStore.myActiveWorkspaceId),
);
watch(
  [isActiveFiles, commanderRef],
  ([active, commander]) => {
    if (active && commander) commander.focus();
  },
  { immediate: true },
);
watch(
  () => store.layoutMode,
  (layout) => {
    if (isNarrow.value) mobilePane.value = layout === "editor" ? (store.activeTabPath ? "editor" : "tree") : "list";
  },
);
watch([() => store.activeTabPath, () => store.selectedEntry], ([path, entry]) => {
  if (isNarrow.value && store.layoutMode === "editor" && path && entry?.kind === "file") mobilePane.value = "editor";
});
watch(
  () => store.selectedEntry?.relativePath,
  (path) => {
    if (isNarrow.value && store.layoutMode === "browser" && path) mobilePane.value = "preview";
  },
);
watch(
  () => store.currentPath,
  (path, previous) => {
    if (isNarrow.value && store.layoutMode === "browser" && path !== previous) mobilePane.value = "list";
  },
);

// Dialogs
const createDialog = ref<{ type: string; name: string; targetPath: string } | null>(null);
const createInput = ref<HTMLInputElement | null>(null);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const renameDialog = ref<{ entry: Record<string, any>; newName: string } | null>(null);
const renameInput = ref<HTMLInputElement | null>(null);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deleteDialog = ref<{ entry: Record<string, any> } | null>(null);
const deleting = ref(false);
const deleteCancel = ref<HTMLButtonElement | null>(null);
watch(
  [createDialog, renameDialog],
  ([create, rename]) => {
    if (!create && !rename && document.activeElement === document.body) commanderRef.value?.focus();
  },
  { flush: "post" },
);
watch(
  deleteDialog,
  (dialog) => {
    if (dialog) {
      store.error = null;
      deleteCancel.value?.focus();
    } else if (document.activeElement === document.body) commanderRef.value?.focus();
  },
  { flush: "post" },
);
watch(
  [() => store.rootPath, () => ownerWorkspaceId?.value, () => props.workspaceId, () => store.layoutMode],
  () => {
    deleteDialog.value = null;
    renameDialog.value = null;
    createDialog.value = null;
    dismissMenu();
  },
  { flush: "sync" },
);

// Context menu
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fileContextMenu = ref<{ x: number; y: number; background?: boolean; entry: Record<string, any> } | null>(null);
const fileMenuRef = ref<HTMLElement | null>(null);

// Drag-drop state shared via provide
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fmDragState = ref<Record<string, any> | null>(null);
provide("fm-drag-state", fmDragState);

// Toast for transient feedback
const toast = ref<string>("");
let toastTimer: ReturnType<typeof setTimeout> | null = null;
function showToast(message: string, ms = 1600) {
  toast.value = message;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.value = "";
  }, ms);
}

const TEXT_LIKE_EXT = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".vue",
  ".json",
  ".md",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".cs",
  ".cpp",
  ".c",
  ".h",
  ".php",
  ".sh",
  ".bash",
  ".ps1",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".sql",
  ".txt",
  ".log",
  ".env",
  ".gitignore",
  ".lock",
  ".xml",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isTextLikeEntry(entry: Record<string, any> | null | undefined) {
  if (!entry || entry.kind !== "file") return false;
  if (!entry.extension) return true; // Allow editing extension-less files (Dockerfile, Makefile, etc.)
  return TEXT_LIKE_EXT.has((entry.extension as string).toLowerCase());
}

const headerActions = computed(() => [
  {
    className: "workspace-pane__icon-btn",
    action: "refresh",
    title:
      "Re-read the current directory listing from disk — picks up changes from external tools, builds, or git operations.",
    label: "↻",
  },
  {
    className: "workspace-pane__icon-btn",
    action: "select-tab",
    viewId: `files:${props.workspaceId}`,
    title: "Make the Files pane the active tab — same as left-clicking it in the tab bar.",
    label: "◉",
  },
  {
    className: "workspace-pane__icon-btn workspace-pane__icon-btn--danger",
    action: "close-tab",
    viewId: `files:${props.workspaceId}`,
    title: "Close the Files tab. The pane reopens automatically when you re-activate this workspace.",
    label: "×",
  },
]);

provide("fm-folder-menu", (event: MouseEvent, path: string) => {
  if (!store.rootPath) return;
  fileContextMenu.value = {
    x: event.clientX,
    y: event.clientY,
    background: true,
    entry: { kind: "directory", relativePath: path },
  };
});

async function onCtxForgetAccess() {
  dismissMenu();
  if (await commanderRef.value?.forgetFolderAccess()) showToast("Folder access forgotten for this workspace");
}

const remoteActions = computed(() => {
  const commander = commanderRef.value;
  const menu = fileContextMenu.value;
  if (!menu || !commander?.remoteActive) return [];
  return [
    ...(!menu.background && menu.entry.kind === "file"
      ? [
          { label: "Quick View (F3)", icon: ExternalLink, run: commander.toggleQuickView },
          { label: "Edit (F4)", icon: Pencil, run: commander.toggleEditor },
        ]
      : []),
    ...(!menu.background
      ? [
          {
            label: "Copy to other panel (F5)",
            icon: Download,
            run: commander.copyToOther,
            disabled: !commander.transferable,
          },
          { label: "Rename (F2)", icon: TextCursorInput, run: commander.renameCursor },
          { label: "Delete (F8)", icon: Trash2, run: commander.deleteCursor, disabled: !commander.deleteTarget },
        ]
      : []),
    { label: "Upload files here…", icon: Upload, run: commander.remoteUpload },
    { label: "Copy Remote Path", icon: ClipboardCopy, run: () => copyText("/" + menu.entry.relativePath) },
    ...(!menu.background ? [{ label: "Copy Name", icon: Copy, run: () => onCtxCopyName(menu.entry.name) }] : []),
    { label: "New File…", icon: FilePlus, run: commander.remoteCreateFile },
    { label: "New Folder…", icon: FolderPlus, run: commander.createFolder },
    { label: "Refresh", icon: RefreshCw, run: commander.refreshRemote },
  ];
});

function refreshFiles() {
  commanderRef.value?.refreshRemote();
  void store.refresh();
}

function onCtxRefresh() {
  dismissMenu();
  void store.refresh();
}

// Provide context menu opener to children
// eslint-disable-next-line @typescript-eslint/no-explicit-any
provide("fm-context-menu", (event: MouseEvent, entry: Record<string, any>) => {
  fileContextMenu.value = { x: event.clientX, y: event.clientY, entry };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
provide("fm-rename", (entry: Record<string, any>) => {
  renameDialog.value = { entry, newName: entry.name as string };
  nextTick(() => {
    const input = renameInput.value;
    if (!input) return;
    input.focus();
    const dot = input.value.lastIndexOf(".");
    input.setSelectionRange(0, entry.kind === "file" && dot > 0 ? dot : input.value.length);
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
provide("fm-delete", (entry: Record<string, any>) => {
  deleteDialog.value = { entry };
});

provide("fm-create-file", onCreateFile);
provide("fm-create-dir", onCreateDir);
provide("fm-toast", showToast);

function repositionAgentMenu() {
  if (fileContextMenu.value) fileContextMenu.value = { ...fileContextMenu.value };
}

// Viewport-clamp the context menu
watch(
  fileContextMenu,
  async (menu) => {
    if (!menu) return;
    await nextTick();
    if (!fileMenuRef.value) return;
    const rect = fileMenuRef.value.getBoundingClientRect();
    let { x, y } = menu;
    let changed = false;
    if (rect.right > window.innerWidth) {
      x = window.innerWidth - rect.width - 4;
      changed = true;
    }
    if (rect.bottom > window.innerHeight) {
      y = Math.max(4, window.innerHeight - rect.height - 4);
      changed = true;
    }
    if (changed) fileContextMenu.value = { ...menu, x, y };
  },
  { flush: "post" },
);

// Context menu actions
function dismissMenu() {
  fileContextMenu.value = null;
}

useContextMenu({ isOpen: () => !!fileContextMenu.value, menuRef: fileMenuRef, onClose: dismissMenu });

function onCtxOpen() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry) return;
  if (entry.kind === "directory") store.navigate(entry.relativePath as string);
  else if (store.layoutMode === "commander") void commanderRef.value?.openInEditor(entry as CommanderEntry);
  else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store.selectEntry(entry as any);
  }
}

function onCtxEdit() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry?.kind === "file" && store.layoutMode === "commander")
    void commanderRef.value?.openInEditor(entry as CommanderEntry);
  else if (entry?.kind === "file")
    store
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .selectEntry(entry as any)
      .then((selected) => (selected ? store.startEdit() : undefined))
      .catch((err: unknown) => {
        rlog("warn", "file-manager: selectEntry before edit failed", { err: (err as Error)?.message || String(err) });
      });
}

function onCtxDiff() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry?.kind !== "file") return;
  // The diff view lives in the editor layout, so a diff started from the commander switches to it.
  if (store.layoutMode === "commander") applyLayout("editor");
  store.openDiff(entry as Parameters<typeof store.openDiff>[0]);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function absolutePathFor(entry: Record<string, any> | null | undefined) {
  const root = store.rootPath.replace(/\\/g, "/");
  return entry?.relativePath ? `${root.replace(/\/$/, "")}/${entry.relativePath as string}` : root;
}

function onCtxCopyPath() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry) return;
  const path = absolutePathFor(entry);
  copyText(path).then((ok) => showToast(ok ? `Copied: ${path}` : "Could not copy path"));
}

function onCtxCopyRelativePath() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry) return;
  const rel = entry.relativePath as string;
  copyText(rel).then((ok) => showToast(ok ? `Copied: ${rel}` : "Could not copy path"));
}

async function onCtxCopyName(name: string) {
  dismissMenu();
  if (!name) return;
  showToast((await copyText(name)) ? `Copied: ${name}` : "Could not copy name");
}

async function onCtxOpenTerminal() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry || entry.kind !== "directory") return;
  try {
    if (store.layoutMode === "commander" && commanderRef.value) {
      await commanderRef.value.openTerminalAt(absolutePathFor(entry));
      return;
    }
    await appStore.quickAddTab(absolutePathFor(entry));
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-manager: opening a terminal failed", { err: message });
    await store.notifyOpError("Could not open a terminal", message);
  }
}

async function onCtxOpenAgent() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry || entry.kind !== "directory") return;
  try {
    await commanderRef.value?.openAgentAt(absolutePathFor(entry));
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-manager: opening an agent failed", { err: message });
    await store.notifyOpError("Could not open an agent", message);
  }
}

async function onCtxOpenAgentTemplate(agent: TabTemplate) {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (!entry || entry.kind !== "directory") return;
  try {
    await appStore.quickAddTemplateTab(agent.command || "", agent.title || "Agent", absolutePathFor(entry), {
      workspaceId: ownerWorkspaceId?.value || appStore.myActiveWorkspaceId,
    });
  } catch (err) {
    const message = (err as Error)?.message || String(err);
    rlog("warn", "file-manager: opening an agent failed", { err: message });
    await store.notifyOpError("Could not open an agent", message);
  }
}

function onCtxCopy() {
  commanderRef.value?.clearCopied();
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store.copyToClipboard(entry as any);
    showToast(`Copied "${entry.name as string}" to clipboard`);
  }
}

function onCtxCut() {
  commanderRef.value?.clearCopied();
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store.cutToClipboard(entry as any);
    showToast(`Cut "${entry.name as string}"`);
  }
}

function onCtxPaste() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  const targetDir = entry
    ? entry.kind === "directory"
      ? (entry.relativePath as string)
      : parentPath(entry.relativePath as string)
    : store.currentPath;
  if (commanderRef.value?.copied) commanderRef.value.pasteCopied(targetDir);
  else void store.pasteEntry(targetDir);
}

function onCtxRename() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry) {
    renameDialog.value = { entry, newName: entry.name as string };
    nextTick(() => renameInput.value?.focus());
  }
}

function onCtxDelete() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (store.layoutMode === "commander") commanderRef.value?.deleteCursor();
  else if (entry) deleteDialog.value = { entry };
}

const canCopyToThisComputer = canSaveHostFiles(appStore.getApi());

async function onCtxCopyToThisComputer() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry?.kind !== "file") return;
  const name = entry.name as string;
  const notifications = useNotificationStore();
  const progress = notifications.pushEphemeralToast({ title: "Copying to this computer", body: name, durationMs: 0 });
  try {
    const blob = await readHostFile(appStore.getApi(), {
      rootPath: store.rootPath,
      relativePath: entry.relativePath as string,
    });
    saveBlobAsDownload(blob, name);
    notifications.pushEphemeralToast({ title: "Saved to this computer", body: name });
  } catch (cause) {
    notifications.showError("Copy to this computer failed", cause);
  } finally {
    notifications.dismissPersistentToast(progress);
  }
}

function onCtxReveal() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (entry) store.openInExplorer(entry as any);
}

function onCtxNewFile() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  onCreateFile(
    entry ? (entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath)) : store.currentPath,
  );
}

function onCtxNewFolder() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  onCreateDir(
    entry ? (entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath)) : store.currentPath,
  );
}

function parentPath(path: string) {
  return path.split("/").filter(Boolean).slice(0, -1).join("/");
}

function onHeaderAction(action: { action: string }) {
  if (action.action === "refresh") store.refresh();
}

function applyLayout(mode: "editor" | "browser" | "commander") {
  store.layoutMode = mode;
  try {
    localStorage.setItem("files.layoutMode", mode);
  } catch {
    // Layout remains available for this session when storage is disabled.
  }
}

function setLayout(mode: "editor" | "browser" | "commander") {
  if (store.layoutMode === mode) return;
  applyLayout(mode);
  if (mode === "editor" && store.activeTabPath) void store.activateTab(store.activeTabPath);
  if (mode !== "editor") void store.navigate(store.currentPath);
  if (mode === "commander") nextTick(() => commanderRef.value?.focus());
}

function onEditorTreeFileSelect() {
  if (isNarrow.value) mobilePane.value = "editor";
}

function onMobileBrowserDirectory() {
  if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "list";
}

async function onMobileBrowserNavigate(path: string) {
  await store.navigate(path);
  if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "list";
}

async function onMobileBrowserSelect(entry: Parameters<typeof store.selectEntry>[0]) {
  await store.selectEntry(entry);
  if (isNarrow.value && store.layoutMode === "browser" && entry.kind === "file") mobilePane.value = "preview";
}

function onMobileBrowserOpenEdit(entry: Parameters<typeof onOpenEdit>[0]) {
  onOpenEdit(entry);
  if (isNarrow.value && store.layoutMode === "browser") mobilePane.value = "preview";
}

async function toggleHidden() {
  store.showHidden = !store.showHidden;
  for (const [path, node] of store.treeNodes) {
    if (node.expanded) await store.expandTreeNode(path);
  }
}

function onCreateFile(targetPath = commanderRef.value?.uploadPath ?? store.currentPath) {
  if (commanderRef.value?.remoteActive) return commanderRef.value.remoteCreateFile();
  createDialog.value = { type: "file", name: "", targetPath };
  nextTick(() => createInput.value?.focus());
}

function onCreateDir(targetPath = commanderRef.value?.uploadPath ?? store.currentPath) {
  if (commanderRef.value?.remoteActive) return commanderRef.value.createFolder();
  createDialog.value = { type: "dir", name: "", targetPath };
  nextTick(() => createInput.value?.focus());
}

async function confirmCreate() {
  if (!createDialog.value?.name.trim()) return;
  const requestDialog = createDialog.value;
  const requestRoot = store.rootPath;
  store.error = null;
  if (requestDialog.type === "file") {
    const created = await store.createFile(requestDialog.name.trim(), requestDialog.targetPath);
    if (store.rootPath !== requestRoot) {
      if (createDialog.value === requestDialog) createDialog.value = null;
      return;
    }
    if (!created || createDialog.value !== requestDialog) return;
    createDialog.value = null;
    if (commanderRef.value && store.selectedEntry?.kind === "file") {
      await commanderRef.value.openInEditor(store.selectedEntry as CommanderEntry);
    }
    return;
  } else {
    await store.createDirectory(requestDialog.name.trim(), requestDialog.targetPath);
    if (store.rootPath !== requestRoot) {
      if (createDialog.value === requestDialog) createDialog.value = null;
      return;
    }
  }
  if (store.error) return;
  createDialog.value = null;
}

async function confirmRename() {
  if (!renameDialog.value?.newName.trim()) return;
  store.error = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await store.renameEntry(renameDialog.value.entry as any, renameDialog.value.newName.trim());
  if (store.error) return;
  renameDialog.value = null;
}

async function confirmDelete() {
  const dialog = deleteDialog.value;
  if (!dialog || deleting.value) return;
  if (store.layoutMode === "commander" && commanderRef.value?.deleteTarget !== dialog.entry) {
    deleteDialog.value = null;
    await store.notifyOpError("Delete cancelled", "The selection changed. Review it and try again.");
    return;
  }
  store.error = null;
  deleting.value = true;
  try {
    await store.deleteEntry(dialog.entry as CommanderEntry);
    if (!store.error && dialog === deleteDialog.value) deleteDialog.value = null;
  } finally {
    deleting.value = false;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function onOpenEdit(entry: Record<string, any>) {
  store
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .selectEntry(entry as any)
    .then((selected) => (selected ? store.startEdit() : undefined))
    .catch((err: unknown) => {
      rlog("warn", "file-manager: selectEntry before edit failed", { err: (err as Error)?.message || String(err) });
    });
}

const uploadPicker = ref<HTMLInputElement | null>(null);
let uploadDestination: { root: string; path: string } | null = null;

function onCtxUpload() {
  const entry = fileContextMenu.value?.entry;
  dismissMenu();
  if (entry) openUploadPicker(entry.kind === "directory" ? entry.relativePath : parentPath(entry.relativePath));
}

function openUploadPicker(
  path = store.layoutMode === "commander" ? commanderRef.value?.uploadPath : store.currentPath,
) {
  if (commanderRef.value?.remoteActive) return commanderRef.value.remoteUpload();
  if (path === undefined || !store.rootPath || store.uploadStatus) return;
  uploadDestination = { root: store.rootPath, path };
  uploadPicker.value?.click();
}

function onUploadPicked(event: Event) {
  const picker = event.target as HTMLInputElement;
  const files = Array.from(picker.files ?? []);
  picker.value = "";
  const destination = uploadDestination;
  uploadDestination = null;
  if (destination) void store.uploadFiles(files, destination.path, destination.root);
}

function onUploadDragOver(event: DragEvent) {
  if (!event.dataTransfer?.types?.includes("Files") || store.layoutMode === "commander") return;
  event.preventDefault();
  event.stopPropagation();
  event.dataTransfer.dropEffect = appStore.isMobileSession?.() || store.uploadStatus ? "none" : "copy";
}

function onUploadDrop(event: DragEvent) {
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  if (store.layoutMode === "commander") return;
  event.stopPropagation();
  if (appStore.isMobileSession?.()) return;
  const target = event.target as Element;
  const folder = target.closest<HTMLElement>("[data-upload-folder]")?.dataset.uploadFolder;
  const path = folder ?? (target.closest(".file-manager__tree") ? "" : store.currentPath);
  const files = getDroppedFiles(event.dataTransfer);
  if (files.hasDirectory) void store.notifyOpError("Cannot upload folders", "Choose or drop individual files.");
  void store.uploadFiles(files.files, path);
}

// Drop on tree root area = move to repo root
function onTreeRootDragOver(event: DragEvent) {
  if (!fmDragState.value) return;
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
}

function onTreeRootDrop() {
  const dragged = fmDragState.value;
  if (!dragged) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  store.moveEntryTo(dragged as any, "");
  fmDragState.value = null;
}

// A filter can unmount its originating row. Keep its path until Vue renders the unfiltered tree.
let filterTreePath: string | undefined;
function rememberFilterOrigin(previous: EventTarget | null) {
  filterTreePath =
    previous instanceof HTMLElement && paneRoot.value?.contains(previous) ? previous.dataset.treePath : undefined;
}

async function restoreListFocus() {
  await nextTick();
  const pane = paneRoot.value;
  if (!pane) return;
  if (commanderRef.value) {
    commanderRef.value.focusList();
    return;
  }
  if (filterTreePath || store.layoutMode === "editor") {
    const row = filterTreePath && pane.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(filterTreePath)}"]`);
    const fallback =
      row ||
      pane.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"]') ||
      pane.querySelector<HTMLElement>('[role="treeitem"]');
    if (fallback) {
      fallback.focus();
      return;
    }
  }
  pane.focus({ preventScroll: true });
}

// Pane-level keyboard navigation: arrows, Enter, Backspace, Delete, F2, Ctrl+N, etc.
function onKeydownPane(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null;
  if (isTextEntryTarget(target) || target?.closest?.("button, a, [role='tab'], [role='button']")) return;
  // Let the diff viewer own keyboard navigation while focus is inside it.
  if (target?.closest?.(".fm-diff-inline")) return;

  // List rows and Commander can leave focus on their keyboard navigation root.
  if (
    !event.defaultPrevented &&
    !event.isComposing &&
    event.ctrlKey !== event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "f" &&
    (target === paneRoot.value || target?.matches(".fc") || target?.closest(".file-tree, .file-list, .fcp__body"))
  ) {
    event.preventDefault();
    fileToolbarRef.value?.focusFilter();
    return;
  }
  if (event.key === "F5" && store.layoutMode !== "commander") {
    event.preventDefault();
    store.refresh();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n" && !event.shiftKey) {
    event.preventDefault();
    onCreateFile();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "n") {
    event.preventDefault();
    onCreateDir();
    return;
  }
  if (store.layoutMode === "commander") {
    if (target === paneRoot.value) commanderRef.value?.onKeydown(event);
    return;
  }
  if (event.key === "F2") {
    event.preventDefault();
    if (store.selectedEntry) {
      renameDialog.value = { entry: store.selectedEntry, newName: store.selectedEntry.name };
      nextTick(() => renameInput.value?.focus());
    }
    return;
  }
  if (event.key === "Delete" && store.selectedEntry) {
    event.preventDefault();
    deleteDialog.value = { entry: store.selectedEntry };
    return;
  }
  if (event.key === "Backspace") {
    event.preventDefault();
    const parts = store.currentPath.split("/").filter(Boolean);
    parts.pop();
    store.navigate(parts.join("/"));
    return;
  }
  if (event.key === "Enter" && store.selectedEntry) {
    event.preventDefault();
    if (store.selectedEntry.kind === "directory") store.navigate(store.selectedEntry.relativePath);
    else if (isTextLikeEntry(store.selectedEntry)) onOpenEdit(store.selectedEntry);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c" && store.selectedEntry) {
    event.preventDefault();
    store.copyToClipboard(store.selectedEntry);
    showToast(`Copied "${store.selectedEntry.name}"`);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "x" && store.selectedEntry) {
    event.preventDefault();
    store.cutToClipboard(store.selectedEntry);
    showToast(`Cut "${store.selectedEntry.name}"`);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v" && store.clipboard) {
    event.preventDefault();
    store.pasteEntry(store.currentPath);
    return;
  }

  if (
    (event.key === "Home" || event.key === "End") &&
    store.layoutMode === "browser" &&
    target === paneRoot.value &&
    !event.defaultPrevented &&
    !event.isComposing &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    target?.querySelector(".file-list")
  ) {
    const entry = store.sortedEntries.at(event.key === "Home" ? 0 : -1);
    if (!entry) return;
    event.preventDefault();
    void store.selectEntry(entry);
    void nextTick(() =>
      target.querySelector(".file-list .fli--selected")?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
    return;
  }

  // Arrow key navigation through visible entries
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const list = store.sortedEntries;
    if (!list.length) return;
    const currentIdx = list.findIndex((e) => e.relativePath === store.selectedEntry?.relativePath);
    let nextIdx;
    if (event.key === "ArrowDown") {
      nextIdx = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, list.length - 1);
    } else {
      nextIdx = currentIdx <= 0 ? 0 : currentIdx - 1;
    }
    const target = list[nextIdx];
    if (target) store.selectEntry(target);
    return;
  }
  if (event.key === "ArrowRight" && store.selectedEntry?.kind === "directory") {
    event.preventDefault();
    store.navigate(store.selectedEntry.relativePath);
    return;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    const parts = store.currentPath.split("/").filter(Boolean);
    parts.pop();
    store.navigate(parts.join("/"));
    return;
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  const el = document.createElement("textarea");
  el.value = text;
  el.setAttribute("readonly", "");
  el.style.position = "fixed";
  el.style.opacity = "0";
  document.body.appendChild(el);
  el.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    el.remove();
  }
}

// The active Files tab can retain focus on a toolbar button after a click,
// or lose it to the document when a picker closes. Keep function keys local.
function onCommanderFunctionKey(event: KeyboardEvent) {
  if (event.defaultPrevented || !isActiveFiles.value || !commanderRef.value) return;
  const action = commanderActionKey(event);
  if (!action && !/^F[2-8]$/.test(event.key)) return;
  const target = event.target;
  const inFiles =
    target instanceof Element &&
    paneRoot.value?.contains(target) &&
    !target.closest(".fct, .fce, .monaco-editor, .fm-diff-inline");
  const fromFilter = target instanceof Element && target.closest(".file-toolbar");
  const fromFiles = action
    ? inFiles && (!isTextEntryTarget(target) || fromFilter)
    : inFiles && (target === paneRoot.value || target.closest(".file-toolbar button"));
  if (target !== document.body && !fromFiles && !(target instanceof Element && target.matches(".tab--active"))) return;
  if (
    appStore.dialogLayers.length ||
    fileContextMenu.value ||
    document.querySelector('[aria-modal="true"], dialog[open]')
  )
    return;
  if (action) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) {
      if (action === "F3") {
        commanderRef.value.toggleQuickView();
        commanderRef.value.focus();
      } else if (action === "F4") commanderRef.value.toggleEditor();
      else commanderRef.value.createFolder();
    }
    return;
  }
  commanderRef.value.onKeydown(event);
}

onMounted(() => {
  window.addEventListener("keydown", onCommanderFunctionKey, true);
  const api = appStore.getApi();
  store.setApi(api);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ws = appStore.payload?.workspace as any;
  const activeWs = ws?.workspace || ws?.project || null;
  const cwd = activeWs?.cwd || "";
  if (cwd) store.init(cwd);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onCommanderFunctionKey, true);
  paneResizeObserver?.disconnect();
  paneResizeObserver = null;
  if (toastTimer) clearTimeout(toastTimer);
});
</script>

<style scoped>
.workspace-pane__body--files {
  container: files-pane / inline-size;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  outline: none;
}

.file-manager__upload-status {
  padding: 4px 8px;
}

.file-manager__body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.file-manager__body > :deep(.fm-splitpanes) {
  flex: 1 1 auto;
  min-height: 0;
}

.file-manager__mobile-views {
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  padding: 5px 8px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.file-manager__mobile-views button {
  flex: 1 0 auto;
  min-height: 36px;
  padding: 5px 12px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  touch-action: manipulation;
}

.file-manager__mobile-views button:disabled {
  opacity: 0.45;
  cursor: default;
}

.file-manager__mobile-views .file-manager__mobile-view--active {
  border-color: color-mix(in srgb, var(--accent), transparent 60%);
  background: color-mix(in srgb, var(--accent), transparent 88%);
  color: var(--text);
}

.file-manager__mobile-browser {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.file-manager__mobile-browser > .file-manager__tree {
  height: 100%;
}

.file-manager__mobile-browser > :deep(.file-list),
.file-manager__mobile-browser > :deep(.file-preview),
.file-manager__mobile-browser > :deep(.fm-diff-inline) {
  flex: 1 1 auto;
  min-height: 0;
}

.file-manager__tree {
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 0;
  height: 100%;
}

.file-manager__tree--editor {
  background: color-mix(in srgb, var(--panel), var(--text) 3%);
  border-right: 1px solid color-mix(in srgb, var(--border), transparent 18%);
}

.file-manager__editor-tabs {
  container: file-tabs / inline-size;
  display: flex;
  align-items: stretch;
  height: auto;
  min-height: 32px;
  flex: 0 0 auto;
  min-width: 0;
  overflow: hidden;
  overflow-y: hidden;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}

.file-manager__editor-tabs-scroll {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
}

.file-manager__editor-tab-actions {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 3px;
  padding: 0 6px;
  border-left: 1px solid var(--border);
  background: var(--panel);
}

.file-manager__editor-tab-actions button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 3px 5px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--muted);
  font: inherit;
  font-size: 10px;
  white-space: nowrap;
  cursor: pointer;
}

.file-manager__editor-tab-actions button:disabled {
  opacity: 0.42;
  cursor: default;
}
@container file-tabs (min-width: 801px) {
  .file-manager__editor-tab-actions button svg {
    display: none;
  }
}
@container file-tabs (max-width: 800px) {
  .file-manager__editor-tab-actions button span {
    display: none;
  }
  .file-manager__editor-tab-actions button {
    width: 32px;
    justify-content: center;
  }
}
.file-manager__editor-tab-actions button:not(:disabled):hover {
  background: color-mix(in srgb, var(--text), transparent 90%);
  color: var(--text);
}

.file-manager__editor-tab-actions button:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}

@container file-tabs (max-width: 560px) {
  .file-manager__editor-tab {
    min-height: 40px;
  }

  .file-manager__editor-tab-actions {
    gap: 1px;
    padding: 0 4px;
  }

  .file-manager__editor-tab-actions button {
    min-height: 36px;
    padding: 3px 4px;
    font-size: 10px;
  }
}

@container files-pane (max-width: 680px) {
  .file-manager__editor-tabs {
    min-height: 40px;
  }

  .file-manager__editor-tab {
    min-height: 40px;
  }

  .file-manager__editor-tabs .file-manager__editor-tab-pin,
  .file-manager__editor-tabs .file-manager__editor-tab-close {
    width: 30px;
    height: 30px;
    font-size: 17px;
  }
}

.file-manager__editor-area {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.file-manager__editor-area > :deep(.file-preview),
.file-manager__editor-area > .file-manager__no-preview,
.file-manager__editor-area > :deep(.fm-diff-inline) {
  flex: 1;
  min-height: 0;
}

.file-manager__editor-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
  min-width: 100px;
  max-width: 220px;
  padding: 0 8px 0 11px;
  border: 0;
  border-right: 1px solid color-mix(in srgb, var(--border), transparent 30%);
  border-top: 2px solid transparent;
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  cursor: pointer;
}

.file-manager__editor-tab--active {
  border-top-color: var(--accent);
  background: color-mix(in srgb, var(--panel), var(--text) 4%);
  color: var(--text);
}

.file-manager__editor-tab-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-manager__editor-tab-dirty {
  color: var(--accent);
  font-size: 8px;
}

.file-manager__editor-tab-pin,
.file-manager__editor-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-left: auto;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  appearance: none;
  background: transparent;
  box-shadow: none;
  color: var(--muted);
  font-size: 15px;
  line-height: 1;
  text-align: center;
  cursor: pointer;
}

.file-manager__editor-tab-pin[aria-pressed="true"] {
  color: var(--accent);
}
.file-manager__editor-tab-pin:hover,
.file-manager__editor-tab-close:hover {
  background: color-mix(in srgb, var(--text), transparent 90%);
  color: var(--text);
}

.file-manager__editor-tab-close:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}

.file-manager__no-preview {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--muted);
  font-size: 12px;
}

.file-manager__welcome {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  text-align: center;
}

.file-manager__welcome strong {
  color: var(--text);
  font-size: 15px;
}

/* Splitpanes theme overrides */
:deep(.fm-splitpanes) {
  background: transparent;
}

:deep(.fm-splitpanes > .splitpanes__pane) {
  background: transparent;
  overflow: hidden;
}

:deep(.fm-splitpanes > .splitpanes__splitter) {
  background: var(--border) !important;
  border: 0 !important;
  min-width: 3px;
  min-height: 3px;
}

:deep(.fm-splitpanes > .splitpanes__splitter:hover) {
  background: var(--accent) !important;
}

/* Dialogs */
.fm-dialog-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow-y: auto;
  padding: max(10px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right))
    max(10px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
  box-sizing: border-box;
  z-index: 100;
}

.fm-dialog {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px 20px;
  width: min(420px, 100%);
  min-width: 0;
  max-height: 100%;
  overflow-y: auto;
  box-shadow: var(--shadow);
}

@media (max-height: 560px) {
  .fm-dialog-backdrop {
    align-items: flex-start;
  }
}

.fm-dialog h3 {
  margin: 0 0 12px;
  font-size: 14px;
}

.fm-dialog__input {
  width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  outline: none;
}

.fm-dialog__input:focus {
  border-color: var(--accent);
}

.fm-dialog__text {
  overflow-wrap: anywhere;
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--muted);
}

.fm-dialog__error {
  margin: 8px 0 0;
  font-size: 13px;
  color: var(--danger);
}

.fm-dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}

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

.fm-toast {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--panel, #222);
  border: 1px solid var(--border);
  color: var(--text);
  padding: 8px 16px;
  border-radius: 6px;
  font-size: 12px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  z-index: 9100;
  pointer-events: none;
  opacity: 0.95;
}
</style>
