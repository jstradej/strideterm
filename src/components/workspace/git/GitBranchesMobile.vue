<template>
  <div ref="mobileBody" class="git-branches__mobile-body" :class="{ 'git-branches__mobile-body--split': historySplit }">
    <BranchTreePane
      v-if="mobileView === 'tree' && !compactHistory"
      :key="branchTreeStateKey"
      :tree="branchTree"
      :state-key="branchTreeStateKey"
      :searching="!!search.trim()"
      :loading="branchesLoading"
      :selected-ref="selectedRef"
      :head="branchList.current"
      :busy="!!gitUi.busyAction"
      :is-dirty="isDirty"
      :compact="true"
      :can-create-pr="!!reviewProvider"
      :pr-noun="prNoun"
      @select="onMobileSelectRef"
      @checkout="onCheckout"
      @checkout-remote="onCheckoutRemote"
      @new-from="onNewBranchFrom"
      @rename="onRename"
      @delete="onDeleteLocal"
      @delete-remote="onDeleteRemote"
      @merge="onMergeInto"
      @rebase="onRebaseOnto"
      @create-pr="onCreatePrForBranch"
    />

    <div
      v-else-if="
        historySplit ? !selectedCommitFile : mobileView === 'commits' || (compactHistory && mobileView !== 'diff')
      "
      class="git-branches__commits-pane"
    >
      <div class="git-branches__pane-head">
        <button
          v-if="!compactHistory"
          type="button"
          class="git-branches__mobile-back"
          title="Back to branch tree"
          @click="mobileView = 'tree'"
        >
          ‹
        </button>
        <strong>{{ selectedRef || "Commits" }}</strong>
        <span v-if="loadedCount" class="git-branches__pane-count">{{ loadedCount }}</span>
      </div>
      <GitTreeGraph
        :commits="compactHistory ? filteredHistoryCommits : commits"
        :head="head"
        :refs="refs"
        :selected-hash="selectedHash"
        :loading="graphLoading"
        :pending="graphPending"
        :error="graphError"
        :compact="true"
        :flat="graphFlatMode"
        :history="compactHistory"
        :history-layout="true"
        :range-base="compactHistory ? baseBranch : ''"
        :reach-commits="compactHistory ? commits : undefined"
        @select="onMobileSelectCommit"
        @open="onOpenCommitDialog"
        @contextmenu="onCommitContextMenu"
      />
    </div>

    <div v-if="historySplit || mobileView === 'diff'" class="git-branches__diff-pane git-branches__diff-pane--mobile">
      <div v-if="historySplit && !selectedHash" class="git-branches__placeholder">
        Select a commit to see its files.
      </div>
      <div v-if="!historySplit || selectedHash" class="git-branches__pane-head">
        <button
          v-if="!historySplit || selectedCommitFile"
          type="button"
          class="git-branches__mobile-back"
          title="Back to commits"
          @click="onMobileBackToCommits"
        >
          ‹
        </button>
        <span class="git-branches__commit-hash">{{ shortHashOf(selectedHash) }}</span>
        <span class="git-branches__commit-subject" :title="selectedCommitInfo?.subject || ''">{{
          selectedCommitInfo?.subject || ""
        }}</span>
      </div>
      <div
        v-if="!historySplit || selectedHash"
        class="git-branches__mobile-files"
        :class="{ 'git-branches__mobile-files--only': !selectedCommitFile }"
      >
        <div v-if="commitFilesLoading" class="git-branches__placeholder">
          <Spinner size="sm" label="Loading…" />
        </div>
        <div v-else-if="commitFilesError" class="git-branches__placeholder">{{ commitFilesError }}</div>
        <GitChangeTree
          v-else
          :files="commitFiles"
          :selected-path="selectedCommitFile"
          selected-scope="commit"
          @select="onSelectCommitFile"
          @context-menu="onCommitFileContextMenu"
        />
      </div>
      <div v-if="selectedCommitFile" class="git-branches__commit-diff git-branches__commit-diff--mobile">
        <MonacoDiffPanel
          :payload="commitDiffPayload"
          :loading="commitDiffLoading"
          :initial-inline="mobileDiffInline"
          :popout-title="`${selectedCommitFile} @ ${shortHashOf(selectedHash)}`"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref } from "vue";
import DiffLoadingIndicator from "../../shared/DiffLoadingIndicator.vue";
import BranchTreePane, { type BranchTreeNode } from "./BranchTreePane.vue";
import GitTreeGraph from "./GitTreeGraph.vue";
import GitChangeTree from "./GitChangeTree.vue";
import Spinner from "../../common/Spinner.vue";
import type { GraphCommit } from "./useBranchTree.js";

