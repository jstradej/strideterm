<template>
  <div class="dialog new-workspace-picker" style="width: min(540px, 100%)">
    <div class="dialog__header">
      <div>
        <p class="eyebrow">Workspace</p>
        <h2>New workspace</h2>
      </div>
      <button type="button" class="button button--ghost" @click="emit('cancel')">Close</button>
    </div>
    <section v-if="templatesEnabled && reviewTemplate" class="template-review">
      <h3>Review {{ reviewTemplate.name }}</h3>
      <p>Choose a project folder next. Review and edit every command before creating this workspace.</p>
      <label v-for="(panel, index) in reviewTemplate.panels" :key="index" class="template-review__command">
        {{ panel.title }} command
        <textarea v-model="panel.command" rows="2" spellcheck="false"></textarea>
      </label>
      <p v-if="reviewTemplate.unsupported.length">
        Omitted settings include {{ reviewTemplate.unsupported.join(", ") }}.
      </p>
      <label class="check-label"
        ><input v-model="allowStartup" type="checkbox" /> Start reviewed commands automatically when the workspace
        opens</label
      >
      <div class="dialog__actions">
        <button class="button button--ghost" @click="reviewTemplate = null">Back</button>
        <button class="button button--primary" @click="chooseTemplate">Choose directory…</button>
      </div>
    </section>
    <section v-else-if="templatesEnabled && savedTemplates.length" class="saved-templates">
      <h3>Saved templates</h3>
      <div v-for="(template, index) in savedTemplates" :key="`${template.name}-${index}`" class="saved-template">
        <button class="saved-template__open" @click="review(template)">
          <span>{{ template.icon || "▣" }}</span><strong>{{ template.name }}</strong
          ><small>{{ template.panels.length }} tabs</small>
        </button>
        <button class="button button--ghost" :aria-label="`Export ${template.name}`" @click="exportTemplate(template)">
          Export
        </button>
        <button class="button button--ghost" :aria-label="`Delete ${template.name}`" @click="deleteTemplate(index)">
          Delete
        </button>
      </div>
    </section>
    <div v-if="templatesEnabled && !reviewTemplate" class="template-tools">
      <button type="button" class="button button--ghost" @click="fileInput?.click()">Import JSON</button>
      <input ref="fileInput" type="file" accept="application/json,.json" hidden @change="importTemplate" />
      <small>Imported commands are reviewed before workspace creation.</small>
      <p v-if="importError" role="alert">{{ importError }}</p>
    </div>
    <!-- Arrow-key navigation between the template buttons. Tab still works
         (native button focus order); ↑/↓/Home/End move within the list, Enter
         activates whatever is currently focused. -->
    <div
      v-show="!reviewTemplate"
      ref="listRef"
      class="new-workspace-picker__list"
      role="listbox"
      aria-label="Workspace types"
      @keydown="onListKeydown"
    >
      <button
        ref="firstItemRef"
        type="button"
        class="project new-workspace-picker__item"
        style="--accent: #ffa424"
        title="Open the workspace editor: pick a project folder, a name and the tabs. A folder with several git repositories can become one workspace or one per repository."
        @click="emit('pick-empty')"
      >
        <span class="project__badge" style="background: rgba(255, 164, 36, 0.24); font-size: 16px">&#x1F4C1;</span>
        <span class="project__meta">
          <span class="project__title-row"><strong>Workspace from a folder</strong></span>
          <small style="color: var(--muted)"
            >Pick a project folder and its tabs. Several repositories can become one workspace or one each.</small
          >
        </span>
      </button>
      <button
        type="button"
        class="project new-workspace-picker__item"
        style="--accent: #7c4dff"
        title="Create a Worker + Judge agent task workspace — supervised AI loop that runs a Worker agent against a project, runs verification commands between rounds, and asks an independent Judge to confirm completion."
        @click="emit('pick-task')"
      >
        <span class="project__badge" style="background: rgba(124, 77, 255, 0.24); font-size: 16px">&#x1F916;</span>
        <span class="project__meta">
          <span class="project__title-row"><strong>Agent Task Runner</strong></span>
          <small style="color: var(--muted)"
            >Worker + Judge dual-agent workspace with automated verification loop.</small
          >
        </span>
      </button>
      <button
        v-for="plugin in pluginsWithTemplates"
        :key="plugin.id"
        type="button"
        class="project new-workspace-picker__item"
        :style="`--accent:${plugin.color};`"
        :title="`Materialise the ${plugin.name} plugin's workspace template${plugin.description ? ' — ' + plugin.description : ''}.`"
        @click="emit('pick-plugin', plugin.id)"
      >
        <span class="project__badge">{{ plugin.icon }}</span>
        <span class="project__meta">
          <span class="project__title-row"
            ><strong>{{ plugin.name }}</strong></span
          >
          <small style="color: var(--muted)">{{ plugin.description || "Plugin workspace template" }}</small>
        </span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  parseWorkspaceTemplate,
  writeWorkspaceTemplates,
  type WorkspaceTemplate,
} from "../../../electron/shared/workspace-template.js";

interface PluginEntry {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  description?: string;
  workspaceDefaults?: unknown;
  error?: unknown;
}

interface Props {
  plugins?: PluginEntry[];
  profileId?: string;
  templatesEnabled?: boolean;
  workspaceTemplates?: WorkspaceTemplate[];
}

