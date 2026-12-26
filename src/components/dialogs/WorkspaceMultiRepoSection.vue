<template>
  <div class="multi-repo-section">
    <div class="multi-repo-banner">
      <span>Found {{ childRepoCount }} git repositories inside this directory.</span>
      <button
        type="button"
        class="button button--ghost multi-repo-rescan-btn"
        :disabled="rescanning"
        title="Search this folder for git repositories again, e.g. after cloning another one."
        @click="rescanDirectory"
      >
        {{ rescanning ? "Scanning\u2026" : "Re-scan" }}
      </button>
    </div>
    <p v-if="rescanError" class="multi-repo-hint" style="color: var(--danger, #e53935)">{{ rescanError }}</p>
    <div v-if="canCreatePerRepo" class="multi-repo-modes" role="radiogroup" aria-label="Open the repositories as">
      <label
        class="multi-repo-toggle"
        title="Open the whole folder as one ordinary workspace. The Git pane shows only a repository at the folder itself, if there is one."
      >
        <input
          type="radio"
          name="multi-repo-mode"
          value="single"
          :checked="repoMode === 'single'"
          @change="repoMode = 'single'"
        />
        One workspace for this directory
      </label>
      <label
        class="multi-repo-toggle"
        title="One workspace for the whole folder that treats the selected repositories as a set: the Git pane gets a switcher between them, and new tabs can start in any of them."
      >
        <input
          type="radio"
          name="multi-repo-mode"
          value="multi"
          :checked="repoMode === 'multi'"
          @change="repoMode = 'multi'"
        />
        One multi-repo workspace
      </label>
      <label
        class="multi-repo-toggle"
        title="Create a separate workspace for each selected repository, each with the tabs and settings from this dialog."
      >
        <input
          type="radio"
          name="multi-repo-mode"
          value="per-repo"
          :checked="repoMode === 'per-repo'"
          @change="repoMode = 'per-repo'"
        />
        A separate workspace for each repository
      </label>
    </div>
    <label
      v-else
      class="multi-repo-toggle"
      title="One workspace for the whole folder that treats the selected repositories as a set: the Git pane gets a switcher between them, and new tabs can start in any of them."
    >
      <input
        type="checkbox"
        :checked="enableMultiRepo"
        @change="enableMultiRepo = ($event.target as HTMLInputElement).checked"
      />
      Treat as multi-repo workspace
    </label>
    <template v-if="repoMode === 'per-repo'">
      <div class="multi-repo-list-head">
        <span>{{ perRepoSelection.length }} of {{ childRepoCount }} selected</span>
        <button
          type="button"
          class="button button--ghost multi-repo-rescan-btn"
          title="Select every repository, including those that already have a workspace."
          @click="selectAllPerRepo(true)"
        >
          All
        </button>
        <button
          type="button"
          class="button button--ghost multi-repo-rescan-btn"
          title="Clear the selection."
          @click="selectAllPerRepo(false)"
        >
          None
        </button>
      </div>
      <div class="multi-repo-list">
        <label v-for="repo in cwdProbeResult?.childRepos || []" :key="repo" class="multi-repo-repo-item" :title="repo">
          <input
            type="checkbox"
            :checked="perRepoSelection.includes(repo)"
            @change="togglePerRepo(repo, ($event.target as HTMLInputElement).checked)"
          />
          <span class="repo-name">{{ repoBaseName(repo) }}</span>
          <span
            v-if="existingWorkspaceCwds.has(normalizeCwdKey(repo))"
            class="repo-badge"
            title="This profile already has a workspace for this repository, so it is not selected by default."
            >has a workspace</span
          >
          <span class="repo-path">{{ repo }}</span>
        </label>
      </div>
      <p class="multi-repo-hint">
        Creates one workspace per selected repository, named after its folder, with the tabs and settings above.
        <span v-if="cwdProbeResult?.truncated"> Scan was truncated — some repositories may be missing. </span>
      </p>
    </template>
    <template v-if="enableMultiRepo">
      <label
        v-if="cwdIsGitRepo"
        class="multi-repo-parent-toggle"
        title="The folder itself is a git repository too. Tick to include it in the Git pane's switcher next to the repositories inside it."
      >
        <input
          type="checkbox"
          :checked="includeParentAsRepo"
          @change="includeParentAsRepo = ($event.target as HTMLInputElement).checked"
        />
        Include parent directory as a repository
      </label>
      <details class="disclosure multi-repo-edit">
        <summary title="Choose which repositories the Git pane's switcher offers.">
          Edit list ({{ gitRoots?.length || 0 }} selected)
        </summary>
        <div class="multi-repo-list">
          <label
            v-for="repo in cwdProbeResult?.childRepos || []"
            :key="repo"
            class="multi-repo-repo-item"
            :title="repo"
          >
            <input
              type="checkbox"
              :checked="gitRoots?.includes(repo)"
              @change="
                (e: Event) => {
                  if ((e.target as HTMLInputElement).checked) {
                    gitRoots = [...(gitRoots || []), repo].sort((a, b) =>
                      a.localeCompare(b, undefined, { sensitivity: 'accent' }),
                    );
                  } else {
                    gitRoots = (gitRoots || []).filter((r) => r !== repo);
                  }
                }
              "
            />
            <span class="repo-name">{{ repoBaseName(repo) }}</span>
            <span class="repo-path">{{ repo }}</span>
          </label>
        </div>
      </details>
      <p class="multi-repo-hint">
        The Git pane gets a switcher between the selected repositories, and new tabs can start in any of them.
        <span v-if="cwdProbeResult?.truncated"> Scan was truncated — add more repos manually if missing. </span>
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import type { ProbeResult } from "./workspace-dialog-types.js";

