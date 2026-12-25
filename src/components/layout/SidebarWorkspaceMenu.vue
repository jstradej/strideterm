<template>
  <Teleport to="body">
    <div
      v-if="wsMenu"
      :ref="setMenuRef"
      class="context-menu"
      :style="{ position: 'fixed', left: wsMenu.x + 'px', top: wsMenu.y + 'px', zIndex: 9999 }"
      @click.stop
    >
      <button
        v-if="isProviderInboxKind(wsMenu.ws.kind)"
        type="button"
        class="context-menu__item"
        title="Open the New Branch wizard for this connection — pick project / repo / base branch, type a name, and a fresh worktree workspace is created off the chosen base."
        @click="onMenuAction('quick-fix')"
      >
        &#x1FA84; New branch
      </button>
      <button
        v-if="wsMenu.ws.gitAvailable && wsMenu.ws.kind !== 'automation'"
        type="button"
        class="context-menu__item"
        title="Create a git worktree for this repository on a new or existing branch and open it as its own workspace, leaving the main checkout untouched."
        @click="onMenuAction('create-worktree')"
      >
        &#x1F33F; New worktree
      </button>
      <button
        v-if="
          wsMenu.ws.kind !== 'task' &&
          wsMenu.ws.kind !== 'automation' &&
          wsMenu.ws.kind !== 'docker' &&
          wsMenu.ws.kind !== 'group'
        "
        type="button"
        class="context-menu__item"
        title="Spawn a task workspace bound to this project — runs a supervised Worker + Judge AI loop with auto-detected verification commands."
        @click="onMenuAction('create-task')"
      >
        &#x1F916; Create task agent
      </button>
      <button
        v-if="
          !['task', 'automation', 'docker', 'jira', 'jira-board', 'group'].includes(String(wsMenu.ws.kind)) &&
          !isProviderInboxKind(wsMenu.ws.kind)
        "
        type="button"
        class="context-menu__item"
        @click="onMenuAction('create-automation')"
      >
        <AutomationIcon /> Create automation
      </button>
      <button
        v-if="wsMenuHasChildren"
        type="button"
        class="context-menu__item"
        title="Open workspace grid with this workspace in slot 0 and its 3 most-recently-active children filling the remaining slots."
        @click="onMenuAction('open-in-grid')"
      >
        &#x22F6; Open in grid
      </button>
      <button
        v-if="wsMenuIsPrLinked"
        type="button"
        class="context-menu__item"
        title="Unlink this workspace from its pull request. The Review tab disappears and agent tabs stop getting the review MCP bridge and its Git tools. Git itself never needed this — a push will go to this checkout's own branch instead of the PR's source branch. The PR on the server is not touched."
        @click="onMenuAction('detach-review')"
      >
        &#x1F517; Detach from PR review
      </button>
      <template v-if="wsMenuCanGroup">
        <div class="context-menu__divider"></div>
        <button
          v-for="group in wsMenuGroups"
          :key="group.id"
          type="button"
          class="context-menu__item"
          data-role="move-to-group"
          :title="`File this workspace in the group ${group.name}.`"
          @click="onMenuAction('move-to-group', group.id)"
        >
          &#x1F4C1; Move to {{ group.name }}
        </button>
        <button
          type="button"
          class="context-menu__item"
          data-role="move-to-new-group"
          title="Create a group and file this workspace in it."
          @click="onMenuAction('new-group')"
        >
          &#x1F4C1; Move to new group…
        </button>
        <button
          v-if="wsMenuGroupId"
          type="button"
          class="context-menu__item"
          data-role="remove-from-group"
          title="Take this workspace out of its group. It stays in the sidebar."
          @click="onMenuAction('remove-from-group')"
        >
          &#x21A4; Remove from group
        </button>
      </template>
      <div class="context-menu__divider"></div>
      <button
        type="button"
        class="context-menu__item"
        v-if="!store.isRemoteTransport && !isPeerWindow() && wsMenu.ws.kind === 'terminal'"
        title="Save tab names, commands, layout, icon and color as a reusable template."
        @click="onMenuAction('save-template')"
      >
        &#x2606; Save as template
      </button>
      <button
        type="button"
        class="context-menu__item"
        :title="
          wsMenu.ws.kind === 'group'
            ? 'Rename the group and change its icon or colour.'
            : 'Open the workspace editor — rename, change icon/colour, edit notes, manage tabs, and configure multi-repo roots.'
        "
        @click="onMenuAction('edit')"
      >
        &#x270E; Edit
      </button>
      <button
        type="button"
        class="context-menu__item context-menu__item--danger"
        :title="
          wsMenu.ws.kind === 'group'
            ? 'Delete the group. Its workspaces are kept and become ungrouped.'
            : 'Remove this workspace from the sidebar and kill its PTY sessions. Review/quickfix worktrees prompt for cleanup separately.'
        "
        @click="onMenuAction('delete')"
      >
        &#x2715; {{ wsMenu.ws.kind === "group" ? "Delete group" : "Delete" }}
      </button>
      <button
        v-if="wsMenuCanCleanGitHubReview"
        type="button"
        class="context-menu__item context-menu__item--danger"
        @click="onMenuAction('cleanup-github-review')"
      >
        Clean up closed GitHub review
      </button>
      <button
        v-if="closedPrCleanupProvider(wsMenu.ws.kind)"
        type="button"
        class="context-menu__item context-menu__item--danger"
        :disabled="store.isAzureClosedPrCleanupBusy(String(wsMenu.ws.id))"
        :title="`Delete review workspaces for all ${closedPrCleanupWords(wsMenu.ws.kind).closedStates} ${closedPrCleanupProvider(wsMenu.ws.kind)!.label} ${closedPrCleanupProvider(wsMenu.ws.kind)!.prNoun}s. External checkouts and checkouts holding local work are skipped.`"
        @click="onMenuAction('cleanup-closed-prs')"
      >
        <span aria-hidden="true">&#x1F5D1;</span>
        <span>{{
          store.isAzureClosedPrCleanupBusy(String(wsMenu.ws.id))
            ? `Cleaning closed ${closedPrCleanupProvider(wsMenu.ws.kind)!.prNounShort}s…`
            : `Delete closed ${closedPrCleanupProvider(wsMenu.ws.kind)!.prNounShort} workspaces`
        }}</span>
      </button>
      <button
        v-if="wsMenu.ws.kind !== 'group'"
        type="button"
        class="context-menu__item"
        title="Remove only the sidebar entry — leaves files on disk untouched. Use when a regular Delete couldn't finish (locked files, missing directory, manually deleted worktree) so the orphan entry sticks around."
        @click="onMenuAction('force-remove')"
      >
        &#x21A9; Remove from list
      </button>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import type { ComponentPublicInstance } from "vue";
import { isProviderInboxKind } from "../../../electron/shared/review-providers.js";
import type { WorkspaceState } from "../../../electron/shared/types/state.js";
import { useAppStore } from "../../stores/app.js";
import { isPeerWindow } from "../../window-backend.js";
import AutomationIcon from "../common/AutomationIcon.vue";
import { closedPrCleanupProvider, closedPrCleanupWords } from "./useSidebarWorkspaceMenu.js";

defineProps<{
  wsMenu: { x: number; y: number; ws: Record<string, unknown> } | null;
  wsMenuCanCleanGitHubReview: boolean;
  wsMenuHasChildren: boolean;
  wsMenuIsPrLinked: boolean;
  wsMenuCanGroup: boolean;
  wsMenuGroupId: string;
  wsMenuGroups: WorkspaceState[];
  /** The panel owns the menu element: it clamps it to the viewport and dismisses it on an outside click. */
  setMenuRef: (element: Element | ComponentPublicInstance | null) => void;
}>();
const emit = defineEmits<{ menuAction: [action: string, argument?: string] }>();
const store = useAppStore();
const onMenuAction = (action: string, argument?: string) => emit("menuAction", action, argument);
</script>
