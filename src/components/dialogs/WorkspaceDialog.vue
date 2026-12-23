<template>
  <div class="dialog">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">{{ isCreatingTask ? "Agent Task Runner" : "Workspace" }}</p>
        <h2>
          {{
            isCreatingTask
              ? "Create task workspace"
              : props.templateDraft
                ? "Create workspace from template"
                : workspace
                  ? "Edit workspace"
                  : "Add workspace"
          }}
        </h2>
      </div>
    </div>
    <form class="form" @submit.prevent="handleSubmit">
      <!-- Docker workspaces don't run shells from a cwd and don't probe git,
           so the directory field is just noise. Hide it entirely; defaults to
           empty on submit (see handleSubmit). -->
      <label v-if="!isDocker">
        <span
          >{{
            isProviderInbox
              ? "Review checkout root"
              : isCreatingTask && draft.useWorktree
                ? "Base repository"
                : "Working directory"
          }}{{ isCreatingTask || props.templateDraft ? " *" : "" }}
          <HelpTooltip v-if="cwdHelp" :text="cwdHelp" label="Working directory help"
        /></span>
        <div class="input-with-action">
          <input
            v-model="draft.cwd"
            name="cwd"
            :placeholder="isCreatingTask && draft.useWorktree ? 'Path to git repository root' : cwdPlaceholder"
            :required="isCreatingTask || props.templateDraft"
            data-validation-required="Choose the base repository directory for this task workspace."
            maxlength="500"
            @change="onCwdChange"
          />
          <button v-if="canBrowse" type="button" class="button button--ghost input-with-action__btn" @click="browseCwd">
            Browse
          </button>
        </div>
        <small v-if="browsingHost" class="help-text" data-testid="cwd-host-hint">
          This folder is on {{ hostLabel }}, not on this computer.
        </small>
        <small v-else-if="store.isMobileSession() && !canBrowse" class="help-text" data-testid="cwd-mobile-hint">
          Enter the folder path on the desktop.
        </small>
      </label>
      <label>
        <span>Name</span>
        <input
          v-model="draft.name"
          name="name"
          :required="repoMode !== 'per-repo'"
          data-validation-required="Enter a name for this workspace."
          maxlength="60"
        />
      </label>
      <!-- Badge / accent / notes rarely need editing during creation, so
           they're tucked behind a collapsed disclosure to keep the primary
           fields (cwd, name, task) above the fold. -->
      <details class="appearance-details">
        <summary class="appearance-summary">Appearance & notes</summary>
        <div class="appearance-content">
          <div class="grid">
            <label>
              <span
                >Badge
                <HelpTooltip
                  text="A short label or emoji (up to 4 characters) that marks this workspace in the sidebar."
                  label="Badge help"
              /></span>
              <input v-model="draft.icon" name="icon" maxlength="4" />
              <div class="icon-picker">
                <button
                  v-for="icon in BADGE_ICONS"
                  :key="icon"
                  type="button"
                  class="button button--ghost icon-picker__btn"
                  :title="`Use ${icon} as the badge.`"
                  @click="draft.icon = icon"
                >
                  {{ icon }}
                </button>
              </div>
            </label>
            <label>
              <span
                >Accent <HelpTooltip text="The colour that marks this workspace in the sidebar." label="Accent help"
              /></span>
              <div class="accent-row">
                <input v-model="draft.color" name="color" type="color" class="color-input" />
                <span class="color-preview" :style="{ background: draft.color }"></span>
              </div>
            </label>
          </div>
          <label>
            <span
              >Notes
              <HelpTooltip
                text="A note for yourself about what this workspace is for. strIDEterm only shows it here."
                label="Notes help"
            /></span>
            <textarea
              v-model="draft.notes"
              name="notes"
              rows="3"
              placeholder="What belongs in this workspace?"
              maxlength="500"
            />
          </label>
        </div>
      </details>

      <!-- Docker workspace: no manual panels -->
      <p v-if="isDocker" class="info-box">
        Docker tabs (shells, logs) are created from the Docker manager inside the workspace. No manual tab setup needed.
      </p>

      <!-- Task workspace: task-specific fields -->
      <template v-else-if="isTask">
        <label
          v-if="isCreatingTask"
          class="checkbox-label"
          :class="{ 'checkbox-label--disabled': cwdIsGitRepo === false }"
          :title="
            cwdIsGitRepo === false
              ? 'The selected directory is not a git repository. Initialize with `git init` there to enable this option.'
              : 'Create a git worktree from the base repository so the task agent works on an isolated branch.'
          "
        >
          <input v-model="draft.useWorktree" type="checkbox" :disabled="cwdIsGitRepo === false" />
          <span>Create in git worktree</span>
          <span v-if="cwdIsGitRepo === false" class="field-hint field-hint--inline">(not a git repo)</span>
        </label>

        <label v-if="isCreatingTask && draft.useWorktree">
          <span>Branch name *</span>
          <input
            v-model="draft.worktreeBranch"
            name="worktreeBranch"
            placeholder="e.g. task/add-pagination"
            :required="draft.useWorktree"
            data-validation-required="Enter a branch name for the task worktree."
            maxlength="200"
            pattern="[\-a-zA-Z0-9._\/]+"
            title="Only letters, numbers, dots, hyphens, slashes, or underscores"
          />
          <span class="field-hint"
            >A new branch will be created from the current HEAD. The agent will work in an isolated worktree
            directory.</span
          >
        </label>

        <!-- §14: repo picker when parent workspace is multi-repo -->
        <label v-if="isCreatingTask && draft.useWorktree && parentIsMultiRepo">
          <span>Target repository *</span>
          <CustomSelect
            v-model="draft.repositoryForWorktree"
            placeholder="Select a repository…"
            :options="repositoryForWorktreeOptions"
          />
          <span class="field-hint">The worktree will be created inside the selected repository directory.</span>
        </label>

        <label title="This text is written to TASK.md and sent as the initial prompt to the Worker agent.">
          <span>Task assignment</span>
          <textarea
            v-model="draft.task.description"
            rows="4"
            placeholder="Describe the task for the Worker agent"
            :maxlength="TASK_BRIEF_MAX_CHARS"
          />
          <span class="field-hint">{{ TASK_BRIEF_HINT }}</span>
          <span
            class="field-hint field-counter"
            :class="{ 'field-counter--near-limit': taskDescriptionLength > TASK_BRIEF_MAX_CHARS * 0.9 }"
          >
            {{ formatBriefCounter(taskDescriptionLength) }}
          </span>
        </label>
        <div class="grid">
          <label>
            <span>Max rounds</span>
            <input v-model.number="draft.task.maxRounds" type="number" min="1" max="100" />
          </label>
        </div>
        <!-- Worker agent configuration -->
        <AgentProviderConfig
          v-model:provider="draft.workerProvider"
          v-model:panel-command="workerPanel.command"
          v-model:command-override="draft.workerCommandOverride"
          role="worker"
          :provider-options="providerOptions"
        />

        <!-- Judge agent configuration -->
        <AgentProviderConfig
          v-model:provider="draft.judgeProvider"
          v-model:panel-command="judgePanel.command"
          v-model:command-override="draft.judgeCommandOverride"
          role="judge"
          :provider-options="providerOptions"
        />

        <label
          v-if="showJiraMcpOption"
          class="internal-mcp-option"
          title="Controls Jira tools for agent sessions started in this workspace."
        >
          <input
            v-model="draft.jiraMcpEnabled"
            type="checkbox"
            data-testid="jira-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow Jira MCP for agents
          <span class="internal-mcp-hint">
            Lets supported agents use enabled Jira connections in this profile from this workspace.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-else
              >Applies to new agent sessions. Restart existing agent tabs after changing this setting.</template
            >
          </span>
        </label>
        <template v-if="showRepositoryMcpOptions">
          <label
            v-for="option in repositoryMcpOptions"
            :key="option.flag"
            class="internal-mcp-option"
            :title="option.title"
          >
            <input
              v-model="draft[option.flag]"
              type="checkbox"
              :data-testid="option.testId"
              :disabled="internalMcpLocked && draft[option.flag] !== true"
            />
            {{ option.label }}
            <span class="internal-mcp-hint">
              {{ option.hint }}
              {{ internalMcpLocked ? REPOSITORY_MCP_REMOTE_HINT : REPOSITORY_MCP_APPLY_HINT }}
            </span>
          </label>
        </template>

        <WorkspaceSandboxSection
          v-if="isCreatingTask"
          v-model:enabled="taskIsolated"
          task
          :forced="parentIsolated"
          :locked="internalMcpLocked"
          :workspace-path="draft.cwd"
          @update:workspace-path="draft.cwd = $event"
        />

        <p v-if="isCreatingTask && !claudeAvailable && workerNeedsClaudeWarning" class="warning-box">
          Claude Code CLI (claude) was not found on your PATH. The selected provider requires it.
        </p>

        <p v-if="isCreatingTask && draft.useWorktree" class="info-box">
          The agent will work in <code>{{ worktreePreviewPath }}</code>. Control files, git commits, and all changes
          stay isolated in this worktree.
        </p>
        <p v-else class="info-box">
          Control files are managed automatically. Refine the Task brief or Judge instructions any time from the
          Dashboard's Assignment tab.
        </p>
      </template>

      <!-- Terminal / Azure workspace: panel editor -->
      <template v-else>
        <p v-if="isProviderInbox" class="info-box">
          This workspace is the {{ providerInfo?.label }} parent. Its checkout root is used for managed review
          checkouts, and these tabs are copied into each new review subworkspace.
        </p>
        <label
          v-if="showInternalMcpOption"
          class="internal-mcp-option"
          :title="
            isProviderInbox
              ? 'Sets the default for newly created New Branch and manual PR workspaces. Existing workspaces keep their own setting. Restart open agent sessions after changing it.'
              : 'Controls whether agents in this workspace can access strIDEterm task tools. Restart open agent sessions after changing it.'
          "
        >
          <input
            v-model="draft.internalMcpEnabled"
            type="checkbox"
            data-testid="internal-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow internal MCP for agents
          <span class="internal-mcp-hint">
            Lets directly launched local Claude Code, Codex, GitHub Copilot or OpenCode agents create and monitor tasks
            or companion reviews in strIDEterm.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-if="isProviderInbox">
              Applies to new workspaces created with New Branch or opened manually for a PR. Existing workspaces keep
              their own setting.
            </template>
            <template v-else
              >Applies to agent sessions started after saving. Restart open agent sessions to apply changes.</template
            >
          </span>
        </label>
        <label
          v-if="showInternalMcpOption"
          class="internal-mcp-option"
          :title="
            isProviderInbox
              ? 'Sets the default for newly created New Branch and manual PR workspaces. Existing workspaces keep their own setting. Restart open agent sessions after changing it.'
              : 'Controls whether agents in this workspace can run commands and transfer files on your saved Built-in SSH hosts. Restart open agent sessions after changing it.'
          "
        >
          <input
            v-model="draft.sshMcpEnabled"
            type="checkbox"
            data-testid="ssh-tools-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow SSH tools for agents
          <span class="internal-mcp-hint">
            Lets directly launched local Claude Code or Codex agents list your saved Built-in SSH hosts, run commands on
            them and upload or download files between them and this workspace's folders, with each host's saved sign-in.
            Shell, WSL, SSH and custom-launcher tabs are not affected, and hosts using System SSH or WSL are not
            offered. To enable it for one tab only, use "SSH tools for this tab" in Edit tab instead.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-if="isProviderInbox">
              Applies to new workspaces created with New Branch or opened manually for a PR. Existing workspaces keep
              their own setting.
            </template>
            <template v-else
              >Applies to agent sessions started after saving. Restart open agent sessions to apply changes.</template
            >
          </span>
        </label>
        <label
          v-if="showJiraMcpOption"
          class="internal-mcp-option"
          :title="
            internalMcpLocked
              ? 'Jira MCP can be enabled in the desktop app.'
              : 'Controls Jira tools for agent sessions started in this workspace.'
          "
        >
          <input
            v-model="draft.jiraMcpEnabled"
            type="checkbox"
            data-testid="jira-mcp-checkbox"
            :disabled="internalMcpLocked"
          />
          Allow Jira MCP for agents
          <span class="internal-mcp-hint">
            Lets supported agents use enabled Jira connections in this profile from this workspace.
            <template v-if="internalMcpLocked"> Desktop only — change it in the desktop app.</template>
            <template v-else>Applies to agent sessions started after saving.</template>
          </span>
        </label>
        <template v-if="showRepositoryMcpOptions">
          <label
            v-for="option in repositoryMcpOptions"
            :key="option.flag"
            class="internal-mcp-option"
            :title="option.title"
          >
            <input
              v-model="draft[option.flag]"
              type="checkbox"
              :data-testid="option.testId"
              :disabled="internalMcpLocked && draft[option.flag] !== true"
            />
            {{ option.label }}
            <span class="internal-mcp-hint">
              {{ option.hint }}
              {{ internalMcpLocked ? REPOSITORY_MCP_REMOTE_HINT : REPOSITORY_MCP_APPLY_HINT }}
            </span>
          </label>
        </template>
        <WorkspaceSandboxSection
          v-if="showSandboxOption"
          v-model:enabled="draft.sandboxEnabled"
          v-model:keychain-read="draft.sandboxKeychainRead"
          v-model:host-commands="draft.sandboxHostCommands"
          :workspace-id="(props.workspace as { id?: string } | null)?.id"
          :locked="internalMcpLocked"
          :workspace-path="draft.cwd"
          @update:workspace-path="draft.cwd = $event"
        />
        <PanelEditor
          v-model:panels="draft.panels"
          :tab-templates="tabTemplates"
          :heading="isProviderInbox ? 'Review workspace tabs' : 'Terminal tabs'"
          :allow-ssh="!isProviderInbox"
        />
        <section v-if="isProviderInbox" class="review-agent-preparation" data-testid="review-agent-preparation">
          <h3>
            <button
              type="button"
              class="review-agent-preparation__toggle"
              data-testid="review-agent-preparation-toggle"
              :aria-expanded="preparationExpanded"
              @click="preparationExpanded = !preparationExpanded"
            >
              <span
                :class="['disclosure-chevron', preparationExpanded && 'disclosure-chevron--open']"
                aria-hidden="true"
              />
              Prepare an agent for review checkouts
            </button>
          </h3>
          <template v-if="preparationExpanded">
            <p class="field-hint">
              Prepare the selected agent for future PR and New Branch workspaces. Confirm any trust prompt in the
              temporary terminal.
            </p>
            <label
              :title="`Choose the ${providerInfo?.label} connection used to discover and prepare review repositories.`"
            >
              <span>Connection</span>
              <CustomSelect
                v-model="preparationConnectionId"
                placeholder="Select a connection…"
                :disabled="preparationLoading || submitting"
                :options="preparationConnectionOptions"
              />
            </label>
            <label
              v-if="providerInfo?.capabilities.hasProjectLevel"
              :title="`Choose the ${providerInfo?.label} project whose repositories you want to prepare.`"
            >
              <span>Project</span>
              <CustomSelect
                v-model="preparationProjectName"
                placeholder="Select a project…"
                :disabled="preparationLoading || submitting"
                :options="preparationProjectOptions"
                @change="loadPreparationRepositories"
              />
            </label>
            <div class="review-agent-repositories">
              <div class="review-agent-repositories__heading">
                <span title="Select which repositories should get a temporary agent setup terminal.">Repositories</span>
                <button
                  type="button"
                  class="button button--ghost"
                  :disabled="!preparationRepositories.length || preparationLoading"
                  :title="
                    selectedPreparationRepositoryKeys.length === preparationRepositories.length
                      ? 'Clear the repository selection.'
                      : 'Select every repository listed here.'
                  "
                  @click="toggleAllPreparationRepositories"
                >
                  {{
                    selectedPreparationRepositoryKeys.length === preparationRepositories.length
                      ? "Clear all"
                      : "Select all"
                  }}
                </button>
              </div>
              <input
                v-if="preparationServerSearch"
                v-model="preparationSearch"
                type="search"
                placeholder="Search projects…"
                aria-label="Search projects"
                autocomplete="off"
                data-testid="preparation-repo-search"
                :disabled="preparationLoading || submitting"
                @input="schedulePreparationSearch"
              />
              <p v-if="preparationPartial" class="field-hint" data-testid="preparation-repos-partial">
                The project list is incomplete. Type in the search box to find the project.
              </p>
              <label
                v-for="repository in preparationRepositories"
                :key="repository.key"
                class="review-agent-repository"
                :title="`Prepare a trust setup terminal for ${repository.label}.`"
              >
                <input
                  v-model="selectedPreparationRepositoryKeys"
                  type="checkbox"
                  :value="repository.key"
                  :disabled="preparationLoading || submitting"
                />
                <span>{{ repository.label }}</span>
              </label>
            </div>
            <label
              title="Choose an agent tab configured above. Its saved command runs unchanged at the stable cached repository root used by future PR worktrees. If the agent stores trust at this repository root, confirming it here can apply to future worktrees."
            >
              <span>Agent tab</span>
              <CustomSelect
                v-model="preparationPanelId"
                placeholder="Select an agent tab…"
                :disabled="preparationLoading || submitting"
                :options="preparationPanelOptions"
              />
            </label>
            <p v-if="preparationLoading" class="field-hint">Loading repositories…</p>
            <p v-if="preparationError" class="dialog__error" role="alert">{{ preparationError }}</p>
            <button
              type="button"
              class="button button--ghost"
              data-testid="prepare-review-agent"
              title="Save this workspace, then open temporary setup terminals for the selected repositories, one at a time. Confirm any trust prompt yourself. No additional workspace is added."
              :disabled="!canPrepareAgent || submitting || preparationLoading"
              @click="prepareReviewAgent"
            >
              Save and prepare agent
            </button>
          </template>
        </section>
      </template>

      <!-- Detach review link — workspace is linked to a PR / MR review -->
      <div v-if="canDetachReview" class="review-link-section">
        <div class="review-link-banner">
          <strong>Linked to PR review</strong>
          <span class="review-link-banner__detail">{{ reviewLinkLabel }}</span>
        </div>
        <p class="review-link-hint">
          Detaching makes this a normal workspace — git operations like Rebase, Merge, Push, and Force push become
          available again. The PR data on the server is not touched. Click "Save workspace" to apply.
        </p>
        <button type="button" class="button button--ghost button--danger" @click="detachReview">
          Detach from PR review
        </button>
      </div>

      <!-- Multi-repo detection banner (non-task, non-review, non-nested workspaces) -->
      <div v-if="showMultiRepoSection" class="multi-repo-section">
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
            <label
              v-for="repo in cwdProbeResult?.childRepos || []"
              :key="repo"
              class="multi-repo-repo-item"
              :title="repo"
            >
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
          <details class="multi-repo-edit">
            <summary title="Choose which repositories the Git pane's switcher offers.">
              Edit list ({{ draft.gitRoots?.length || 0 }} selected)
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
                  :checked="draft.gitRoots?.includes(repo)"
                  @change="
                    (e: Event) => {
                      if ((e.target as HTMLInputElement).checked) {
                        draft.gitRoots = [...(draft.gitRoots || []), repo].sort((a, b) =>
                          a.localeCompare(b, undefined, { sensitivity: 'accent' }),
                        );
                      } else {
                        draft.gitRoots = (draft.gitRoots || []).filter((r) => r !== repo);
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

      <div v-if="errorMessage" class="dialog__error" role="alert">
        <span class="dialog__error-icon" aria-hidden="true">⚠</span>
        <span class="dialog__error-text">{{ errorMessage }}</span>
      </div>

      <footer class="dialog__footer">
        <button type="button" class="button button--ghost" :disabled="submitting" @click="emit('cancel')">
          Cancel
        </button>
        <button
          type="submit"
          class="button"
          :disabled="!canSubmit || submitting || (repoMode === 'per-repo' && perRepoSelection.length === 0)"
        >
          {{
            submitting
              ? "Creating\u2026"
              : repoMode === "per-repo"
                ? `Create ${perRepoSelection.length} workspace${perRepoSelection.length === 1 ? "" : "s"}`
                : isCreatingTask
                  ? "Create workspace"
                  : "Save workspace"
          }}
        </button>
      </footer>
    </form>
  </div>
</template>

<script setup lang="ts">
import { reactive, computed, inject, ref, watch, onMounted, onBeforeUnmount, useAttrs } from "vue";
import { apiKey } from "../../types/keys.js";
import type { Transport } from "../../transport.js";
import type { StartReviewAgentPreparation } from "../../../electron/backend/ipc-schemas.js";
import { cloneWorkspace, createEmptyWorkspace } from "../../workspace-state.js";
import { APP_CONFIG } from "../../../config/app-config.js";
import { safeColor } from "../../app/helpers.js";
import { TASK_BRIEF_MAX_CHARS, TASK_BRIEF_HINT, formatBriefCounter } from "../../app/task-brief.js";
import { useAppStore } from "../../stores/app.js";
import { useNotificationStore } from "../../stores/notifications.js";
import { useDirectoryPicker } from "../../composables/useDirectoryPicker.js";
import { rlog } from "../../lib/renderer-log.js";
import { BADGE_ICONS } from "../../lib/badge-icons.js";
import HelpTooltip from "../common/HelpTooltip.vue";
import { PROVIDER_CHOICES, type ProviderConfig } from "../../lib/agent-providers.js";
import {
  REVIEW_PROVIDERS,
  assertNever,
  isProviderInboxKind,
  providerFromWorkspaceKind,
  reviewProviderInfo,
  type ReviewProviderId,
} from "../../../electron/shared/review-providers.js";
import PanelEditor from "./PanelEditor.vue";
import WorkspaceSandboxSection from "./WorkspaceSandboxSection.vue";
import {
  cloneSandboxHostCommands,
  isBlankSandboxHostCommand,
  type SandboxHostCommand,
} from "../../../electron/shared/sandbox.js";
import CustomSelect from "../common/CustomSelect.vue";
import AgentProviderConfig from "./AgentProviderConfig.vue";
import { parseAgentCommand } from "../../../electron/shared/agent-ssh.js";
import type { PanelLaunch } from "../../../electron/shared/types/state.js";

defineOptions({ inheritAttrs: false });

interface TaskConfig {
  description?: string;
  maxRounds?: number;
  workerPanelId?: string;
  judgePanelId?: string;
}

interface PanelEntry {
  id: string;
  title: string;
  command: string;
  shell: boolean;
  startup: string;
  launch?: PanelLaunch | null;
  cwd?: string;
}

interface GitRootEntry {
  childRepos?: string[];
  truncated?: boolean;
}

type ReviewAgentPreparationSelection = StartReviewAgentPreparation extends infer Request
  ? Request extends object
    ? Omit<Request, "parentWorkspaceId" | "idempotencyKey">
    : never
  : never;

interface PreparationConnection {
  id: string;
  label?: string;
  enabled?: boolean;
  profileId?: string;
}

interface WorkspaceDraft {
  id: string;
  name: string;
  icon: string;
  color: string;
  kind: string;
  source: string;
  pluginId: string;
  cwd: string;
  notes: string;
  activePanelId: string;
  panels: PanelEntry[];
  // task-specific
  useWorktree?: boolean;
  worktreeBranch?: string;
  repositoryForWorktree?: string;
  task: TaskConfig;
  workerProvider: ProviderConfig;
  judgeProvider: ProviderConfig;
  workerCommandOverride: boolean;
  judgeCommandOverride: boolean;
  // internal MCP and SSH tools opt-ins (workspace level, desktop-only to change)
  internalMcpEnabled?: boolean;
  sshMcpEnabled?: boolean;
  // Jira issue access is a separate per-workspace grant.
  jiraMcpEnabled?: boolean;
  // GitHub read and write access for agents is another one.
  githubMcpEnabled?: boolean;
  gitlabMcpEnabled?: boolean;
  giteaMcpEnabled?: boolean;
  // Agent isolation (workspace level, desktop-only to change). Its destination rules are not part of the draft:
  // they change through their own handlers, and a saved copy never writes them.
  sandboxEnabled?: boolean;
  sandboxKeychainRead?: boolean;
  sandboxHostCommands?: SandboxHostCommand[];
  sandboxAllowedDomains?: string[];
  sandboxBlockedDomains?: string[];
  // multi-repo
  gitRoots?: string[];
  // review workspace
  review?: { prKey?: string };
  // parent workspace reference (set during submit for task workspaces)
  parentWorkspaceId?: string;
  // index for dynamic property access in backward-compat code
  [key: string]: unknown;
}

interface TabTemplate {
  title: string;
  command: string;
  icon?: string;
}

interface Props {
  workspace?: Record<string, unknown> | null;
  tabTemplates?: TabTemplate[];
  creating?: boolean;
  templateDraft?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  workspace: null,
  creating: false,
  templateDraft: false,
});

// Intentionally NOT declaring "submit" in defineEmits — Vue strips declared
// events from $attrs, which would make attrs.onSubmit undefined and silently
// swallow any rejection from the parent's async submit handler. Treating
// onSubmit as a regular callback prop via useAttrs lets us await + catch.
const emit = defineEmits<{
  cancel: [];
}>();
const attrs = useAttrs();

const api = inject<Transport>(apiKey);
const { canBrowse, browsingHost, hostLabel, pickDirectory } = useDirectoryPicker(api);

const cwdPlaceholder = APP_CONFIG.ui.defaultProjectCwdPlaceholder;

// Build a mutable reactive draft
const rawDraft = (props.workspace ? cloneWorkspace(props.workspace) : createEmptyWorkspace()) as WorkspaceDraft;
rawDraft.color = safeColor(rawDraft.color);
// A task marker is a backend safety boundary, so an ordinary workspace must
// never acquire one merely because it passed through this shared dialog.
if ((rawDraft.kind === "task" || props.creating) && !rawDraft.task) {
  rawDraft.task = { description: "", maxRounds: 10 };
}
if (!rawDraft.workerProvider) rawDraft.workerProvider = { providerId: "claude", model: "sonnet" };
if (!rawDraft.judgeProvider) rawDraft.judgeProvider = { providerId: "claude", model: "opus" };
// Backward compat with old workspaces: ensure skipPermissions default
if (rawDraft.kind === "task" || props.creating) {
  for (const key of ["workerProvider", "judgeProvider"] as const) {
    const provider = rawDraft[key];
    if (provider.skipPermissions === undefined) {
      const p = PROVIDER_CHOICES.find((c) => c.id === provider.providerId);
      provider.skipPermissions = p?.defaultSkipPermissions ?? false;
    }
  }
}
if (rawDraft.workerCommandOverride === undefined) rawDraft.workerCommandOverride = false;
if (rawDraft.judgeCommandOverride === undefined) rawDraft.judgeCommandOverride = false;
if (!("gitRoots" in rawDraft)) rawDraft.gitRoots = [];
if (!("repositoryForWorktree" in rawDraft)) rawDraft.repositoryForWorktree = "";
// Task workspaces never carry the grants; everything else defaults to off.
if (rawDraft.kind === "task") {
  delete rawDraft.internalMcpEnabled;
  delete rawDraft.sshMcpEnabled;
} else {
  rawDraft.internalMcpEnabled = rawDraft.internalMcpEnabled === true;
  rawDraft.sshMcpEnabled = rawDraft.sshMcpEnabled === true;
}
if (rawDraft.kind === "docker" || isProviderInboxKind(rawDraft.kind)) {
  delete rawDraft.jiraMcpEnabled;
  delete rawDraft.githubMcpEnabled;
  delete rawDraft.giteaMcpEnabled;
  delete rawDraft.gitlabMcpEnabled;
} else {
  rawDraft.jiraMcpEnabled = rawDraft.jiraMcpEnabled === true;
  rawDraft.githubMcpEnabled = rawDraft.githubMcpEnabled === true;
  rawDraft.gitlabMcpEnabled = rawDraft.gitlabMcpEnabled === true;
  rawDraft.giteaMcpEnabled = rawDraft.giteaMcpEnabled === true;
}
delete rawDraft.sandboxAllowedDomains;
delete rawDraft.sandboxBlockedDomains;
if (rawDraft.kind === "docker") {
  delete rawDraft.sandboxEnabled;
  delete rawDraft.sandboxKeychainRead;
  delete rawDraft.sandboxHostCommands;
} else {
  rawDraft.sandboxEnabled = rawDraft.sandboxEnabled === true;
  rawDraft.sandboxKeychainRead = rawDraft.sandboxKeychainRead === true;
  rawDraft.sandboxHostCommands = cloneSandboxHostCommands(rawDraft.sandboxHostCommands);
}
const draft = reactive(rawDraft);

const store = useAppStore();
// A new workspace starts from the desktop's default for isolation. A remote client never applies it: the
// runtime starts what a remote client creates off, whatever this box says.
if (
  (!props.workspace || props.templateDraft) &&
  !props.creating &&
  rawDraft.kind !== "docker" &&
  !store.isRemoteTransport &&
  store.payload?.appState?.settings?.isolateNewWorkspaces === true
) {
  draft.sandboxEnabled = true;
}

const preparationConnections = computed(() => {
  const provider = providerFromWorkspaceKind(draft.kind);
  if (!provider) return [];
  const integrations = store.payload?.appState?.settings?.integrations as
    Record<string, { connections?: PreparationConnection[] }> | undefined;
  const key = REVIEW_PROVIDERS[provider].settingsKey;
  const activeProfileId = String(draft.profileId || store.myActiveProfileId || "default");
  return (integrations?.[key]?.connections || []).filter(
    (connection) => connection.enabled !== false && String(connection.profileId || "default") === activeProfileId,
  );
});
const preparationPanels = computed(() =>
  (draft.panels || []).filter((panel) => !panel.launch && !!parseAgentCommand(panel.command)),
);
const preparationConnectionOptions = computed(() =>
  preparationConnections.value.map((connection) => ({
    value: connection.id,
    label: connection.label || connection.id,
  })),
);
const preparationProjectOptions = computed(() =>
  preparationProjects.value.map((project) => ({ value: project.name, label: project.name })),
);
const preparationPanelOptions = computed(() =>
  preparationPanels.value.map((panel) => ({ value: panel.id, label: panel.title || panel.command })),
);
const preparationConnectionId = ref("");
const preparationProjectName = ref("");
const selectedPreparationRepositoryKeys = ref<string[]>([]);
const preparationPanelId = ref("");
const preparationProjects = ref<{ name: string }[]>([]);
const preparationRepositories = ref<PreparationRepository[]>([]);
// GitLab: only the first pages of the project list are read; the server searches the rest.
const preparationSearch = ref("");
const preparationPartial = ref(false);
const preparationLoading = ref(false);
const preparationError = ref("");
const preparationExpanded = ref(false);
let preparationLoadGeneration = 0;
const canPrepareAgent = computed(
  () =>
    preparationConnections.value.some((connection) => connection.id === preparationConnectionId.value) &&
    (!providerInfo.value?.capabilities.hasProjectLevel || !!preparationProjectName.value) &&
    selectedPreparationRepositoryKeys.value.length > 0 &&
    selectedPreparationRepositoryKeys.value.every((key) =>
      preparationRepositories.value.some((repository) => repository.key === key),
    ) &&
    preparationPanels.value.some((panel) => panel.id === preparationPanelId.value) &&
    typeof attrs.onPrepareAgent === "function",
);

watch(
  preparationConnections,
  (connections) => {
    if (!connections.some((connection) => connection.id === preparationConnectionId.value)) {
      preparationConnectionId.value = connections.length === 1 ? connections[0].id : "";
      preparationProjectName.value = "";
      preparationProjects.value = [];
      preparationRepositories.value = [];
    }
  },
  { immediate: true },
);
watch(
  preparationPanels,
  (panels) => {
    if (!panels.some((panel) => panel.id === preparationPanelId.value)) {
      preparationPanelId.value = panels.length === 1 ? panels[0].id : "";
    }
  },
  { immediate: true },
);
watch(preparationConnectionId, () => {
  if (preparationExpanded.value) void loadPreparationProjects();
});
watch(preparationExpanded, (expanded) => {
  if (expanded) void loadPreparationProjects();
});

const isDocker = computed(() => draft.kind === "docker");
const isProviderInbox = computed(() => isProviderInboxKind(draft.kind));
const providerInfo = computed(() => {
  const id = providerFromWorkspaceKind(draft.kind);
  return id ? REVIEW_PROVIDERS[id] : null;
});
// GitLab lists can be huge: its project picker asks the server to search instead of filtering locally.
const preparationServerSearch = computed(() => providerInfo.value?.capabilities.hasServerRepoSearch === true);
const isTask = computed(() => draft.kind === "task");
const isCreatingTask = computed(() => isTask.value && props.creating);
const showInternalMcpOption = computed(() => !isTask.value && !isDocker.value);
const showSandboxOption = computed(() => !isTask.value && !isDocker.value);
const repositoryMcpOptions = computed(() =>
  (
    [
      {
        flag: "githubMcpEnabled",
        testId: "github-mcp-checkbox",
        label: "Allow GitHub MCP for agents (read and write)",
        title:
          "Agents in this workspace can read AND write GitHub through the strIDEterm MCP, with the account of this profile's GitHub connections, without asking you.",
        hint: "Lets supported agents search and read issues, pull requests and workflow runs, and also create and edit issues, comment, open and merge pull requests, run workflows and start development in any repository the connection can reach, using the connection's account and without asking you first. Enable it only for work you trust the agent with.",
      },
      {
        flag: "gitlabMcpEnabled",
        testId: "gitlab-mcp-checkbox",
        label: "Allow GitLab MCP for agents (read and write)",
        title: "Agents in this workspace can read and write GitLab with this profile's connections without asking you.",
        hint: "Lets supported agents read merge requests, pipelines and job logs, create or merge requests, and retry or cancel jobs using this profile’s GitLab connections, without asking you first.",
      },
      {
        flag: "giteaMcpEnabled",
        testId: "gitea-mcp-checkbox",
        label: "Allow Gitea MCP for agents (read and write)",
        title: "Agents in this workspace can read and write Gitea with this profile's connections without asking you.",
        hint: "Lets supported agents read and edit issues, review and merge pull requests and run workflows using this profile’s Gitea connections.",
      },
    ] as const
  ).filter((option) => option.flag !== "giteaMcpEnabled" || !store.isRemoteTransport),
);
const REPOSITORY_MCP_APPLY_HINT =
  "Turning it on applies to agent tabs started after saving. Changing it disconnects strIDEterm tools in open agent tabs until they are restarted.";
const REPOSITORY_MCP_REMOTE_HINT = "On a remote device you can turn this off, but only the desktop app can turn it on.";
const showJiraMcpOption = computed(() => !isDocker.value && !isProviderInbox.value && !draft.quickfix);
const showRepositoryMcpOptions = computed(() => !isDocker.value && !isProviderInbox.value);
const internalMcpLocked = computed(() => store.isRemoteTransport);
const taskDescriptionLength = computed(() => (draft.task?.description || "").length);

const submitting = ref(false);
// Inline error surface — shown as a banner above the footer when the parent
// onSubmit handler rejects (e.g. backend git error). Cleared on each submit
// attempt so stale errors don't linger after the user corrects the input.
const errorMessage = ref("");

// Git-repo probe result for the current cwd. null = unknown (still loading
// or API unavailable), true = git repo, false = plain directory. Used to
// gate the "Create in git worktree" checkbox so the user can't pick an
// impossible path that would fail at submit time.
const cwdIsGitRepo = ref<boolean | null>(null);
interface ProbeResult {
  isGitRepo?: boolean;
  childRepos?: string[];
  truncated?: boolean;
  prKey?: string;
  [key: string]: unknown;
}
const cwdProbeResult = ref<ProbeResult | null>(null); // { isGitRepo, childRepos, truncated }
const rescanning = ref(false);
const rescanError = ref("");
// Track whether the user has edited the Name field — once they have, we
// stop overwriting it with the auto-filled "{folder} · {branch}" pattern.
const nameAutoGenerated = ref(!(draft.name || "").trim());

function basenameOf(p: string) {
  const trimmed = String(p || "")
    .trim()
    .replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

function buildAutoName() {
  const base = basenameOf(draft.cwd);
  if (!base) return "";
  const branch = (draft.worktreeBranch || "").trim();
  return draft.useWorktree && branch ? `${base} - ${branch}` : base;
}

// Auto-fill Name from cwd basename (+ branch when worktree is on). Stops
// overwriting as soon as the user types something that doesn't match the
// auto-generated pattern — their edit wins.
watch(
  [() => draft.cwd, () => draft.useWorktree, () => draft.worktreeBranch],
  () => {
    if (!isCreatingTask.value || !nameAutoGenerated.value) return;
    const next = buildAutoName();
    if (next) draft.name = next;
  },
  { immediate: true },
);
watch(
  () => draft.name,
  (val) => {
    if (!isCreatingTask.value) return;
    if (!val) {
      nameAutoGenerated.value = true;
      return;
    }
    if (val !== buildAutoName()) nameAutoGenerated.value = false;
  },
);

// Probe whether the cwd is a git repo and detect child repos for multi-root.
// Debounced so typing into the path field doesn't spam the backend.
let gitProbeTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => draft.cwd,
  (cwd) => {
    if (gitProbeTimer) clearTimeout(gitProbeTimer);
    const trimmed = (cwd || "").trim();
    if (!trimmed) {
      cwdIsGitRepo.value = null;
      cwdProbeResult.value = null;
      return;
    }
    // While the probe is in flight treat state as unknown — avoids a
    // frame of "(not a git repo)" when the user is mid-typing a valid path.
    if (isCreatingTask.value) cwdIsGitRepo.value = null;
    gitProbeTimer = setTimeout(async () => {
      if ((draft.cwd || "").trim() !== trimmed) return;
      try {
        const [repoResult, probeResult] = await Promise.all([
          api?.checkIsGitRepo ? api.checkIsGitRepo(trimmed) : null,
          api?.probeDirectory ? api.probeDirectory(trimmed).catch(() => null) : null,
        ]);
        const typedRepoResult = repoResult as { isGitRepo?: boolean } | null;
        const typedProbeResult = probeResult as ProbeResult | null;
        if ((draft.cwd || "").trim() !== trimmed) return;
        if (typedRepoResult !== null) {
          cwdIsGitRepo.value = !!typedRepoResult?.isGitRepo;
          if (isCreatingTask.value && !typedRepoResult?.isGitRepo && draft.useWorktree) {
            draft.useWorktree = false;
          }
        }
        cwdProbeResult.value = typedProbeResult;
      } catch {
        // On probe failure, stay permissive — don't block on a transient error.
        cwdIsGitRepo.value = null;
        cwdProbeResult.value = null;
      }
    }, 350);
  },
  { immediate: true },
);

// Claude availability (cached in payload, re-checked before dialog opens)
const claudeAvailable = computed(() => store.payload?.environment?.claudeAvailable !== false);

// §14: parent workspace lookup for task workspaces
const parentWorkspace = computed(() => {
  if (!isCreatingTask.value) return null;
  const normCwd = (draft.cwd || "")
    .replace(/[\\/]+$/, "")
    .replace(/\\/g, "/")
    .toLowerCase();
  if (!normCwd) return null;
  const activeProfileId = store.myActiveProfileId || "default";
  return (
    (store.filteredWorkspaces || []).find(
      (ws) =>
        ws.kind !== "task" &&
        ws.kind !== "automation" &&
        (ws.profileId || "default") === activeProfileId &&
        (ws.cwd || "")
          .replace(/[\\/]+$/, "")
          .replace(/\\/g, "/")
          .toLowerCase() === normCwd,
    ) || null
  );
});
// Read from the payload, not from `filteredWorkspaces`, whose cache key does not change when isolation does.
const parentIsolated = computed(() => {
  const parentId = parentWorkspace.value?.id;
  if (!parentId) return false;
  return (store.payload?.appState?.workspaces || []).some(
    (workspace) => workspace.id === parentId && workspace.sandboxEnabled === true,
  );
});
// A task starts from its parent's isolation and can only add to it.
const taskIsolated = computed({
  get: () => parentIsolated.value || draft.sandboxEnabled === true,
  set: (value: boolean) => {
    draft.sandboxEnabled = value;
  },
});
const parentIsMultiRepo = computed(
  () => Array.isArray(parentWorkspace.value?.gitRoots) && parentWorkspace.value.gitRoots.length >= 2,
);
const parentGitRoots = computed(() => parentWorkspace.value?.gitRoots || []);

// Multi-repo detection
const childRepoCount = computed(() => cwdProbeResult.value?.childRepos?.length || 0);
// Hide when task workspace (shown differently via parent lookup) or parent is already multi-repo (no nesting)
const showMultiRepoSection = computed(
  () => !isReviewWorkspace.value && !isTask.value && !parentIsMultiRepo.value && childRepoCount.value >= 2,
);
const isReviewWorkspace = computed(() => isProviderInbox.value || !!draft.review?.prKey);
// True for workspaces linked to a specific PR (any provider, any checkout
// mode). Azure parent workspaces (kind === "azure") don't have a prKey, so
// they're correctly excluded.
const canDetachReview = computed(() => !!draft.review?.prKey);
const reviewLinkLabel = computed(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = draft.review as any;
  if (!r) return "";
  const info = reviewProviderInfo(r.provider);
  const provider = info?.label ?? r.provider ?? "";
  const repo = r.repository?.name || "";
  const prId = r.pullRequest?.number || r.pullRequest?.id || "";
  const sigil = info?.prIdPrefix ?? "#";
  const title = r.pullRequest?.title || "";
  const head = [provider, repo].filter(Boolean).join(" ");
  const tail = [prId ? `${info?.prNounShort ?? "PR"} ${sigil}${prId}` : "", title].filter(Boolean).join(" — ");
  return [head, tail].filter(Boolean).join(" · ");
});
function detachReview() {
  // Clear the review marker. Also strip the auto-set notes prefix (Azure /
  // GitHub managed review checkouts add it on creation, and the lifecycle
  // pass treats it as a re-attach hint), so the next backend poll doesn't
  // re-attach the metadata.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (draft as any).review = null;
  if (/^(Azure DevOps|GitHub|GitLab) review workspace for /.test(draft.notes || "")) {
    draft.notes = "";
  }
}
const enableMultiRepo = computed({
  get: () => (draft.gitRoots?.length || 0) >= 2,
  set: (val) => {
    if (val) {
      draft.gitRoots = [...(cwdProbeResult.value?.childRepos || [])].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "accent" }),
      );
    } else {
      draft.gitRoots = [];
    }
  },
});
const includeParentAsRepo = computed({
  get: () => !!(cwdIsGitRepo.value && draft.gitRoots?.includes && draft.gitRoots.includes(draft.cwd)),
  set: (val) => {
    if (!draft.gitRoots) draft.gitRoots = [];
    if (val && !draft.gitRoots.includes(draft.cwd)) {
      draft.gitRoots = [draft.cwd, ...draft.gitRoots].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "accent" }),
      );
    } else if (!val) {
      draft.gitRoots = draft.gitRoots.filter((r) => r !== draft.cwd);
    }
  },
});