const MonacoDiffPanel = defineAsyncComponent({
  loader: () => import("../../shared/MonacoDiffPanel.vue"),
  loadingComponent: DiffLoadingIndicator,
  delay: 0,
});

defineProps<{
  historySplit: boolean;
  compactHistory: boolean;
  branchTreeStateKey: string;
  branchTree: BranchTreeNode[];
  search: string;
  branchesLoading: boolean;
  selectedRef: string;
  branchList: { current: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gitUi: Record<string, any>;
  isDirty: boolean;
  reviewProvider: string | null;
  prNoun: string;
  onMobileSelectRef: (ref: string) => void;
  onCheckout: (ref: string) => void;
  onCheckoutRemote: (ref: string) => void;
  onNewBranchFrom: (ref: string) => void;
  onRename: (ref: string) => void;
  onDeleteLocal: (ref: string) => void;
  onDeleteRemote: (ref: string) => void;
  onMergeInto: (ref: string) => void;
  onRebaseOnto: (ref: string) => void;
  onCreatePrForBranch: (ref: string) => void;
  selectedCommitFile: string;
  loadedCount: number;
  filteredHistoryCommits: GraphCommit[];
  commits: GraphCommit[];
  head: string;
  refs: Record<string, string>;
  selectedHash: string;
  graphLoading: boolean;
  graphPending: boolean;
  graphError: string;
  graphFlatMode: boolean;
  baseBranch: string;
  onMobileSelectCommit: (hash: string) => void;
  onOpenCommitDialog: (hash: string) => void;
  onCommitContextMenu: InstanceType<typeof GitTreeGraph>["$props"]["onContextmenu"];
  onMobileBackToCommits: () => void;
  shortHashOf: (hash: string) => string;
  selectedCommitInfo: GraphCommit | null;
  commitFilesLoading: boolean;
  commitFilesError: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commitFiles: any[];
  onSelectCommitFile: (path: string) => void;
  onCommitFileContextMenu: (payload: {
    path: string;
    name: string;
    kind: "file" | "dir";
    x: number;
    y: number;
  }) => void;
  commitDiffPayload: InstanceType<typeof MonacoDiffPanel>["$props"]["payload"];
  commitDiffLoading: boolean;
  mobileDiffInline: boolean;
}>();
const mobileView = defineModel<"tree" | "commits" | "diff">("mobileView", { required: true });

const mobileBody = ref<HTMLElement | null>(null);
// The parent measures this element to choose the diff layout.
defineExpose({ mobileBody });
</script>

<style scoped src="./git-branches-tab.css"></style>

<style scoped>
.git-branches__pane-head .git-branches__commit-subject {
  flex: 1 1 0;
  text-transform: none;
  letter-spacing: 0;
}

.git-branches__mobile-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.git-branches__mobile-body--split {
  flex-direction: row;
  gap: 6px;
}

.git-branches__mobile-body--split > .git-branches__commits-pane,
.git-branches__mobile-body--split > .git-branches__diff-pane {
  flex: 1 1 0;
  min-width: 0;
}

.git-branches__mobile-back {
  background: transparent;
  border: none;
  color: var(--accent);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
}

.git-branches__diff-pane--mobile {
  gap: 4px;
}

.git-branches__mobile-files {
  flex: 0 0 30%;
  min-height: 96px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--panel);
}

.git-branches__mobile-files--only {
  flex: 1 1 auto;
}

.git-branches__mobile-body--split > .git-branches__diff-pane--mobile {
  display: grid;
  grid-template-columns: minmax(160px, 33%) minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
}

.git-branches__mobile-body--split > .git-branches__diff-pane--mobile > .git-branches__pane-head {
  grid-column: 1 / -1;
}

.git-branches__mobile-body--split > .git-branches__diff-pane--mobile > .git-branches__placeholder {
  grid-column: 1 / -1;
  grid-row: 1 / -1;
}

.git-branches__mobile-body--split > .git-branches__diff-pane--mobile > .git-branches__mobile-files {
  min-height: 0;
}

.git-branches__mobile-body--split > .git-branches__diff-pane--mobile > .git-branches__mobile-files--only {
  grid-column: 1 / -1;
}

.git-branches__commit-diff--mobile {
  flex: 1;
  min-height: 0;
}
</style>