const props = withDefaults(defineProps<Props>(), {
  plugins: () => [],
  profileId: "default",
  templatesEnabled: true,
  workspaceTemplates: () => [],
});

const emit = defineEmits<{
  "pick-empty": [];
  "pick-plugin": [id: string];
  "pick-task": [];
  cancel: [];
  "pick-template": [template: WorkspaceTemplate];
}>();

const savedTemplates = ref<WorkspaceTemplate[]>([]);
const reviewTemplate = ref<WorkspaceTemplate | null>(null);
const importError = ref("");
const fileInput = ref<HTMLInputElement | null>(null);
const allowStartup = ref(false);
function review(template: WorkspaceTemplate) {
  allowStartup.value = false;
  reviewTemplate.value = parseWorkspaceTemplate(template);
}
function chooseTemplate() {
  const template = reviewTemplate.value;
  if (!template) return;
  emit("pick-template", {
    ...template,
    panels: template.panels.map((panel) => ({
      ...panel,
      startup: allowStartup.value ? panel.startup || "default" : "manual",
    })),
  });
}
onMounted(() => {
  savedTemplates.value = props.workspaceTemplates.flatMap((template) => {
    try {
      return [parseWorkspaceTemplate(template)];
    } catch {
      return [];
    }
  });
});
function saveTemplates(next: WorkspaceTemplate[]): boolean {
  try {
    writeWorkspaceTemplates(localStorage, props.profileId, "local", next);
    savedTemplates.value = next;
    importError.value = "";
    return true;
  } catch (error) {
    importError.value = error instanceof Error ? error.message : "Could not update templates.";
    window.strideterm?.logRenderer?.("error", "[templates] storage update failed");
    return false;
  }
}
function deleteTemplate(index: number): void {
  saveTemplates(savedTemplates.value.filter((_, i) => i !== index));
}
function exportTemplate(template: WorkspaceTemplate): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(parseWorkspaceTemplate(template), null, 2)], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${template.name.replace(/[^\w.-]+/g, "-") || "workspace-template"}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function importTemplate(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  importError.value = "";
  try {
    if (file.size > 512 * 1024) throw new Error("Template files must be smaller than 512 KB.");
    const template = parseWorkspaceTemplate(await file.text());
    if (savedTemplates.value.some((item) => item.name === template.name))
      throw new Error("A template with this name already exists.");
    if (saveTemplates([...savedTemplates.value, template])) review(template);
  } catch (error) {
    importError.value =
      error instanceof SyntaxError
        ? "Invalid template JSON."
        : error instanceof Error
          ? error.message
          : "Invalid template file";
    window.strideterm?.logRenderer?.("warn", "[templates] invalid import");
  }
  input.value = "";
}

const pluginsWithTemplates = computed(() => props.plugins.filter((p) => p.workspaceDefaults && !p.error));

const listRef = ref<HTMLElement | null>(null);
const firstItemRef = ref<HTMLButtonElement | null>(null);

function getItems(): HTMLButtonElement[] {
  return Array.from(listRef.value?.querySelectorAll<HTMLButtonElement>(".new-workspace-picker__item") || []);
}

function focusItemAt(index: number): void {
  const items = getItems();
  if (items.length === 0) return;
  const safe = ((index % items.length) + items.length) % items.length;
  items[safe]?.focus({ preventScroll: false });
}

function onListKeydown(event: KeyboardEvent): void {
  const items = getItems();
  if (items.length === 0) return;
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    focusItemAt(currentIndex < 0 ? 0 : currentIndex + 1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    focusItemAt(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
  } else if (event.key === "Home") {
    event.preventDefault();
    focusItemAt(0);
  } else if (event.key === "End") {
    event.preventDefault();
    focusItemAt(items.length - 1);
  }
  // Enter / Space already activate a focused <button> natively.
}

onMounted(() => {
  // Override DialogOverlay's "first focusable" fallback (which would grab the
  // header Close button) — the user wants to land on a template immediately.
  requestAnimationFrame(() => firstItemRef.value?.focus({ preventScroll: true }));
});
</script>

<style scoped>
.new-workspace-picker__list {
  display: grid;
  gap: 8px;
  margin-top: 14px;
}
.new-workspace-picker__item {
  border: 1px solid var(--border);
  cursor: pointer;
}
.new-workspace-picker__item:focus-visible {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent), transparent 65%);
}
.saved-templates,
.template-review {
  margin-top: 16px;
  max-height: 48vh;
  overflow: auto;
}
.saved-template__open strong {
  overflow-wrap: anywhere;
}
.saved-templates h3,
.template-review h3 {
  margin: 0 0 8px;
  font-size: 14px;
}
.saved-template {
  display: flex;
  align-items: center;
  gap: 6px;
  border-top: 1px solid var(--border);
  padding: 6px 0;
}
.saved-template__open {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.saved-template__open small {
  margin-left: auto;
  color: var(--muted);
}
.template-review__command {
  display: grid;
  gap: 4px;
  margin: 10px 0;
}
.template-review__command textarea {
  width: 100%;
  resize: vertical;
  font: 12px var(--font-mono, monospace);
}
.template-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}
.template-tools small {
  color: var(--muted);
}
</style>
