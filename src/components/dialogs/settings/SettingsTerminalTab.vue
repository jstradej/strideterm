<template>
  <div class="settings-fields">
    <div v-if="page === 'terminal'">
      <label class="settings-section-heading terminal-field-label" for="terminal-font-size">Size in pixels</label>
      <input
        id="terminal-font-size"
        aria-label="Terminal font size"
        v-model.number="form.terminalFontSize"
        type="number"
        inputmode="numeric"
        min="8"
        max="32"
        step="1"
        class="settings-input settings-input--narrow"
        title="Font size for terminal windows (8–32 px). Also adjustable with Ctrl/Cmd + scroll wheel, Ctrl/Cmd + 0 to reset, or pinch on touch screens."
      />
      <small v-if="api?.isRemote && !isPeerWindow()" class="help-text">
        Choose 8–32 px. Browsers and phones connected to this desktop share this size.
      </small>
      <small v-else class="help-text">
        Choose 8–32 px for this client. Use Ctrl/Cmd + scroll or pinch to zoom, and Ctrl/Cmd + 0 to reset to 13 px.
      </small>
      <figure
        class="terminal-preview"
        v-if="Number.isInteger(form.terminalFontSize) && form.terminalFontSize >= 8 && form.terminalFontSize <= 32"
      >
        <figcaption>Preview · {{ form.terminalFontSize }} px</figcaption>
        <pre :style="{ fontSize: form.terminalFontSize + 'px' }"><span>$</span> git status
On branch main
working tree clean</pre>
      </figure>
    </div>
    <div v-if="page === 'terminal-links' && !api?.isRemote">
      <label class="settings-section-heading terminal-field-label" for="terminal-external-editor"
        >External editor</label
      >
      <div class="input-with-action">
        <input
          id="terminal-external-editor"
          v-model="form.externalEditor"
          placeholder="e.g. code, notepad++, vim --wait"
          class="settings-input"
        />
        <button
          v-if="api?.browseFile"
          type="button"
          class="button button--ghost input-with-action__btn"
          title="Open a file picker to locate your preferred external editor binary on disk."
          @click="browseEditor"
        >
          Browse
        </button>
      </div>
      <small class="help-text">
        This editor takes priority for files. Leave it empty to use the same action for files and folders.
      </small>
    </div>
    <div v-if="page === 'terminal-links' && !api?.isRemote">
      <h2 class="settings-section-heading">Open paths with</h2>
      <div class="path-opener-modes">
        <label
          v-for="opt in pathOpenerModes"
          :key="opt.value"
          class="path-opener-mode"
          :class="{ 'path-opener-mode--active': form.externalPathOpener.mode === opt.value }"
          :title="opt.tooltip"
        >
          <input
            v-model="form.externalPathOpener.mode"
            type="radio"
            name="external-path-opener-mode"
            :value="opt.value"
          />
          <span class="path-opener-mode__label">{{ opt.label }}</span>
          <small class="path-opener-mode__hint">{{ opt.hint }}</small>
        </label>
      </div>
      <div v-if="form.externalPathOpener.mode === 'command'" class="path-opener-command">
        <input
          v-model="form.externalPathOpener.command"
          placeholder="e.g. code -g ${path}:${line}:${column}"
          class="settings-input"
          title="Command template for opening file paths clicked in terminals. Tokens are split argv-style (no shell), so no metacharacters get interpreted. Substitutable placeholders: ${path}, ${line}, ${column}. Quote arguments containing spaces."
        />
        <small class="help-text">
          Use <code>${path}</code>, <code>${line}</code> and <code>${column}</code> for the clicked location. Quote
          arguments that contain spaces.
        </small>
        <details class="disclosure settings-hint">
          <summary>Command examples</summary>
          <p>VS Code <code>code -g ${path}:${line}:${column}</code></p>
          <p>Neovim <code>nvim +${line} ${path}</code></p>
          <p>Sublime Text <code>subl ${path}:${line}:${column}</code></p>
        </details>
      </div>
      <aside class="settings-hint">
        <h2>What happens when I click a path?</h2>
        <p v-if="form.externalEditor.trim()">
          File links go to <code>{{ form.externalEditor }}</code>. The action above applies to folders.
        </p>
        <p v-else>File and folder links both use the action above.</p>
        <p v-if="form.externalPathOpener.mode === 'internal'">
          Add a Files tab to the workspace first. Paths outside the workspace open with the system default.
        </p>
      </aside>
    </div>
    <div v-if="page === 'terminal-paste' && !api?.isRemote">
      <div class="settings-check" title="Master switch for the image-aware terminal paste behaviour described below.">
        <label class="settings-check__row">
          <input v-model="form.clipboardImagePasteEnabled" type="checkbox" />
          <span>Save pasted screenshots and type the file path into the terminal</span>
        </label>
        <small class="settings-check__help">
          Paste an image to save a PNG. If you copied an existing file, strIDEterm uses its path instead.
        </small>
      </div>
      <div class="clipboard-paste-dir" :class="{ 'clipboard-paste-dir--dim': !form.clipboardImagePasteEnabled }">
        <label class="settings-section-heading terminal-field-label" for="screenshot-folder">Screenshot folder</label>
        <div class="input-with-action">
          <input
            v-model="form.clipboardImagePasteDir"
            id="screenshot-folder"
            :placeholder="`Leave empty for OS default (${clipboardImagePasteDefault})`"
            class="settings-input"
            :disabled="!form.clipboardImagePasteEnabled"
            title="Folder where strIDEterm saves a PNG when you paste a screenshot into a terminal. The terminal then receives the file path so CLI tools like Claude Code can read the image. Leave empty to use the platform default."
          />
          <button
            v-if="api?.browseDirectory"
            type="button"
            class="button button--ghost input-with-action__btn"
            :disabled="!form.clipboardImagePasteEnabled"
            title="Pick the folder where pasted clipboard screenshots get saved."
            @click="browseClipboardImageDir"
          >
            Browse
          </button>
        </div>
        <small class="help-text">
          Leave empty to save screenshots in <code>{{ clipboardImagePasteDefault }}</code>.
        </small>
      </div>
      <aside v-if="form.clipboardImagePasteEnabled" class="settings-hint">
        <h2>Pasting over SSH</h2>
        <p>
          Built-in SSH uploads the image to <code>~/.strideterm/paste</code> on the server and inserts its remote path.
          The file stays there until you delete it.
        </p>
        <p>System SSH and WSL insert the path on this computer.</p>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { Transport } from "../../../transport.js";