defineProps<{
  childRepoCount: number;
  rescanning: boolean;
  rescanError: string;
  canCreatePerRepo: boolean;
  perRepoSelection: string[];
  cwdProbeResult: ProbeResult | null;
  existingWorkspaceCwds: Set<string>;
  cwdIsGitRepo: boolean | null;
  repoBaseName: (repo: string) => string;
  normalizeCwdKey: (cwd: string) => string;
}>();
const repoMode = defineModel<"single" | "multi" | "per-repo">("repoMode", { required: true });
const enableMultiRepo = defineModel<boolean>("enableMultiRepo", { required: true });
const includeParentAsRepo = defineModel<boolean>("includeParentAsRepo", { required: true });
const gitRoots = defineModel<string[]>("gitRoots");
const emit = defineEmits<{
  rescanDirectory: [];
  selectAllPerRepo: [all: boolean];
  togglePerRepo: [repo: string, checked: boolean];
}>();
const rescanDirectory = () => emit("rescanDirectory");
const selectAllPerRepo = (all: boolean) => emit("selectAllPerRepo", all);
const togglePerRepo = (repo: string, checked: boolean) => emit("togglePerRepo", repo, checked);
</script>

<style scoped>
.multi-repo-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  background: rgba(var(--tint), 0.02);
}
.multi-repo-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 13px;
}
.multi-repo-rescan-btn {
  padding: 2px 8px;
  font-size: 12px;
  opacity: 0.7;
}
.multi-repo-rescan-btn:not(:disabled):hover {
  opacity: 1;
}
.multi-repo-toggle {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}
.multi-repo-modes {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.multi-repo-list-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.multi-repo-list {
  display: flex;
  flex-direction: column;
  max-height: 260px;
  overflow-y: auto;
}
.multi-repo-toggle input[type="checkbox"],
.multi-repo-toggle input[type="radio"],
.multi-repo-repo-item input[type="checkbox"],
.multi-repo-parent-toggle input[type="checkbox"] {
  width: auto;
  flex: none;
  margin: 0;
}
.multi-repo-parent-toggle {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 12px;
  opacity: 0.85;
}
.multi-repo-edit {
  font-size: 12px;
}
.multi-repo-edit summary {
  cursor: pointer;
  color: var(--muted);
  padding: 2px 0;
}
/* The global form rule renders every <label> as a grid and every <label> span as an uppercase caption. */
.multi-repo-repo-item {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  padding: 3px 0 3px 4px;
  cursor: pointer;
  min-width: 0;
}
.multi-repo-repo-item span {
  text-transform: none;
  letter-spacing: normal;
}
.repo-name {
  flex: none;
  font-size: 13px;
  color: var(--text);
  white-space: nowrap;
}
.repo-badge {
  flex: none;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 8px;
  border: 1px solid var(--border);
  color: var(--muted);
  white-space: nowrap;
}
.multi-repo-repo-item .repo-path {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.multi-repo-hint {
  font-size: 11px;
  color: var(--muted);
  line-height: 1.5;
  margin: 0;
}
</style>