const cwdHelp = computed(() => {
  if (isTask.value) return "";
  if (isProviderInbox.value)
    return `The folder under which strIDEterm creates the checkouts for ${providerInfo.value?.prNoun ?? "pull request"} reviews.`;
  return "The folder this workspace works in. New tabs start here unless a tab sets its own folder, and the Git and Files panes show this folder.";
});

function repoBaseName(repo: string): string {
  return repo.split(/[\\/]/).filter(Boolean).at(-1) || repo;
}
function normalizeCwdKey(cwd: string): string {
  return (cwd || "")
    .replace(/[\\/]+$/, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

// Creating one workspace per child repository only makes sense for a new workspace — an edit has one identity.
const isExistingWorkspace = computed(() => {
  const id = (props.workspace as { id?: string } | null)?.id;
  return !!id && (store.payload?.appState?.workspaces || []).some((ws) => ws.id === id);
});
const canCreatePerRepo = computed(() => !isExistingWorkspace.value && !isDocker.value);
const perRepoMode = ref(false);
const perRepoSelection = ref<string[]>([]);
const existingWorkspaceCwds = computed(() => {
  const profileId = String(draft.profileId || store.myActiveProfileId || "default");
  return new Set(
    (store.payload?.appState?.workspaces || [])
      .filter((ws) => ws.kind !== "task" && String(ws.profileId || "default") === profileId)
      .map((ws) => normalizeCwdKey(String(ws.cwd || ""))),
  );
});
function defaultPerRepoSelection(): string[] {
  return (cwdProbeResult.value?.childRepos || []).filter(
    (repo) => !existingWorkspaceCwds.value.has(normalizeCwdKey(repo)),
  );
}
const repoMode = computed<"single" | "multi" | "per-repo">({
  get: () =>
    perRepoMode.value && showMultiRepoSection.value ? "per-repo" : enableMultiRepo.value ? "multi" : "single",
  set: (mode) => {
    perRepoMode.value = mode === "per-repo";
    enableMultiRepo.value = mode === "multi";
    if (mode === "per-repo") perRepoSelection.value = defaultPerRepoSelection();
  },
});
watch(
  () => cwdProbeResult.value?.childRepos,
  () => {
    if (perRepoMode.value) perRepoSelection.value = defaultPerRepoSelection();
  },
);
function togglePerRepo(repo: string, checked: boolean): void {
  const rest = perRepoSelection.value.filter((r) => r !== repo);
  perRepoSelection.value = checked ? [...rest, repo] : rest;
}
function selectAllPerRepo(all: boolean): void {
  perRepoSelection.value = all ? [...(cwdProbeResult.value?.childRepos || [])] : [];
}

// Provider availability — populated asynchronously from checkProviders()
const providerAvailability = ref<Record<string, { available?: boolean }>>({});

onMounted(async () => {
  if (api?.checkProviders) {
    try {
      const result = (await api.checkProviders?.()) as Record<string, { available?: boolean }> | undefined;
      if (result) providerAvailability.value = result;
    } catch (err) {
      rlog("warn", "WorkspaceDialog: checkProviders failed, provider availability may be stale", {
        err: (err as Error)?.message || String(err),
      });
    }
  }
});

const workerNeedsClaudeWarning = computed(() => {
  const pid = draft.workerProvider?.providerId || draft.judgeProvider?.providerId;
  return pid === "claude" || !pid;
});

const providerOptions = computed(() =>
  PROVIDER_CHOICES.map((p) => ({
    value: p.id,
    label: `${p.name}${providerAvailability.value[p.id]?.available === false ? " (not found)" : ""}`,
    disabled: providerAvailability.value[p.id]?.available === false,
  })),
);

const repositoryForWorktreeOptions = computed(() =>
  parentGitRoots.value.map((root: string) => ({
    value: root,
    label: `${root.split(/[\\/]/).filter(Boolean).at(-1)} — ${root}`,
  })),
);

// For task workspaces: direct references to worker/judge panels for editing
const workerPanel = computed(
  () => draft.panels?.find((p) => p.id === draft.task?.workerPanelId) || { command: "claude" },
);
const judgePanel = computed(
  () => draft.panels?.find((p) => p.id === draft.task?.judgePanelId) || { command: "claude" },
);

// --- Worktree branch auto-generation (task creation only) ---
const branchAutoGenerated = ref(true);

function slugifyBranch(text: string) {
  if (!text) return "";
  return (
    "task/" +
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60)
  );
}

watch(
  () => draft.task?.description,
  (desc) => {
    if (!isCreatingTask.value || !draft.useWorktree || !branchAutoGenerated.value) return;
    draft.worktreeBranch = slugifyBranch(desc ?? "");
  },
);
watch(
  () => draft.worktreeBranch,
  (val, oldVal) => {
    if (!isCreatingTask.value) return;
    if (!val && oldVal) {
      branchAutoGenerated.value = true;
      return;
    }
    if (val && val !== slugifyBranch(draft.task?.description || "")) {
      branchAutoGenerated.value = false;
    }
  },
);

const worktreePreviewPath = computed(() => {
  const base = (draft.cwd || "").trim().replace(/[\\/]+$/, "");
  const branch = (draft.worktreeBranch || "branch").replace(/\//g, "-");
  return base ? `${base}/.strideterm/tree/${branch}` : `.strideterm/tree/${branch}`;
});

const canSubmit = computed(() => {
  if (props.templateDraft && !draft.cwd.trim()) return false;
  if (isCreatingTask.value) {
    if (!(draft.cwd || "").trim()) return false;
    if (draft.useWorktree && !(draft.worktreeBranch || "").trim()) return false;
    if (draft.useWorktree && parentIsMultiRepo.value && !draft.repositoryForWorktree) return false;
  }
  if (submitting.value) return false;
  return true;
});

async function browseCwd() {
  const selected = await pickDirectory(draft.cwd || "");
  if (!selected) return;
  draft.cwd = selected;
  if (!draft.name.trim() || draft.name === APP_CONFIG.ui.defaultPanelTitle) {
    const dirName = selected
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop();
    if (dirName) draft.name = dirName;
  }
}

async function rescanDirectory() {
  const trimmed = (draft.cwd || "").trim();
  if (!trimmed || !api?.probeDirectory) return;
  rescanning.value = true;
  rescanError.value = "";
  try {
    cwdProbeResult.value = (await api.probeDirectory(trimmed)) as ProbeResult | null;
  } catch (err) {
    rescanError.value = (err as Error)?.message || "Failed to re-scan directory.";
  } finally {
    rescanning.value = false;
  }
}

function onCwdChange() {
  const value = draft.cwd.trim();
  if (value && !draft.name.trim()) {
    const dirName = value
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop();
    if (dirName) draft.name = dirName;
  }
}

type PreparationRepository = { key: string; label: string; id?: string; owner?: string; repo?: string };

async function listPreparationProjects(
  provider: ReviewProviderId,
  connectionId: string,
): Promise<{ projects?: { id?: string; name: string }[] } | undefined> {
  switch (provider) {
    case "azure-devops":
      return (await api?.azureQuickFixListProjects?.({ connectionId })) as
        { projects?: { id?: string; name: string }[] } | undefined;
    case "github":
    case "gitea":
    case "gitlab":
      throw new Error(`${REVIEW_PROVIDERS[provider].label} has no project level to list.`);
    default:
      return assertNever(provider, "Unhandled review provider");
  }
}

/** One provider's repository list, normalised to the picker's rows (and whether the server cut the list short). */
async function listPreparationRepositories(
  provider: ReviewProviderId,
  connectionId: string,
  projectName: string,
  search = "",
): Promise<{ repositories: PreparationRepository[]; partial: boolean } | undefined> {
  switch (provider) {
    case "azure-devops": {
      const result = (await api?.azureQuickFixListRepositories?.({ connectionId, projectName })) as
        { repositories?: { id?: string; name: string }[] } | undefined;
      return {
        partial: false,
        repositories: (result?.repositories || [])
          .filter((repository) => repository.id !== undefined)
          .map((repository) => ({ key: String(repository.id), id: String(repository.id), label: repository.name })),
      };
    }
    case "gitlab": {
      const result = (await api?.gitlabQuickFixListRepos?.({
        connectionId,
        ...(search ? { search } : {}),
      })) as
        { repositories?: { id?: string | number; name: string; fullName?: string }[]; partial?: boolean } | undefined;
      return {
        partial: result?.partial === true,
        repositories: (result?.repositories || [])
          .filter((repository) => repository.id !== undefined)
          .map((repository) => ({
            key: String(repository.id),
            id: String(repository.id),
            label: repository.fullName || repository.name,
          })),
      };
    }
    case "gitea": {
      const result = (await api?.giteaRequest?.({ operation: "repositories", connectionId })) as
        { repositories?: { fullName: string; name: string; owner: string }[]; partial?: boolean } | undefined;
      return {
        partial: result?.partial === true,
        repositories: (result?.repositories || []).map((repo) => ({
          key: repo.fullName,
          label: repo.fullName,
          owner: repo.owner,
          repo: repo.name,
        })),
      };
    }
    case "github": {
      const result = (await api?.githubQuickFixListRepos?.({ connectionId })) as
        { repositories?: { name: string; fullName?: string; owner?: string }[] } | undefined;
      return {
        partial: false,
        repositories: (result?.repositories || [])
          .filter((repository) => repository.owner && repository.name)
          .map((repository) => ({
            key: `${repository.owner}/${repository.name}`,
            owner: repository.owner,
            repo: repository.name,
            label: repository.fullName || `${repository.owner}/${repository.name}`,
          })),
      };
    }
    default:
      return assertNever(provider, "Unhandled review provider");
  }
}

async function loadPreparationProjects() {
  const generation = ++preparationLoadGeneration;
  const connectionId = preparationConnectionId.value;
  const profileId = String(draft.profileId || store.myActiveProfileId || "default");
  const kind = draft.kind;
  const provider = providerFromWorkspaceKind(kind);
  preparationError.value = "";
  if (provider && REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel) preparationProjectName.value = "";
  selectedPreparationRepositoryKeys.value = [];
  preparationProjects.value = [];
  preparationRepositories.value = [];
  if (!connectionId || !api || !provider) return;
  // Providers without a project level (GitHub, GitLab) load their repositories straight after the connection.
  if (!REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel) {
    await loadPreparationRepositories();
    return;
  }
  preparationLoading.value = true;
  try {
    const result = await listPreparationProjects(provider, connectionId);
    if (
      generation !== preparationLoadGeneration ||
      preparationConnectionId.value !== connectionId ||
      draft.kind !== kind ||
      String(draft.profileId || store.myActiveProfileId || "default") !== profileId ||
      !preparationConnections.value.some((connection) => connection.id === connectionId)
    )
      return;
    preparationProjects.value = result?.projects || [];
    if (preparationProjects.value.length === 1) {
      preparationProjectName.value = preparationProjects.value[0].name;
      await loadPreparationRepositories();
    }
  } catch (err) {
    if (generation === preparationLoadGeneration) reportPreparationError("Couldn't load review projects", err);
  } finally {
    if (generation === preparationLoadGeneration) preparationLoading.value = false;
  }
}

async function loadPreparationRepositories() {
  const generation = ++preparationLoadGeneration;
  const connectionId = preparationConnectionId.value;
  const projectName = preparationProjectName.value;
  const profileId = String(draft.profileId || store.myActiveProfileId || "default");
  const kind = draft.kind;
  const provider = providerFromWorkspaceKind(kind);
  preparationError.value = "";
  selectedPreparationRepositoryKeys.value = [];
  preparationRepositories.value = [];
  preparationSearch.value = "";
  preparationPartial.value = false;
  if (!connectionId || !api || !provider) return;
  if (REVIEW_PROVIDERS[provider].capabilities.hasProjectLevel && !projectName) return;
  preparationLoading.value = true;
  try {
    const result = await listPreparationRepositories(provider, connectionId, projectName);
    if (
      generation !== preparationLoadGeneration ||
      preparationConnectionId.value !== connectionId ||
      preparationProjectName.value !== projectName ||
      draft.kind !== kind ||
      String(draft.profileId || store.myActiveProfileId || "default") !== profileId ||
      !preparationConnections.value.some((connection) => connection.id === connectionId)
    )
      return;
    preparationPartial.value = result?.partial === true;
    preparationRepositories.value = result?.repositories ?? [];
    if (preparationRepositories.value.length === 1) {
      selectedPreparationRepositoryKeys.value = [preparationRepositories.value[0].key];
    }
  } catch (err) {
    if (generation === preparationLoadGeneration) reportPreparationError("Couldn't load review repositories", err);
  } finally {
    if (generation === preparationLoadGeneration) preparationLoading.value = false;
  }
}

let preparationSearchTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePreparationSearch(): void {
  if (preparationSearchTimer) clearTimeout(preparationSearchTimer);
  preparationSearchTimer = setTimeout(() => {
    preparationSearchTimer = null;
    void searchPreparationRepositories();
  }, 300);
}
onBeforeUnmount(() => {
  if (preparationSearchTimer) clearTimeout(preparationSearchTimer);
});

// Server-side project search for GitLab. Ticked projects stay listed, so a search never drops the selection.
async function searchPreparationRepositories(): Promise<void> {
  const connectionId = preparationConnectionId.value;
  const query = preparationSearch.value.trim();
  const provider = providerFromWorkspaceKind(draft.kind);
  if (!provider || !REVIEW_PROVIDERS[provider].capabilities.hasServerRepoSearch || !connectionId || !api) return;
  const generation = ++preparationLoadGeneration;
  preparationError.value = "";
  try {
    const result = await listPreparationRepositories(provider, connectionId, "", query);
    if (generation !== preparationLoadGeneration || preparationConnectionId.value !== connectionId) return;
    const found = result?.repositories ?? [];
    const kept = preparationRepositories.value.filter(
      (entry) =>
        selectedPreparationRepositoryKeys.value.includes(entry.key) && !found.some((other) => other.key === entry.key),
    );
    preparationRepositories.value = [...kept, ...found];
    preparationPartial.value = result?.partial === true;
  } catch (err) {
    if (generation === preparationLoadGeneration) reportPreparationError("Couldn't search review projects", err);
  }
}

function reportPreparationError(title: string, error: unknown): void {
  preparationError.value = extractErrorMessage(error);
  useNotificationStore().showError(title, error, {
    workspaceId: draft.id,
    profileId: String(draft.profileId || store.myActiveProfileId || "default"),
  });
}

function toggleAllPreparationRepositories(): void {
  const allKeys = preparationRepositories.value.map((repository) => repository.key);
  selectedPreparationRepositoryKeys.value =
    selectedPreparationRepositoryKeys.value.length === allKeys.length ? [] : allKeys;
}

function buildPreparationSelection(repository: PreparationRepository): ReviewAgentPreparationSelection {
  const provider = providerFromWorkspaceKind(draft.kind);
  if (!provider) throw new Error(`Cannot prepare an agent setup for a ${String(draft.kind)} workspace.`);
  const connectionId = preparationConnectionId.value;
  const panelId = preparationPanelId.value;
  switch (provider) {
    case "azure-devops":
      return {
        provider: "azure-devops",
        connectionId,
        projectName: preparationProjectName.value,
        repositoryId: repository.id!,
        panelId,
      };
    case "gitea":
      return { provider: "gitea", connectionId, repository: repository.key, panelId };
    case "gitlab":
      return { provider: "gitlab", connectionId, projectId: repository.id!, panelId };
    case "github":
      return { provider: "github", connectionId, owner: repository.owner!, repo: repository.repo!, panelId };
    default:
      return assertNever(provider, "Unhandled review provider");
  }
}

async function prepareReviewAgent() {
  if (!canPrepareAgent.value) return;
  const repositories = preparationRepositories.value.filter((entry) =>
    selectedPreparationRepositoryKeys.value.includes(entry.key),
  );
  if (!repositories.length) return;
  preparationLoading.value = true;
  preparationError.value = "";
  submitting.value = true;
  try {
    const request = {
      workspace: {
        ...draft,
        name: draft.name.trim(),
        icon: draft.icon.trim() || APP_CONFIG.ui.defaultProjectIcon,
        cwd: draft.cwd.trim(),
        notes: draft.notes.trim(),
        panels: draft.panels.map((panel) => ({
          ...panel,
          title: panel.title.trim() || APP_CONFIG.ui.defaultPanelTitle,
          command: panel.command.trim() || "",
          startup: APP_CONFIG.ui.defaultPanelStartup,
        })),
      } as WorkspaceDraft,
      selections: repositories.map((repository) => ({
        repositoryName: repository.label,
        selection: buildPreparationSelection(repository),
      })),
    } satisfies {
      workspace: WorkspaceDraft;
      selections: { repositoryName: string; selection: ReviewAgentPreparationSelection }[];
    };
    const callback = attrs.onPrepareAgent as ((value: typeof request) => Promise<unknown>) | undefined;
    await callback?.(request);
  } catch (err) {
    reportPreparationError("Couldn't prepare the agent setup terminal", err);
  } finally {
    preparationLoading.value = false;
    submitting.value = false;
  }
}

async function handleSubmit() {
  if (props.templateDraft && !canSubmit.value) return;
  const result = {
    ...draft,
    name: draft.name.trim(),
    icon: draft.icon.trim() || APP_CONFIG.ui.defaultProjectIcon,
    cwd: draft.cwd.trim(),
    notes: draft.notes.trim(),
    // Rows the user added and left empty are not host commands.
    ...(draft.sandboxHostCommands
      ? { sandboxHostCommands: draft.sandboxHostCommands.filter((item) => !isBlankSandboxHostCommand(item)) }
      : {}),
  };

  if (isCreatingTask.value) {
    // §14: When the parent is multi-repo and a worktree is requested, use the selected repo as the effective cwd.
    if (draft.useWorktree && parentIsMultiRepo.value && draft.repositoryForWorktree) {
      result.cwd = draft.repositoryForWorktree;
    }
    result.sandboxEnabled = taskIsolated.value;
    // Propagate the known parent workspace ID so the handler doesn't need to re-detect it.
    if (parentWorkspace.value) {
      result.parentWorkspaceId = parentWorkspace.value.id;
    }
    // Non-worktree task inside a multi-repo parent inherits gitRoots so the git pane works.
    if (!draft.useWorktree && parentIsMultiRepo.value) {
      result.gitRoots = parentGitRoots.value;
    }
  }

  if (!isDocker.value && !isTask.value) {
    // Existing manual tabs (including imported commands and resumed conversations) stay opt-in on edit.
    const manualTabs = new Set(
      ((props.workspace?.panels as PanelEntry[] | undefined) ?? [])
        .filter((panel) => panel.startup === APP_CONFIG.ui.manualPanelStartup)
        .map((panel) => panel.id),
    );
    result.panels = draft.panels.map((panel) => ({
      ...panel,
      title: panel.title.trim() || APP_CONFIG.ui.defaultPanelTitle,
      command: panel.command.trim() || "",
      startup: manualTabs.has(panel.id) ? APP_CONFIG.ui.manualPanelStartup : APP_CONFIG.ui.defaultPanelStartup,
    }));
    if (result.panels.length === 0) {
      const panelId = `panel-${crypto.randomUUID()}`;
      result.panels = [
        {
          id: panelId,
          title: APP_CONFIG.ui.defaultPanelTitle,
          command: "",
          shell: true,
          startup: APP_CONFIG.ui.defaultPanelStartup,
        },
      ];
    }
    if (!result.panels.some((p) => p.id === result.activePanelId)) {
      result.activePanelId = result.panels[0]?.id || "";
    }
  }

  if (repoMode.value === "per-repo") {
    await submitPerRepo(result);
    return;
  }

  submitting.value = true;
  errorMessage.value = "";
  try {
    // Call the parent-provided onSubmit directly (via attrs) rather than
    // emit so we can await the async handler and catch its rejection —
    // emit is fire-and-forget and would swallow backend errors, leaving
    // the dialog open with no feedback about what went wrong.
    await (attrs.onSubmit as ((result: unknown) => Promise<void>) | undefined)?.(result);
  } catch (err) {
    errorMessage.value = extractErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

function buildPerRepoDrafts(template: WorkspaceDraft): WorkspaceDraft[] {
  const childRepos = cwdProbeResult.value?.childRepos || [];
  return childRepos
    .filter((repo) => perRepoSelection.value.includes(repo))
    .map((repo) => {
      const repoKey = normalizeCwdKey(repo);
      const panels = (template.panels || []).map((panel) => {
        const copy: PanelEntry = { ...panel, id: `panel-${crypto.randomUUID()}` };
        // A tab pinned to the parent directory (or a sibling repo) would open outside this repository.
        const panelKey = normalizeCwdKey(String(copy.cwd || ""));
        if (copy.cwd && panelKey !== repoKey && !panelKey.startsWith(`${repoKey}/`)) delete copy.cwd;
        return copy;
      });
      const activeIndex = Math.max(
        0,
        (template.panels || []).findIndex((panel) => panel.id === template.activePanelId),
      );
      return {
        ...JSON.parse(JSON.stringify(template)),
        id: `workspace-${crypto.randomUUID()}`,
        name: repoBaseName(repo).slice(0, 60),
        cwd: repo,
        gitRoots: [],
        panels,
        activePanelId: panels[activeIndex]?.id || "",
      } as WorkspaceDraft;
    });
}

async function submitPerRepo(template: WorkspaceDraft): Promise<void> {
  const drafts = buildPerRepoDrafts(template);
  const submitMany = attrs.onSubmitMany as
    ((drafts: WorkspaceDraft[], onCreated: (draft: WorkspaceDraft) => void) => Promise<void>) | undefined;
  if (!submitMany) {
    errorMessage.value = "Creating several workspaces is not available here.";
    return;
  }
  submitting.value = true;
  errorMessage.value = "";
  const created: string[] = [];
  try {
    await submitMany(drafts, (saved) => {
      created.push(saved.cwd);
      perRepoSelection.value = perRepoSelection.value.filter((repo) => repo !== saved.cwd);
    });
  } catch (err) {
    const failedOn = drafts.find((d) => !created.includes(d.cwd));
    const prefix = created.length
      ? `Created ${created.length} of ${drafts.length} workspaces; the rest are still selected. `
      : "";
    errorMessage.value = `${prefix}${failedOn ? `${failedOn.name}: ` : ""}${extractErrorMessage(err)}`;
  } finally {
    submitting.value = false;
  }
}

// Error surfaced by either the backend (Electron IPC forwards "Error: …")
// or a thrown Error from the parent handler. Strip the leading "Error:
// Error invoking remote method '…': Error:" prefix that Electron wraps
// around remote rejections — it's noise for end users.
function extractErrorMessage(err: unknown): string {
  const raw = (err as Error)?.message || String(err || "Unknown error");
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^Error:\s*/, "");
}
</script>

<style scoped>
.internal-mcp-option {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}
.review-agent-preparation {
  display: grid;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
}
.review-agent-preparation h3 {
  margin: 0;
  font-size: 14px;
}
.review-agent-preparation__toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.review-agent-preparation .field-hint {
  margin: 0;
}
.review-agent-repositories {
  display: grid;
  gap: 6px;
  max-height: 180px;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
}
.review-agent-repositories__heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.review-agent-repository {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  cursor: pointer;
}
.review-agent-repository input[type="checkbox"] {
  width: auto;
  flex: 0 0 auto;
  margin: 2px 0 0;
  accent-color: var(--accent);
}
.review-agent-repository span {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12px;
  text-transform: none;
  letter-spacing: normal;
}
.internal-mcp-option input[type="checkbox"] {
  width: auto;
  flex: none;
  margin: 0;
}
/* Undo the global `label span` field-caption style (overlay.css). */
.internal-mcp-hint {
  flex-basis: 100%;
  font-size: 11px;
  text-transform: none;
  letter-spacing: normal;
  color: var(--muted);
}
.appearance-details {
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.02);
  padding: 6px 10px;
}
.appearance-summary {
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
  user-select: none;
  padding: 2px 0;
}
.appearance-summary:hover {
  color: var(--text);
}
.appearance-details[open] .appearance-summary {
  margin-bottom: 8px;
  color: var(--text);
}
.appearance-content {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.icon-picker {
  display: grid;
  grid-template-columns: repeat(auto-fill, 32px);
  gap: 4px;
  max-height: 120px;
  overflow-y: auto;
  margin-top: 6px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: rgba(var(--tint), 0.02);
}
.icon-picker__btn {
  padding: 0;
  width: 32px;
  height: 32px;
  font-size: 16px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: 3px;
}
.accent-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
.color-input {
  width: 48px;
  height: 36px;
  padding: 2px;
  cursor: pointer;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: transparent;
}
.color-preview {
  flex: 1;
  height: 36px;
  border-radius: 3px;
  border: 1px solid var(--border);
}
.info-box {
  color: var(--muted);
  font-size: 13px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px;
}
.warning-box {
  background: rgba(255, 152, 0, 0.12);
  border: 1px solid rgba(255, 152, 0, 0.3);
  color: #ffcc80;
  padding: 8px 12px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.5;
}
.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
}
.checkbox-label input[type="checkbox"] {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
}
.checkbox-label span {
  font-size: 13px;
}
.checkbox-label--disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.checkbox-label--disabled input[type="checkbox"] {
  cursor: not-allowed;
}
.field-hint {
  display: block;
  font-size: 11px;
  color: var(--muted, #888);
  margin-top: 4px;
  line-height: 1.4;
}
.field-hint--inline {
  display: inline;
  margin: 0 0 0 4px;
  font-style: italic;
}
.field-counter {
  text-align: right;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.field-counter--near-limit {
  color: var(--accent, #ffa424);
}
.multi-repo-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  background: rgba(var(--tint), 0.02);
}
.review-link-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 10px 12px;
  background: rgba(255, 200, 100, 0.05);
}
.review-link-banner {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
  font-size: 13px;
}
.review-link-banner__detail {
  color: var(--muted);
}
.review-link-hint {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.4;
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