import { isPeerWindow } from "../../../window-backend.js";
import { pickPath } from "../../../lib/pick-path.js";
import { useSettingsForm } from "./settings-form.js";
const form = useSettingsForm();
const props = defineProps<{ page: "terminal" | "terminal-links" | "terminal-paste"; api?: Transport }>();
const pathOpenerModes = [
  {
    value: "system",
    label: "System default",
    hint: "Open with the OS-registered handler (Finder, Explorer, xdg-open).",
    tooltip: "Hand the path to the OS default opener (`shell.openPath`). Always works; no editor configuration needed.",
  },
  {
    value: "command",
    label: "Custom command",
    hint: "Run your own editor — VS Code, Neovim, Sublime…",
    tooltip:
      "Run a command template you define below. Parsed argv-style (no shell). Use ${path}/${line}/${column} placeholders.",
  },
  {
    value: "internal",
    label: "Internal viewer",
    hint: "Open in strIDEterm's Files tab if the active workspace has one.",
    tooltip:
      "Switch to the active workspace's Files tab and select the file there. Falls back to a hint toast when no Files tab exists.",
  },
];

async function browseEditor() {
  const browseFile = props.api?.browseFile;
  if (!browseFile) return;
  const selected = await pickPath(() => browseFile({ defaultPath: form.externalEditor }));
  if (selected) form.externalEditor = selected;
}

// Hint text only — backend has the authoritative copy of this default.
// Keep the two in sync if either changes.
const clipboardImagePasteDefault = computed(() => {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
  return ua.includes("mac") ? "~/Desktop" : "~/Pictures/Screenshots";
});

async function browseClipboardImageDir() {
  const browseDirectory = props.api?.browseDirectory;
  if (!browseDirectory) return;
  const selected = await pickPath(() => browseDirectory(form.clipboardImagePasteDir || undefined));
  if (selected) form.clipboardImagePasteDir = selected;
}
</script>

<style scoped>
.clipboard-paste-dir {
  margin-top: 12px;
  transition: opacity 0.12s ease;
}

.clipboard-paste-dir--dim {
  opacity: 0.5;
}

.terminal-field-label {
  display: block;
}
.settings-input--narrow {
  width: 80px;
}
.path-opener-modes {
  display: grid;
  gap: 8px;
  padding-left: 4px;
}

.path-opener-mode {
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-rows: auto auto;
  column-gap: 8px;
  row-gap: 2px;
  align-items: start;
  padding: 2px 0;
  cursor: pointer;
}

.path-opener-mode input[type="radio"] {
  grid-row: 1 / 3;
  margin: 0;
  padding: 0;
  border: none;
  background: none;
  accent-color: var(--accent);
  width: auto;
  align-self: center;
}

.path-opener-mode__label {
  font-size: 13px;
  color: var(--text);
}

.path-opener-mode__hint {
  grid-column: 2;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.4;
}

.path-opener-command {
  margin-top: 8px;
  display: grid;
  gap: 4px;
}

.path-opener-command code {
  background: rgba(var(--tint), 0.06);
  padding: 1px 4px;
  border-radius: 3px;
  font-size: 11px;
}

.help-text code {
  background: rgba(var(--tint), 0.06);
  padding: 1px 4px;
  border-radius: 3px;
  font-size: 11px;
}

.terminal-preview {
  margin: 24px 0 0;
}
.terminal-preview figcaption {
  color: var(--muted);
  font-size: 12px;
  margin-bottom: 8px;
}
.terminal-preview pre {
  background: var(--surface-term);
  border: 1px solid var(--border);
  padding: 18px;
  border-radius: 6px;
  line-height: 1.5;
  overflow: auto;
  font-family: var(--font-mono, ui-monospace, monospace);
}
.terminal-preview span {
  color: var(--accent);
}
</style>
